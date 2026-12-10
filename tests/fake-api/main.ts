/**
 * Starts the fake inference API (tests/fake-api/fake-api.ts) until stopped.
 * The browser tests run it on port 3211:
 *
 *   npx tsx tests/fake-api/main.ts --port 3211
 *
 * Point an app at it with AKAMAI_BASE_URL=http://127.0.0.1:3211/v1 and any
 * AKAMAI_API_KEY. Change what fails with POST /__faults.
 */

import { startFakeApi } from "./fake-api";

function flag(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main(): Promise<void> {
  const api = await startFakeApi({ port: Number(flag("port", "3211")), host: flag("host", "127.0.0.1") });
  console.log(`Fake inference API on ${api.baseUrl} (faults: POST ${api.url}/__faults)`);
  const stop = () => void api.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
