/**
 * Who is on the other end of the socket. Server only.
 *
 * A Next.js route handler gets the request's headers and nothing about its
 * socket. Next.js fills in `x-forwarded-for` only when the client sent none,
 * so on a direct connection that header says whatever the client wants. The
 * operator check and the per-address limits need the real address.
 *
 * Node publishes every incoming request on the `http.server.request.start`
 * diagnostics channel before any handler sees it. `installPeerStamp` (called
 * from src/instrumentation.ts when the server starts) subscribes and writes
 * the socket's address into a request header, replacing whatever the client
 * sent under that name. The value starts with a secret made at startup, so
 * a stamp cannot be confused with a header a client made up in a process
 * where the stamp was never installed. A request with no valid stamp has an
 * unknown peer: it is never local, and all unknown peers share one limit.
 *
 * The secret stays in this process. Next.js forwards request headers when
 * next.config.ts rewrites to another host, so strip PEER_HEADER there if a
 * rewrite is ever added.
 */

import { randomBytes } from "node:crypto";
import diagnostics from "node:diagnostics_channel";
import type { IncomingHttpHeaders } from "node:http";

export const PEER_HEADER = "x-arena-peer";

/** Headers a proxy or tunnel adds. A request that has one did not come straight from a browser on this machine. */
const FORWARDING_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-server",
  "forwarded",
  "via",
  "x-real-ip",
  "x-client-ip",
  "true-client-ip",
  "cf-connecting-ip",
  "fly-client-ip",
] as const;

interface PeerState {
  secret: string;
  installed: boolean;
}

/** On globalThis: Next.js bundles the instrumentation file and the route handlers apart, and both must see one state. */
const STATE_KEY = Symbol.for("arena.peer");

function state(): PeerState {
  const holder = globalThis as { [STATE_KEY]?: PeerState };
  return (holder[STATE_KEY] ??= { secret: randomBytes(16).toString("hex"), installed: false });
}

export interface Peer {
  /** The socket's remote address ("192.168.1.23", "::1"). Null when the request carries no valid stamp. */
  address: string | null;
  /** The socket is this machine's own loopback interface. */
  loopback: boolean;
  /** The request arrived with forwarding headers: a proxy or a tunnel passed it on. */
  proxied: boolean;
}

export const UNKNOWN_PEER: Peer = { address: null, loopback: false, proxied: false };

/** "::ffff:192.168.1.23" (an IPv4 client on a dual-stack socket) is "192.168.1.23". */
export function normalizeAddress(address: string | undefined | null): string | null {
  if (!address) return null;
  const clean = address.trim().toLowerCase();
  if (!clean || /\s/.test(clean)) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(clean);
  return mapped ? mapped[1] : clean;
}

/** 127.0.0.0/8 and ::1. Remote machines cannot connect from these. */
export function isLoopbackAddress(address: string | null): boolean {
  if (!address) return false;
  return address === "::1" || /^127(?:\.\d{1,3}){3}$/.test(address);
}

/** The stamp for one request. Exported for tests. */
export function peerStamp(secret: string, remoteAddress: string | undefined | null, headers: IncomingHttpHeaders): string | null {
  const address = normalizeAddress(remoteAddress);
  if (!address) return null;
  const proxied = FORWARDING_HEADERS.some((name) => headers[name] !== undefined);
  return `${secret} ${proxied ? "proxied" : "direct"} ${address}`;
}

/**
 * Starts stamping every request this process's HTTP servers receive. Safe
 * to call more than once.
 */
export function installPeerStamp(): void {
  const current = state();
  if (current.installed) return;
  current.installed = true;
  diagnostics.subscribe("http.server.request.start", (message) => {
    const { request, socket } = message as {
      request?: { headers?: IncomingHttpHeaders };
      socket?: { remoteAddress?: string };
    };
    const headers = request?.headers;
    if (!headers) return;
    // Whatever the client sent under this name goes first, so a failure below cannot leave it in place.
    delete headers[PEER_HEADER];
    const stamp = peerStamp(current.secret, socket?.remoteAddress, headers);
    if (stamp) headers[PEER_HEADER] = stamp;
  });
}

/** True once `installPeerStamp` ran in this process. */
export function peerStampInstalled(): boolean {
  return state().installed;
}

/** The peer of the request these headers came with. */
export function readPeer(headers: Headers): Peer {
  const current = state();
  if (!current.installed) return UNKNOWN_PEER;
  const parts = (headers.get(PEER_HEADER) ?? "").split(" ");
  if (parts.length !== 3 || parts[0] !== current.secret) return UNKNOWN_PEER;
  const address = normalizeAddress(parts[2]);
  if (!address) return UNKNOWN_PEER;
  return { address, loopback: isLoopbackAddress(address), proxied: parts[1] !== "direct" };
}

/** "localhost:3000", "127.0.0.1", "[::1]:3210": a Host header that names this machine's loopback. */
export function isLoopbackHost(host: string | null | undefined): boolean {
  const match = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?$/i.exec(host?.trim() ?? "");
  return match !== null;
}

/**
 * True for a request made on this machine, straight to this server: a
 * loopback socket, no proxy in between, and a Host header that names
 * loopback. A page that reaches 127.0.0.1 through DNS rebinding sends its
 * own host name, so it fails the last test.
 */
export function isLocalRequest(peer: Peer, headers: Headers): boolean {
  return peer.loopback && !peer.proxied && isLoopbackHost(headers.get("host"));
}

/** Counted as one client when the address is not known. */
export const UNKNOWN_CLIENT = "unknown";

/**
 * One name for everything a single client can connect from. An IPv4 address
 * is itself. An IPv6 client holds a whole /64 and can use any address in
 * it, so the first four groups stand for all of them.
 */
export function addressKey(address: string): string {
  if (!address.includes(":")) return address;
  const [head, tail = ""] = address.split("%")[0].split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  // "::" stands for as many zero groups as it takes to make eight.
  const groups = address.includes("::") ? [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back] : front;
  const prefix = groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "") || "0");
  return `${prefix.join(":")}::/64`;
}

/**
 * The address to count a client under for per-address limits: the
 * socket's. X-Forwarded-For is never read: a client that reaches the
 * server directly could otherwise pick a new address for every request, or
 * someone else's.
 */
export function clientAddress(peer: Peer): string {
  return peer.address ? addressKey(peer.address) : UNKNOWN_CLIENT;
}

/** Who sent a request, as the arena needs to know it. */
export interface Client {
  /** What per-address limits count this client under. */
  address: string;
  /** Made on this machine, straight to this server: the booth's own browser. */
  local: boolean;
}

/**
 * Who sent the request these headers came with. Do not put a reverse proxy
 * on this machine in front of the app: one that adds no forwarding header
 * (nginx with a bare `proxy_pass`) makes every visitor look like the booth
 * machine. `trustLoopback` is `getEnv().trustLoopback`: when it is false,
 * no request is local, whatever its socket says.
 */
export function clientOf(headers: Headers, trustLoopback: boolean): Client {
  const peer = readPeer(headers);
  return { address: clientAddress(peer), local: trustLoopback && isLocalRequest(peer, headers) };
}
