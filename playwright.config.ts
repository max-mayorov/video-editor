import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  testMatch: "**/*.browser.ts",
  forbidOnly: !!process.env.CI,
  // BROWSER_CHANNEL=chrome uses the Chrome on this computer instead of Playwright's own browser.
  use: { channel: process.env.BROWSER_CHANNEL },
});
