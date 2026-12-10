import { defineConfig, devices } from "@playwright/test";

/**
 * Browser tests. Playwright starts two servers and stops them after:
 *
 * - The fake inference API (tests/fake-api) on port 3211. The app points at
 *   it with a fake key, so a test can switch the booth to live and inject
 *   failures (tests/e2e/failures.spec.ts), and no test ever reaches the real
 *   API, whatever is in .env.
 * - The app: `next dev` on port 3210 in replay mode. It stores matches in
 *   data/e2e and builds into .next-e2e, both emptied before each run, so
 *   tests never touch ./data, always start from a freshly seeded board, and
 *   never share a build cache with your own `npm run dev`.
 *
 * DEV_SCENES=1 turns on the dev scene freezer (POST /api/dev/scene), so a
 * test can put the arena in any phase of a recording.
 */
const PORT = 3210;
const FAKE_API_PORT = 3211;
const DATA_DIR = "data/e2e";
/** Its own build folder, cleared each run: see `distDir` in next.config.ts. */
const DIST_DIR = ".next-e2e";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
    },
  ],
  webServer: [
    {
      command: `npx tsx tests/fake-api/main.ts --port ${FAKE_API_PORT}`,
      url: `http://127.0.0.1:${FAKE_API_PORT}/__health`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      // On this machine only (-H 127.0.0.1). The default is every interface, and this server has
      // the dev scene route open: anyone on the same network could drive it while the tests run.
      command: `node -e "for (const d of ['${DATA_DIR}', '${DIST_DIR}']) require('fs').rmSync(d, { recursive: true, force: true })" && npx next dev -p ${PORT} -H 127.0.0.1`,
      url: `http://localhost:${PORT}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        DEMO_MODE: "replay",
        PORT: String(PORT),
        DATA_DIR,
        EVENT_NAME: "e2e",
        DEV_SCENES: "1",
        NEXT_DIST_DIR: DIST_DIR,
        // Shell values beat .env, so the real key is never used here.
        AKAMAI_API_KEY: "e2e-fake-key",
        AKAMAI_BASE_URL: `http://127.0.0.1:${FAKE_API_PORT}/v1`,
        // And so do empty ones. The operator tests run with no token, from this machine, which is
        // the one case where operator commands work without one. A token in .env (a booth in
        // Docker has one) would make them fail.
        ADMIN_TOKEN: "",
      },
    },
  ],
});
