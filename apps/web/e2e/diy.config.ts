import { defineConfig } from "@playwright/test";

// Separate cross-repository gate. The default suite needs only this checkout.
export default defineConfig({ testDir: ".", testMatch: "diy.acceptance.ts", workers: 1 });
