import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  testMatch: "**/*.browser.ts",
  forbidOnly: !!process.env.CI,
});
