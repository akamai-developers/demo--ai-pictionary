/**
 * The HTTP layer in front of the arena: the SSE stream and the command
 * endpoint's validation, auth, and status codes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARENA_RULES } from "@config/arena";
import type { Arena } from "@/server/arena/arena";
import { checkToken, handleCommandRequest, MAX_COMMAND_BYTES, resetTokenAttempts, TOKEN_HEADER, type CommandAccess } from "@/server/arena/commands";
import { parseRole, RETRY_MS, sseResponse, sseStream, SSE_HEADERS } from "@/server/arena/sse";
import type { Client } from "@/server/peer";
import type { ArenaEvent } from "@/shared/protocol";
import { A_WINS, makeArena, runUntil, watch } from "../helpers/arena";

const arenas: Arena[] = [];

async function setup(options: Parameters<typeof makeArena>[0] = {}) {
  const made = await makeArena(options);
  arenas.push(made.arena);
  return made;
}

afterEach(() => {
  for (const arena of arenas.splice(0)) arena.stop();
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Reads SSE messages from a stream until `count` data messages have arrived. */
async function readMessages(stream: ReadableStream<Uint8Array>, count: number): Promise<{ raw: string; events: ArenaEvent[]; reader: ReadableStreamDefaultReader<Uint8Array> }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  const events = () =>
    raw
      .split("\n\n")
      .filter((block) => block.startsWith("data: "))
      .map((block) => JSON.parse(block.slice(6)) as ArenaEvent);
  while (events().length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
  }
  return { raw, events: events(), reader };
}

describe("SSE stream", () => {
  it("sends the retry delay, then a snapshot, then events", async () => {
    const { arena } = await setup({ replays: [A_WINS] });
    const response = sseResponse(arena, { role: "booth" });
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": SSE_HEADERS["Content-Type"],
      "cache-control": "no-cache, no-transform",
    });
    const pending = readMessages(response.body!, 4);
    await tick();
    arena.command({ type: "pick", deviceId: "booth-device-1", cardId: "pelican-bicycle" });
    const { raw, events, reader } = await pending;
    expect(raw.startsWith(`retry: ${RETRY_MS}\n\n`)).toBe(true);
    expect(events[0].type).toBe("snapshot");
    expect(events.slice(1, 3).map((e) => e.type)).toEqual(["match.start", "phase"]);
    await reader.cancel();
  });

  it("counts the client and lets go when the request aborts", async () => {
    const { arena } = await setup();
    const controller = new AbortController();
    const stream = sseStream(arena, { role: "watch", signal: controller.signal });
    const { reader } = await readMessages(stream, 1);
    expect(arena.clients).toEqual({ screens: 1 });
    controller.abort();
    expect(arena.clients).toEqual({ screens: 0 });
    expect((await reader.read()).done).toBe(true);
  });

  it("lets go when the reader cancels", async () => {
    const { arena } = await setup();
    const { reader } = await readMessages(sseStream(arena, { role: "booth" }), 1);
    expect(arena.clients.screens).toBe(1);
    await reader.cancel();
    expect(arena.clients.screens).toBe(0);
  });

  it("drops a client that stops reading once its backlog is too big", async () => {
    // A stand-in arena that sends whatever the test pushes.
    let send: (data: string) => void = () => undefined;
    let unsubscribed = false;
    const stub = {
      canSubscribe: () => true,
      subscribe: (_role: string, listener: (event: ArenaEvent, data: string) => void) => {
        send = (data) => listener({ type: "heartbeat", now: 0 }, data);
        return () => (unsubscribed = true);
      },
    } as unknown as Arena;
    const stream = sseStream(stub, { role: "booth", maxBacklogBytes: 1_000 });
    const reader = stream.getReader();
    await reader.read(); // retry line
    const big = JSON.stringify({ type: "heartbeat", now: 0, pad: "x".repeat(10_000) });
    for (let i = 0; i < 20 && !unsubscribed; i++) {
      send(big);
      await tick();
    }
    expect(unsubscribed).toBe(true);
    // The stream is errored, not closed: a closed stream would keep its queue until someone read it.
    await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("joins the arena at the first read, so a stream nobody reads holds no place", async () => {
    const { arena } = await setup();
    // What Next.js does with a HEAD request: run GET, send the headers, never touch the body.
    const unread = Array.from({ length: 5 }, () => sseResponse(arena, { role: "booth" }));
    await tick();
    expect(arena.clients).toEqual({ screens: 0 });
    const { reader } = await readMessages(unread[0].body!, 1);
    expect(arena.clients).toEqual({ screens: 1 });
    await reader.cancel();
    expect(arena.clients).toEqual({ screens: 0 });
  });

  it("looks again for a free place at the first read", async () => {
    const { arena } = await setup();
    const stream = sseStream(arena, { role: "watch" });
    // Every place is taken between the response and its first read.
    const leave = Array.from({ length: ARENA_RULES.maxClients }, () => arena.subscribe("booth", () => undefined));
    const reader = stream.getReader();
    expect((await reader.read()).done).toBe(true);
    expect(arena.clients.screens).toBe(ARENA_RULES.maxClients);
    for (const unsubscribe of leave) unsubscribe();
  });

  it(`answers 503 past ${ARENA_RULES.maxClients} clients, and takes new ones again when some leave`, async () => {
    const { arena } = await setup();
    const leave = Array.from({ length: ARENA_RULES.maxClients }, (_, i) => arena.subscribe(i % 2 ? "watch" : "booth", () => undefined));
    const refused = sseResponse(arena, { role: "watch" });
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("10");
    expect(arena.clients.screens).toBe(ARENA_RULES.maxClients);
    leave[0]();
    const admitted = sseResponse(arena, { role: "booth" });
    expect(admitted.status).toBe(200);
    await admitted.body!.cancel();
    for (const unsubscribe of leave) unsubscribe();
  });

  it(`drops a slow client at ${ARENA_RULES.maxBacklogBytes / 1024 / 1024} MB of backlog by default`, async () => {
    let send: (data: string) => void = () => undefined;
    let unsubscribed = false;
    const stub = {
      canSubscribe: () => true,
      subscribe: (_role: string, listener: (event: ArenaEvent, data: string) => void) => {
        send = (data) => listener({ type: "heartbeat", now: 0 }, data);
        return () => (unsubscribed = true);
      },
    } as unknown as Arena;
    const reader = sseStream(stub, { role: "watch" }).getReader();
    await reader.read();
    const chunk = JSON.stringify({ type: "heartbeat", now: 0, pad: "x".repeat(64 * 1024) });
    let sent = 0;
    while (!unsubscribed && sent < 4 * ARENA_RULES.maxBacklogBytes) {
      send(chunk);
      sent += chunk.length;
      await tick();
    }
    expect(unsubscribed).toBe(true);
    expect(sent).toBeGreaterThan(ARENA_RULES.maxBacklogBytes);
    expect(sent).toBeLessThan(ARENA_RULES.maxBacklogBytes + 256 * 1024);
  });

  it("treats an unknown role as a booth screen", () => {
    expect(parseRole("watch")).toBe("watch");
    // A tab left open from the version that had a phone page.
    expect(parseRole("phone")).toBe("booth");
    expect(parseRole(null)).toBe("booth");
    expect(parseRole("admin")).toBe("booth");
  });
});

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/arena/command", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** This machine's own browser, and two clients on other machines. */
const BOOTH: Client = { address: "127.0.0.1", local: true };
const REMOTE: Client = { address: "192.168.1.23", local: false };
const OTHER: Client = { address: "192.168.1.99", local: false };
const from = (index: number): Client => ({ address: `10.0.${Math.floor(index / 250)}.${(index % 250) + 1}`, local: false });

const TOKEN = "s3cret-token-0123456789";
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function access(over: Partial<CommandAccess> = {}): CommandAccess {
  return { adminToken: undefined, client: REMOTE, ...over };
}

describe("command endpoint", () => {
  beforeEach(() => resetTokenAttempts());

  it("runs a valid command", async () => {
    const { arena } = await setup();
    const response = await handleCommandRequest(arena, post({ type: "pick", deviceId: "remote-device-1", cardId: "fox-headphones" }), access());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, result: "started", ticket: expect.stringMatching(/^t/) });
  });

  it("refuses bodies that are not a known, well-formed command", async () => {
    const { arena } = await setup();
    for (const body of [
      "{not json",
      { type: "explode", deviceId: "remote-device-1" },
      { type: "pick", deviceId: "short", cardId: "fox-headphones" },
      { type: "pick", deviceId: "has spaces in it", cardId: "fox-headphones" },
      { type: "vote", deviceId: "remote-device-1", matchId: "m1", side: "c" },
      { type: "pick", deviceId: "remote-device-1" },
      [],
    ]) {
      const response = await handleCommandRequest(arena, post(body), access());
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, error: "invalid" });
    }
  });

  it("refuses anything but application/json, which a cross-site form cannot send", async () => {
    const { arena } = await setup();
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "application/json-patch+json"]) {
      const response = await handleCommandRequest(arena, post(JSON.stringify({ type: "wake", deviceId: "remote-device-1" }), { "content-type": type }), access());
      expect(response.status, type).toBe(415);
    }
  });

  it("refuses bodies over the size limit", async () => {
    const { arena } = await setup();
    const prompt = "x".repeat(MAX_COMMAND_BYTES);
    const response = await handleCommandRequest(arena, post({ type: "custom", deviceId: "remote-device-1", prompt }), access());
    expect(response.status).toBe(413);
  });

  it("stops reading a body with no declared length at the limit", async () => {
    const { arena } = await setup();
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1024;
        controller.enqueue(new Uint8Array(1024).fill(0x20));
      },
    });
    const request = new Request("http://localhost/api/arena/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: endless,
      duplex: "half",
    } as RequestInit);
    const response = await handleCommandRequest(arena, request, access());
    expect(response.status).toBe(413);
    expect(sent).toBeLessThanOrEqual(2 * MAX_COMMAND_BYTES);
  });

  describe("operator commands", () => {
    const skipMode = { type: "setMode", deviceId: "operator-device", mode: "replay" };

    it("with ADMIN_TOKEN set, need it as a bearer token, from the booth machine too", async () => {
      const { arena } = await setup();
      for (const client of [REMOTE, BOOTH]) {
        const withToken = access({ adminToken: TOKEN, client });
        const none = await handleCommandRequest(arena, post(skipMode), withToken);
        expect(none.status).toBe(401);
        expect(await none.json()).toMatchObject({ error: "unauthorized" });
        expect((await handleCommandRequest(arena, post(skipMode, bearer("wrong")), withToken)).status).toBe(401);
        expect((await handleCommandRequest(arena, post(skipMode, { authorization: TOKEN }), withToken)).status).toBe(401);
        expect((await handleCommandRequest(arena, post(skipMode, bearer(TOKEN)), withToken)).status).toBe(200);
        expect((await handleCommandRequest(arena, post(skipMode, { authorization: `bearer ${TOKEN}` }), withToken)).status).toBe(200);
      }
      // Player commands never need it.
      const wake = await handleCommandRequest(arena, post({ type: "wake", deviceId: "remote-device-2" }), access({ adminToken: TOKEN }));
      expect(wake.status).toBe(200);
    });

    it("with no ADMIN_TOKEN, work on the booth machine only", async () => {
      const { arena } = await setup();
      for (const command of [skipMode, { type: "custom", deviceId: "operator-device", prompt: "A sign that says anything" }, { type: "skip", deviceId: "operator-device" }]) {
        const refused = await handleCommandRequest(arena, post(command), access({ client: REMOTE }));
        expect(refused.status, command.type).toBe(403);
        expect(await refused.json()).toMatchObject({ ok: false, error: "forbidden" });
      }
      // A bearer token does not help: there is nothing to match it against.
      expect((await handleCommandRequest(arena, post(skipMode, bearer("anything")), access({ client: REMOTE }))).status).toBe(403);
      expect(arena.phase).toBe("pick");
      expect((await handleCommandRequest(arena, post(skipMode), access({ client: BOOTH }))).status).toBe(200);
    });

    it("lock an address out after too many wrong tokens, and nobody else", async () => {
      const { arena } = await setup();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const withToken = access({ adminToken: TOKEN, client: REMOTE });
      for (let i = 0; i < ARENA_RULES.wrongTokensPerMinute; i++) {
        expect((await handleCommandRequest(arena, post(skipMode, bearer(`guess-${i}`)), withToken)).status).toBe(401);
      }
      // Locked: the right token is not even looked at, or guessing would still pay.
      const locked = await handleCommandRequest(arena, post(skipMode, bearer(TOKEN)), withToken);
      expect(locked.status).toBe(429);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain(REMOTE.address);
      expect(warn.mock.calls[0][0]).not.toContain(TOKEN);
      // Taps from anyone else carry no token and go through.
      expect((await handleCommandRequest(arena, post({ type: "wake", deviceId: "remote-device-2" }), withToken)).status).toBe(200);
      // So does a tap that carries a token, right or stale: a booth screen sends its saved one with
      // everything, and the lock is on operator commands, not on the booth.
      for (const token of [TOKEN, "stale-token-from-last-event"]) {
        const tap = await handleCommandRequest(arena, post({ type: "wake", deviceId: `kiosk-${token.length}-device` }, bearer(token)), withToken);
        expect(tap.status, token).toBe(200);
      }
      // Another address, and the booth machine, are not affected.
      expect((await handleCommandRequest(arena, post(skipMode, bearer(TOKEN)), access({ adminToken: TOKEN, client: OTHER }))).status).toBe(200);
      for (let i = 0; i < ARENA_RULES.wrongTokensPerMinute + 5; i++) checkToken(new Headers(bearer("wrong")), TOKEN, BOOTH);
      expect(checkToken(new Headers(bearer(TOKEN)), TOKEN, BOOTH)).toBe("ok");
      warn.mockRestore();
    });

    it("tell a browser when the token it sent is wrong, so it can forget a stale one", async () => {
      const { arena } = await setup();
      const withToken = access({ adminToken: TOKEN, client: REMOTE });
      const header = async (headers: Record<string, string>, over: CommandAccess = withToken) =>
        (await handleCommandRequest(arena, post({ type: "wake", deviceId: "kiosk-device-01" }, headers), over)).headers.get(TOKEN_HEADER);
      expect(await header(bearer("stale-token"))).toBe("wrong");
      expect(await header(bearer(TOKEN))).toBeNull();
      expect(await header({})).toBeNull();
      // A server with no token at all says the same about any token.
      expect(await header(bearer("anything"), access({ client: REMOTE }))).toBe("wrong");
      // Once locked it says nothing: the token is not looked at.
      for (let i = 0; i < ARENA_RULES.wrongTokensPerMinute; i++) await header(bearer(`guess-${i}`), access({ adminToken: TOKEN, client: OTHER }));
      expect(await header(bearer("one-more"), access({ adminToken: TOKEN, client: OTHER }))).toBeNull();
    });

    it("count wrong tokens per minute", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const wrong = new Headers(bearer("wrong"));
      const right = new Headers(bearer(TOKEN));
      for (let i = 0; i < ARENA_RULES.wrongTokensPerMinute; i++) expect(checkToken(wrong, TOKEN, REMOTE, 1_000 + i)).toBe("wrong");
      expect(checkToken(right, TOKEN, REMOTE, 30_000)).toBe("locked");
      expect(checkToken(right, TOKEN, REMOTE, 61_500)).toBe("ok");
      expect(checkToken(new Headers(), TOKEN, REMOTE, 61_500)).toBe("none");
      // A clock that steps back does not leave the address locked.
      for (let i = 0; i < ARENA_RULES.wrongTokensPerMinute; i++) checkToken(wrong, TOKEN, OTHER, 500_000);
      expect(checkToken(right, TOKEN, OTHER, 100_000)).toBe("ok");
      warn.mockRestore();
    });

    it("compare the whole token", () => {
      const check = (value: string) => checkToken(new Headers({ authorization: value }), "abc", BOOTH);
      expect(check("Bearer abc")).toBe("ok");
      expect(check("bearer abc")).toBe("ok");
      expect(check("Bearer ab")).toBe("wrong");
      expect(check("Bearer abcd")).toBe("wrong");
      expect(check("abc")).toBe("none");
      expect(check("Basic abc")).toBe("none");
    });
  });

  it("maps arena errors to status codes", async () => {
    const { arena } = await setup({ replays: [A_WINS] });
    const pick = (deviceId: string, client: Client = REMOTE) =>
      handleCommandRequest(arena, post({ type: "pick", deviceId, cardId: "fox-headphones" }), access({ client }));
    expect((await pick("remote-device-0")).status).toBe(200);
    expect((await pick("remote-device-0")).status).toBe(429);
    for (let i = 1; i <= ARENA_RULES.queueMax; i++) expect((await pick(`remote-device-${i}`, from(i))).status).toBe(200);
    const full = await pick("remote-device-9", from(9));
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({ error: "queue-full" });
    const vote = await handleCommandRequest(arena, post({ type: "vote", deviceId: "remote-device-8", matchId: "m1", side: "a" }), access());
    expect(vote.status).toBe(409);
  });

  describe("limits per address", () => {
    it("one address holds two places in line, whatever device ids it sends", async () => {
      const { arena } = await setup({ replays: [A_WINS] });
      const pick = (deviceId: string, client: Client) =>
        handleCommandRequest(arena, post({ type: "pick", deviceId, cardId: "fox-headphones" }), access({ client }));
      expect((await pick("starts-a-match", OTHER)).status).toBe(200);
      for (let i = 0; i < ARENA_RULES.queuePerAddress; i++) expect((await pick(`flood-device-${i}`, REMOTE)).status).toBe(200);
      const refused = await pick("flood-device-99", REMOTE);
      expect(refused.status).toBe(409);
      expect(arena.snapshot().queue).toHaveLength(ARENA_RULES.queuePerAddress);
      // Someone else still gets in, and replacing your own prompt is not a new place.
      expect((await pick("visitor-device", OTHER)).status).toBe(200);
      const replaced = await handleCommandRequest(arena, post({ type: "remix", deviceId: "visitor-device", subjectId: "nope", twistId: "nope" }), access({ client: OTHER }));
      expect(replaced.status).toBe(429);
    });

    it("says in the log, once, that an address is at its limit in the line", async () => {
      const log = vi.fn();
      const { arena } = await setup({ replays: [A_WINS], log });
      const pick = (deviceId: string) => handleCommandRequest(arena, post({ type: "pick", deviceId, cardId: "fox-headphones" }), access({ client: REMOTE }));
      for (let i = 0; i < 8; i++) await pick(`room-device-${i}`);
      const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("prompts in line"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("queuePerAddress");
    });

    it("keeps a place in a full line for the booth itself", async () => {
      const { arena } = await setup({ replays: [A_WINS] });
      const pick = (deviceId: string, client: Client) =>
        handleCommandRequest(arena, post({ type: "pick", deviceId, cardId: "fox-headphones" }), access({ client }));
      await pick("starts-a-match", from(0));
      for (let i = 1; i <= ARENA_RULES.queueMax; i++) expect((await pick(`remote-device-${i}`, from(i))).status).toBe(200);
      expect((await pick("late-remote-device", from(50))).status).toBe(409);
      expect((await pick("booth-touch-screen", BOOTH)).status).toBe(200);
      expect((await pick("booth-second-tap", BOOTH)).status).toBe(409);
      expect(arena.snapshot().queue).toHaveLength(ARENA_RULES.queueMax + 1);
    });
  });
});

describe("event stream places", () => {
  const open = (arena: Arena, client: Client) => {
    const response = sseResponse(arena, { role: "watch", client });
    if (response.status !== 200) return null;
    const reader = response.body!.getReader();
    return reader.read().then(() => reader);
  };

  it("gives one address a limited number of streams, and says so once", async () => {
    const log = vi.fn();
    const { arena } = await setup({ log });
    const readers = [];
    for (let i = 0; i < ARENA_RULES.perAddressMax; i++) readers.push(await open(arena, REMOTE));
    expect(readers.every(Boolean)).toBe(true);
    expect(arena.clients.screens).toBe(ARENA_RULES.perAddressMax);
    for (let i = 0; i < 3; i++) expect(sseResponse(arena, { role: "watch", client: REMOTE }).status).toBe(503);
    expect(log.mock.calls.filter(([line]) => String(line).includes("event streams"))).toHaveLength(1);
    // Everyone else still gets in. A place comes back when a stream ends.
    const other = await open(arena, OTHER);
    expect(other).not.toBeNull();
    await readers[0]!.cancel();
    const again = await open(arena, REMOTE);
    expect(again).not.toBeNull();
    for (const reader of [...readers.slice(1), other, again]) await reader!.cancel();
    expect(arena.clients.screens).toBe(0);
  });

  it("keeps places for the booth machine when the network holds all the others", async () => {
    const { arena } = await setup();
    const crowd = Array.from({ length: ARENA_RULES.maxClients }, (_, i) => arena.subscribe("watch", () => undefined, from(i)));
    expect(sseResponse(arena, { role: "watch", client: from(9_999) }).status).toBe(503);
    const screens = [];
    for (let i = 0; i < ARENA_RULES.localStreams; i++) {
      const response = sseResponse(arena, { role: "booth", client: BOOTH });
      expect(response.status, `booth stream ${i}`).toBe(200);
      const reader = response.body!.getReader();
      await reader.read();
      screens.push(reader);
    }
    expect(arena.clients).toEqual({ screens: ARENA_RULES.localStreams + ARENA_RULES.maxClients });
    // Past its own places the booth machine waits like anyone.
    expect(sseResponse(arena, { role: "booth", client: BOOTH }).status).toBe(503);
    for (const reader of screens) await reader.cancel();
    for (const unsubscribe of crowd) unsubscribe();
    expect(arena.clients).toEqual({ screens: 0 });
  });

  it("the booth's own places do not take any from the network", async () => {
    const { arena } = await setup();
    const screens = Array.from({ length: ARENA_RULES.localStreams }, () => arena.subscribe("booth", () => undefined, BOOTH));
    const crowd = Array.from({ length: ARENA_RULES.maxClients }, (_, i) => arena.subscribe("watch", () => undefined, from(i)));
    expect(arena.canSubscribe(from(9_999))).toBe(false);
    crowd[0]();
    expect(arena.canSubscribe(from(9_999))).toBe(true);
    for (const unsubscribe of [...screens, ...crowd]) unsubscribe();
  });
});

describe("votes over HTTP", () => {
  /** An arena in the vote phase. Votes sent with `vote` come from another machine unless told otherwise. */
  async function voting() {
    const made = await setup({ replays: [A_WINS] });
    const { arena, clock } = made;
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: "booth-device-1", cardId: "fox-headphones" });
    await runUntil(clock, () => arena.phase === "vote");
    const matchId = arena.snapshot().match!.matchId;
    const vote = (deviceId: string, side: "a" | "b", over: Partial<CommandAccess> = {}) =>
      handleCommandRequest(arena, post({ type: "vote", deviceId, matchId, side }), access(over));
    return { ...made, booth, matchId, vote };
  }

  it("counts one vote per device and lets it change sides", async () => {
    const { arena, booth, vote } = await voting();
    expect((await vote("remote-device-1", "a")).status).toBe(200);
    expect((await vote("remote-device-2", "b", { client: OTHER })).status).toBe(200);
    expect(arena.snapshot().match!.votes).toEqual({ a: 1, b: 1, voters: 2 });
    const tallies = booth.of("vote.tally").length;
    // The same vote again changes nothing and sends nothing.
    await arena.command(
      { type: "vote", deviceId: "remote-device-2", matchId: arena.snapshot().match!.matchId, side: "b" },
      { sender: { address: OTHER.address, trusted: false, wake: false } },
    );
    expect(booth.of("vote.tally")).toHaveLength(tallies);
    expect((await vote("remote-device-9", "b", { client: OTHER })).status).toBe(200);
    expect(arena.snapshot().match!.votes).toEqual({ a: 1, b: 2, voters: 3 });
    expect(arena.phase).toBe("vote");
  });

  it("stops counting new voters from one address at the limit", async () => {
    const log = vi.fn();
    const { arena, clock, vote } = await (async () => {
      const made = await setup({ replays: [A_WINS], log });
      const { arena, clock } = made;
      watch(arena);
      arena.command({ type: "pick", deviceId: "booth-device-1", cardId: "fox-headphones" });
      await runUntil(clock, () => arena.phase === "vote");
      const matchId = arena.snapshot().match!.matchId;
      const vote = (deviceId: string, side: "a" | "b", client: Client) =>
        handleCommandRequest(arena, post({ type: "vote", deviceId, matchId, side }), access({ client }));
      return { ...made, vote };
    })();
    // The judge picked A. One laptop sends 300 votes for B from made-up device ids.
    const statuses: number[] = [];
    for (let i = 0; i < 300; i++) statuses.push((await vote(`stuffed-device-${i}`, "b", REMOTE)).status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(ARENA_RULES.perAddressMax);
    expect(statuses.filter((status) => status === 429)).toHaveLength(300 - ARENA_RULES.perAddressMax);
    expect(arena.snapshot().match!.votes).toEqual({ a: 0, b: ARENA_RULES.perAddressMax, voters: ARENA_RULES.perAddressMax });
    // A voter it already has may still change sides. Other addresses still vote.
    await clock.advance(ARENA_RULES.commandIntervalMs);
    expect((await vote("stuffed-device-0", "a", REMOTE)).status).toBe(200);
    expect((await vote("visitor-device-1", "a", OTHER)).status).toBe(200);
    expect(arena.snapshot().match!.votes).toEqual({ a: 2, b: ARENA_RULES.perAddressMax - 1, voters: ARENA_RULES.perAddressMax + 1 });
    expect(log.mock.calls.filter(([line]) => String(line).includes("voters in one match"))).toHaveLength(1);
  });

  it("ends the vote at a tap from the booth, not from anywhere else", async () => {
    const { arena, vote } = await voting();
    expect((await vote("some-other-machine", "b", { client: REMOTE })).status).toBe(200);
    expect(arena.phase).toBe("vote");
    expect((await vote("booth-touch-screen", "a", { client: BOOTH })).status).toBe(200);
    await tick();
    expect(arena.phase).toBe("reveal");
  });

  it("keeps room for the booth's own tap when the vote is full", async () => {
    const { arena, vote } = await voting();
    const statuses: number[] = [];
    // Six addresses fill every place a vote has for the network.
    for (let i = 0; i < ARENA_RULES.maxClients + 20; i++) statuses.push((await vote(`crowd-device-${i}`, "b", { client: from(i) })).status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(ARENA_RULES.maxClients);
    expect((await vote("late-visitor-01", "a", { client: from(9_000) })).status).toBe(429);
    expect((await vote("booth-touch-screen", "a", { client: BOOTH })).status).toBe(200);
    expect(arena.snapshot().match!.votes).toEqual({ a: 1, b: ARENA_RULES.maxClients, voters: ARENA_RULES.maxClients + 1 });
  });

  it("an operator's token counts as the booth for ending the vote", async () => {
    const { arena, vote } = await voting();
    expect((await vote("kiosk-in-docker", "a", { client: REMOTE, adminToken: TOKEN })).status).toBe(200);
    expect(arena.phase).toBe("vote");
    const tap = await handleCommandRequest(
      arena,
      post({ type: "vote", deviceId: "kiosk-in-docker2", matchId: arena.snapshot().match!.matchId, side: "a" }, bearer(TOKEN)),
      access({ client: REMOTE, adminToken: TOKEN }),
    );
    expect(tap.status).toBe(200);
    await tick();
    expect(arena.phase).toBe("reveal");
  });
});

describe("wake over HTTP", () => {
  async function attract() {
    const made = await setup({ replays: [A_WINS] });
    const { arena, clock } = made;
    watch(arena);
    await runUntil(clock, () => arena.snapshot().match?.attract === true);
    const wake = (over: Partial<CommandAccess>, headers: Record<string, string> = {}) =>
      handleCommandRequest(arena, post({ type: "wake", deviceId: "some-device-1" }, headers), access(over));
    return { ...made, wake };
  }

  it("with ADMIN_TOKEN set, only the booth or an operator stops an attract match", async () => {
    resetTokenAttempts();
    const { arena, wake } = await attract();
    const stranger = await wake({ adminToken: TOKEN, client: REMOTE });
    expect(await stranger.json()).toEqual({ ok: true, result: "awake" });
    expect(arena.snapshot().match?.attract).toBe(true);
    const kiosk = await wake({ adminToken: TOKEN, client: REMOTE }, bearer(TOKEN));
    expect(await kiosk.json()).toEqual({ ok: true, result: "interrupted" });
    expect(arena.phase).toBe("pick");
  });

  it("the booth machine stops an attract match with or without a token set", async () => {
    for (const adminToken of [TOKEN, undefined]) {
      const { arena, wake } = await attract();
      expect(await (await wake({ adminToken, client: BOOTH })).json()).toEqual({ ok: true, result: "interrupted" });
      expect(arena.phase).toBe("pick");
    }
  });

  it("with no ADMIN_TOKEN, a wake from anywhere still counts: the booth may be on another machine", async () => {
    const { arena, wake } = await attract();
    expect(await (await wake({ client: REMOTE })).json()).toEqual({ ok: true, result: "interrupted" });
    expect(arena.phase).toBe("pick");
  });
});
