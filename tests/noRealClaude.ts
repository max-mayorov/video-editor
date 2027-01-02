import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Makes sure that no test reaches the real Claude API, even when something is sent without the stand-in: the SDK finds
 * no key, not even a sign-in on this computer, points at an address that doesn't exist, and nothing in the tests can
 * reach other computers.
 */
for (const name of Object.keys(process.env)) if (name.startsWith("ANTHROPIC_")) Reflect.deleteProperty(process.env, name);
process.env.ANTHROPIC_CONFIG_DIR = mkdtempSync(join(tmpdir(), "no-claude-sign-in-"));
process.env.ANTHROPIC_BASE_URL = "http://claude.invalid";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const fetchOnThisComputer = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!LOCAL_HOSTS.has(url.hostname)) return Promise.reject(new Error(`Tests may not reach ${url.hostname}`));
  return fetchOnThisComputer(input, init);
};
