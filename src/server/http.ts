/**
 * What the JSON routes share: the content-type gate and a body reader that
 * stops at a size limit.
 */

/**
 * True when the request says its body is JSON. A page on another site
 * cannot send that content type without a CORS preflight, and this app
 * answers none, so it cannot post here. A form or a `text/plain` fetch
 * needs no preflight, which is why those are refused.
 */
export function isJsonRequest(request: Request): boolean {
  return /^application\/json\s*(;|$)/i.test((request.headers.get("content-type") ?? "").trim());
}

export type BodyText = { ok: true; text: string } | { ok: false; reason: "too-large" | "unreadable" };

/**
 * Reads a request body as text and gives up past `maxBytes`.
 *
 * `request.text()` reads everything first. A body sent in chunks has no
 * Content-Length, and a client can lie about one, so a single request could
 * hold gigabytes in memory before any size check ran.
 */
export async function readBodyText(request: Request, maxBytes: number): Promise<BodyText> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return { ok: false, reason: "too-large" };
  const body = request.body;
  if (!body) return { ok: true, text: "" };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "too-large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  // The same decoding as request.text(): UTF-8, a leading byte order mark dropped.
  return { ok: true, text: new TextDecoder().decode(Buffer.concat(chunks)) };
}
