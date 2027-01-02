import { expect, test } from "vitest";
import { claudeOnThisMac } from "../src/claude/claudeOnThisMac.ts";

test("tests can't reach the real Claude API, even with the editor's own connection to it", async () => {
  const claude = claudeOnThisMac();

  expect(await claude.problem()).toBe(
    "The editor has no Claude API key. Set ANTHROPIC_API_KEY, or sign in with “ant auth login”, then start the editor again.",
  );
  await expect(claude.submit([], new AbortController().signal)).rejects.toThrow();
});
