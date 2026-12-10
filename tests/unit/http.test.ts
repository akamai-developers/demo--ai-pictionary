import { describe, expect, it } from "vitest";
import { isJsonRequest, readBodyText } from "@/server/http";

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api", { method: "POST", headers, body, duplex: "half" } as RequestInit);

/** A body sent in chunks: no Content-Length. Counts what the reader pulled. */
function chunked(total: number, chunk = 1024): { stream: ReadableStream<Uint8Array>; pulled: () => number; cancelled: () => boolean } {
  let sent = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) return controller.close();
      const size = Math.min(chunk, total - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(0x61));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, pulled: () => sent, cancelled: () => cancelled };
}

describe("isJsonRequest", () => {
  it("takes application/json, with or without parameters", () => {
    for (const type of ["application/json", "Application/JSON", "application/json; charset=utf-8", " application/json ;charset=utf-8"]) {
      expect(isJsonRequest(post("{}", { "content-type": type })), type).toBe(true);
    }
  });

  it("refuses every type a page on another site can send without a preflight, and look-alikes", () => {
    for (const type of ["text/plain", "text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonp", "application/json-patch+json", "text/json", ""]) {
      expect(isJsonRequest(post("{}", { "content-type": type })), type).toBe(false);
    }
    expect(isJsonRequest(new Request("http://localhost/api", { method: "POST" }))).toBe(false);
  });
});

describe("readBodyText", () => {
  it("reads a body under the limit", async () => {
    expect(await readBodyText(post('{"a":1}'), 4096)).toEqual({ ok: true, text: '{"a":1}' });
    expect(await readBodyText(post(null), 4096)).toEqual({ ok: true, text: "" });
    expect(await readBodyText(post("x".repeat(4096)), 4096)).toMatchObject({ ok: true });
  });

  it("decodes like request.text(): UTF-8, without a byte order mark", async () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"prompt":"café"}', "utf8")]);
    expect(await readBodyText(post(bytes), 4096)).toEqual({ ok: true, text: '{"prompt":"café"}' });
  });

  it("refuses a declared length over the limit without reading the body", async () => {
    const body = chunked(10_000);
    const request = post(body.stream, { "content-length": "10000" });
    expect(await readBodyText(request, 4096)).toEqual({ ok: false, reason: "too-large" });
    expect(body.pulled()).toBeLessThanOrEqual(1024);
  });

  it("stops reading a chunked body at the limit, whatever its real size", async () => {
    const body = chunked(512 * 1024 * 1024);
    const result = await readBodyText(post(body.stream), 4096);
    expect(result).toEqual({ ok: false, reason: "too-large" });
    // It read just past the limit and cancelled: nowhere near the 512 MB on offer.
    expect(body.pulled()).toBeLessThanOrEqual(8 * 1024);
    expect(body.cancelled()).toBe(true);
  });

  it("stops when the Content-Length lies", async () => {
    const body = chunked(1024 * 1024);
    expect(await readBodyText(post(body.stream, { "content-length": "10" }), 4096)).toEqual({ ok: false, reason: "too-large" });
    expect(body.pulled()).toBeLessThanOrEqual(8 * 1024);
  });

  it("reports a body that fails mid-read", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("socket closed"));
      },
    });
    expect(await readBodyText(post(stream), 4096)).toEqual({ ok: false, reason: "unreadable" });
  });
});
