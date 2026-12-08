import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./test",
  testMatch: "browser.e2e.ts",
  workers: 1,
  timeout: 90_000,
  reporter: "line",
  use: {
    browserName: "chromium",
    baseURL: "http://127.0.0.1:5176",
    headless: true,
    launchOptions: process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
  },
  webServer: {
    command: "pnpm --filter @agent-plane/web exec vite preview --host 127.0.0.1 --port 5176 --strictPort",
    url: "http://127.0.0.1:5176",
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
