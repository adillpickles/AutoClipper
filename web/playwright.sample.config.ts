import { defineConfig, devices } from "@playwright/test";

// Browser tests of sample mode and its guided tour (#347, e2e/sample/). The app is built with
// NEXT_PUBLIC_API_MODE=sample over a small synthetic sample set (`scripts/make-test-sample.mjs`,
// FFmpeg test patterns in public/sample-test/), so no real clips, backend or network are needed.
// Run with `npm run test:e2e:sample`. Outside CI an already running server on PORT is reused, so
// stop a sample server built over the real set first.

const PORT = Number(process.env.E2E_SAMPLE_PORT ?? 3820);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const CI = Boolean(process.env.CI);

export default defineConfig({
  testDir: "./e2e/sample",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: CI,
  retries: 0,
  workers: CI ? 2 : undefined,
  reporter: CI
    ? [["github"], ["html", { open: "never" }]]
    : [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    {
      name: "phone",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 375, height: 812 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  webServer: {
    command: `node scripts/make-test-sample.mjs && npm run build:sample && npm run start -- --hostname 127.0.0.1 --port ${PORT}`,
    url: BASE_URL,
    reuseExistingServer: !CI,
    timeout: 240_000,
    env: {
      NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_API_MODE: "sample",
      NEXT_PUBLIC_SAMPLE_BASE: "/sample-test",
      SAMPLE_DATA_DIR: "public/sample-test",
    },
  },
});
