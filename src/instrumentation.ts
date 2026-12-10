/**
 * Runs once when the Next.js server starts, before it takes requests.
 *
 * It stamps every request with its socket's address (src/server/peer.ts).
 * The operator check and the per-address limits read that stamp.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { installPeerStamp } = await import("@/server/peer");
    installPeerStamp();
  }
}
