/**
 * The peer stamp: the socket's address reaches a handler through a request
 * header that no client can forge. Real HTTP server, real sockets.
 */
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addressKey,
  clientAddress,
  clientOf,
  installPeerStamp,
  isLocalRequest,
  isLoopbackAddress,
  isLoopbackHost,
  normalizeAddress,
  PEER_HEADER,
  peerStampInstalled,
  readPeer,
  UNKNOWN_CLIENT,
  UNKNOWN_PEER,
  type Peer,
} from "@/server/peer";

/** What the handler saw for each request path. */
const seen = new Map<string, Headers>();
let server: http.Server;
let port = 0;

function toHeaders(req: http.IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}

function get(path: string, headers: Record<string, string> = {}, host = "127.0.0.1"): Promise<void> {
  return new Promise((resolve, reject) => {
    http
      .get({ host, port, path, headers, agent: false }, (res) => {
        res.resume();
        res.on("end", resolve);
      })
      .on("error", reject);
  });
}

/** Writes a request by hand, so the header lines are exactly these. */
function raw(lines: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(`${lines.join("\r\n")}\r\n\r\n`));
    socket.on("data", () => undefined);
    socket.on("close", () => resolve());
    socket.on("error", reject);
  });
}

describe("before the stamp is installed", () => {
  it("knows no peer, whatever the headers say", () => {
    expect(peerStampInstalled()).toBe(false);
    expect(readPeer(new Headers({ [PEER_HEADER]: "anything direct 127.0.0.1" }))).toEqual(UNKNOWN_PEER);
    expect(readPeer(new Headers())).toEqual(UNKNOWN_PEER);
  });
});

describe("the peer stamp", () => {
  beforeAll(async () => {
    installPeerStamp();
    installPeerStamp();
    server = http.createServer((req, res) => {
      seen.set(req.url ?? "", toHeaders(req));
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const peerOf = (path: string): Peer => readPeer(seen.get(path) ?? new Headers());

  it("gives the handler the socket's address", async () => {
    await get("/plain");
    expect(peerOf("/plain")).toEqual({ address: "127.0.0.1", loopback: true, proxied: false });
    expect(isLocalRequest(peerOf("/plain"), seen.get("/plain")!)).toBe(true);
  });

  it("replaces a stamp the client sent, in any spelling and any number of lines", async () => {
    const real = seen.get("/plain")?.get(PEER_HEADER) ?? "";
    const forged = real.replace("127.0.0.1", "10.9.9.9");
    await raw([
      "GET /forged HTTP/1.1",
      "Host: localhost",
      `X-Arena-Peer: ${forged}`,
      `x-arena-peer: ${forged}`,
      `X-ARENA-PEER: guess direct 127.0.0.1`,
      "Connection: close",
    ]);
    expect(seen.get("/forged")?.get(PEER_HEADER)).toBe(real);
    expect(peerOf("/forged").address).toBe("127.0.0.1");
  });

  it("stamps every request on a kept-alive socket", async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const viaAgent = (path: string, headers: Record<string, string> = {}) =>
      new Promise<void>((resolve, reject) => {
        http
          .get({ host: "127.0.0.1", port, path, headers, agent }, (res) => {
            res.resume();
            res.on("end", resolve);
          })
          .on("error", reject);
      });
    await viaAgent("/keep-1");
    await viaAgent("/keep-2", { [PEER_HEADER]: "guess direct 10.8.8.8" });
    agent.destroy();
    expect(peerOf("/keep-1").address).toBe("127.0.0.1");
    expect(peerOf("/keep-2").address).toBe("127.0.0.1");
  });

  it("marks a request that came with forwarding headers as proxied, so it is never local", async () => {
    for (const [index, name] of ["x-forwarded-for", "forwarded", "via", "x-real-ip", "x-forwarded-proto", "cf-connecting-ip"].entries()) {
      const path = `/proxied-${index}`;
      await get(path, { [name]: "203.0.113.7" });
      expect(peerOf(path), name).toEqual({ address: "127.0.0.1", loopback: true, proxied: true });
      expect(isLocalRequest(peerOf(path), seen.get(path)!), name).toBe(false);
    }
  });

  it("is not local when the Host header names another site (DNS rebinding)", async () => {
    await raw(["GET /rebind HTTP/1.1", "Host: evil.example:3000", "Connection: close"]);
    expect(peerOf("/rebind").loopback).toBe(true);
    expect(isLocalRequest(peerOf("/rebind"), seen.get("/rebind")!)).toBe(false);
  });

  it("does not accept a stamp with the wrong secret or shape", () => {
    const real = seen.get("/plain")?.get(PEER_HEADER) ?? "";
    const [secret] = real.split(" ");
    expect(secret).toMatch(/^[0-9a-f]{32}$/);
    expect(readPeer(new Headers({ [PEER_HEADER]: real }))).toMatchObject({ address: "127.0.0.1" });
    expect(readPeer(new Headers({ [PEER_HEADER]: real.replace(secret, "0".repeat(32)) }))).toEqual(UNKNOWN_PEER);
    expect(readPeer(new Headers({ [PEER_HEADER]: `${secret} direct` }))).toEqual(UNKNOWN_PEER);
    expect(readPeer(new Headers({ [PEER_HEADER]: `${secret} direct 127.0.0.1 extra` }))).toEqual(UNKNOWN_PEER);
    expect(readPeer(new Headers({ [PEER_HEADER]: `${secret}, ${secret} direct 127.0.0.1` }))).toEqual(UNKNOWN_PEER);
  });
});

describe("addresses", () => {
  it("normalizes IPv4-mapped addresses", () => {
    expect(normalizeAddress("::ffff:192.168.1.23")).toBe("192.168.1.23");
    expect(normalizeAddress("::FFFF:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeAddress(" 10.0.0.5 ")).toBe("10.0.0.5");
    expect(normalizeAddress("FE80::1")).toBe("fe80::1");
    expect(normalizeAddress("")).toBeNull();
    expect(normalizeAddress(undefined)).toBeNull();
    expect(normalizeAddress("10.0.0.5 direct")).toBeNull();
  });

  it("knows loopback from everything else", () => {
    for (const address of ["127.0.0.1", "127.8.9.10", "::1"]) expect(isLoopbackAddress(address), address).toBe(true);
    for (const address of ["192.168.1.23", "10.127.0.1", "172.17.0.1", "::2", "fe80::1", "1127.0.0.1", "127.0.0.1.evil", null]) {
      expect(isLoopbackAddress(address), String(address)).toBe(false);
    }
  });

  it("knows a loopback Host header", () => {
    for (const host of ["localhost", "localhost:3000", "LOCALHOST:3210", "127.0.0.1", "127.0.0.1:3000", "[::1]", "[::1]:3000"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of ["192.168.1.20:3000", "booth.local:3000", "localhost.evil.example", "evil.example", "127.0.0.1.evil.example", "localhost:3000@evil", "", null, undefined]) {
      expect(isLoopbackHost(host), String(host)).toBe(false);
    }
  });
});

describe("addressKey", () => {
  it("is the address itself for IPv4", () => {
    expect(addressKey("192.168.1.23")).toBe("192.168.1.23");
    expect(addressKey("127.0.0.1")).toBe("127.0.0.1");
  });

  it("is the /64 for IPv6, however the address is written", () => {
    const key = "2001:db8:1:2::/64";
    for (const address of ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::1", "2001:0db8:0001:0002:ffff:ffff:ffff:ffff", "2001:db8:1:2::"]) {
      expect(addressKey(address), address).toBe(key);
    }
    expect(addressKey("2001:db8:1:3::1")).not.toBe(key);
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
    expect(addressKey("fe80::1c2d:3e4f%eth0")).toBe("fe80:0:0:0::/64");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
  });
});

describe("clientAddress", () => {
  const direct = (address: string): Peer => ({ address, loopback: isLoopbackAddress(address), proxied: false });
  const proxied = (address: string): Peer => ({ address, loopback: isLoopbackAddress(address), proxied: true });

  it("is the socket's address, passed on by a proxy or not", () => {
    expect(clientAddress(direct("192.168.1.23"))).toBe("192.168.1.23");
    expect(clientAddress(proxied("192.168.1.23"))).toBe("192.168.1.23");
    expect(clientAddress(proxied("127.0.0.1"))).toBe("127.0.0.1");
    expect(clientAddress(direct("2001:db8:1:2::9"))).toBe("2001:db8:1:2::/64");
  });

  it("puts every unknown peer under one name", () => {
    expect(clientAddress(UNKNOWN_PEER)).toBe(UNKNOWN_CLIENT);
  });
});

describe("clientOf", () => {
  /** The headers of a real stamped request from this machine, sent with `extra` on top. */
  const stamped = (extra: Record<string, string> = {}) =>
    new Promise<Headers>((resolve, reject) => {
      const probe = http.createServer((req, res) => {
        const seenHeaders = new Headers();
        for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") seenHeaders.set(name, value);
        res.end("ok");
        probe.close();
        resolve(seenHeaders);
      });
      probe.listen(0, "127.0.0.1", () => {
        const { port: probePort } = probe.address() as AddressInfo;
        http
          .get({ host: "127.0.0.1", port: probePort, path: "/", headers: { host: "127.0.0.1:3000", ...extra }, agent: false }, (res) => res.resume())
          .on("error", reject);
      });
    });

  it("is unknown and not local for a request with no stamp", () => {
    expect(clientOf(new Headers({ host: "localhost:3000" }), true)).toEqual({ address: UNKNOWN_CLIENT, local: false });
  });

  it("calls a request from this machine's own browser local", async () => {
    expect(clientOf(await stamped(), true)).toEqual({ address: "127.0.0.1", local: true });
  });

  it("calls no request local while a leftover setting says a proxy may be in front", async () => {
    // As nginx with a bare proxy_pass would send it: a loopback socket and no forwarding header.
    expect(clientOf(await stamped(), false)).toEqual({ address: "127.0.0.1", local: false });
  });

  it("never reads X-Forwarded-For for the address, and a request that carries one is not local", async () => {
    // A client could write any address there, or the booth's own.
    for (const claimed of ["203.0.113.7", "192.168.1.5", "127.0.0.1"]) {
      expect(clientOf(await stamped({ "x-forwarded-for": claimed }), true), claimed).toEqual({ address: "127.0.0.1", local: false });
    }
  });
});
