/**
 * Preload for `npm run offline`: this process and every child it starts
 * (through NODE_OPTIONS) act as if the network cable were pulled. Names
 * other than localhost do not resolve, and connections to addresses other
 * than loopback fail at once. Loopback and IPC still work, so the server,
 * its renderer, and the browser can talk to each other.
 *
 * Every blocked attempt is appended to the file in OFFLINE_LOG, so the check
 * can say exactly what tried to reach out.
 */

"use strict";

const dns = require("node:dns");
const fs = require("node:fs");
const net = require("node:net");

const LOG = process.env.OFFLINE_LOG;

function record(what) {
  if (!LOG) return;
  // OFFLINE_TRACE=1 adds where the attempt came from.
  if (process.env.OFFLINE_TRACE === "1") Error.stackTraceLimit = 80;
  const where = process.env.OFFLINE_TRACE === "1" ? `\n${new Error().stack.split("\n").slice(3, 60).join("\n")}` : "";
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} pid=${process.pid} ${what}${where}\n`);
  } catch {
    // Nothing to do: the check reads what it can.
  }
}

function isLocal(host) {
  if (!host) return true;
  const name = String(host).toLowerCase().replace(/^\[|\]$/g, "");
  return name === "localhost" || name.endsWith(".localhost") || name === "::1" || name === "0.0.0.0" || name === "::" || name.startsWith("127.") || name.startsWith("::ffff:127.");
}

function dnsError(hostname) {
  return Object.assign(new Error(`getaddrinfo EAI_AGAIN ${hostname}`), { code: "EAI_AGAIN", errno: -3001, syscall: "getaddrinfo", hostname });
}

const lookup = dns.lookup;
dns.lookup = function blockedLookup(hostname, options, callback) {
  const done = typeof options === "function" ? options : callback;
  if (isLocal(hostname)) return lookup.call(dns, hostname, options, callback);
  record(`dns ${hostname}`);
  process.nextTick(done, dnsError(hostname));
  return undefined;
};

const promisesLookup = dns.promises.lookup;
dns.promises.lookup = async function blockedPromisesLookup(hostname, options) {
  if (isLocal(hostname)) return promisesLookup.call(dns.promises, hostname, options);
  record(`dns ${hostname}`);
  throw dnsError(hostname);
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function blockedConnect(...args) {
  // net.connect() passes its arguments already normalized, as [options, callback].
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first && typeof first === "object" ? first : null;
  // A unix socket or named pipe is local by definition.
  const path = options ? options.path : typeof first === "string" && !/^\d+$/.test(first) ? first : undefined;
  const host = options ? options.host : typeof args[1] === "string" ? args[1] : undefined;
  if (path === undefined && host && net.isIP(String(host).replace(/^\[|\]$/g, "")) && !isLocal(host)) {
    record(`connect ${host}`);
    const error = Object.assign(new Error(`connect ENETUNREACH ${host}`), { code: "ENETUNREACH", syscall: "connect", address: host });
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return connect.apply(this, args);
};

// With OFFLINE_TRACE=1, also log where each outside fetch() came from: the
// socket-level stack above shows only the request queue.
if (process.env.OFFLINE_TRACE === "1" && typeof globalThis.fetch === "function") {
  const fetchFn = globalThis.fetch;
  globalThis.fetch = function tracedFetch(input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url;
    try {
      if (url && !isLocal(new URL(url).hostname)) record(`fetch ${url}`);
    } catch {
      // Not a URL: let fetch say so.
    }
    return fetchFn.call(this, input, init);
  };
}
