import { defineConfig } from "@playwright/test";

// The hidden runner (run.mjs) sets BENCH_BASE_URL to the local server it
// starts for the build under test. Chrome is used from the installed system
// copy; no browsers are downloaded.
export default defineConfig({
  testDir: "tests",
  testMatch: "**/*.spec.mjs",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  reporter: "json",
  use: {
    channel: "chrome",
    headless: true,
    baseURL: process.env.BENCH_BASE_URL,
  },
});
