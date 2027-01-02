import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import "./noRealClaude.ts";
import { type Claude, type ClaudeRequest, NotSentError } from "../src/claude/claude.ts";
import { claudeOnThisMac } from "../src/claude/claudeOnThisMac.ts";

type Answer = (request: IncomingMessage, response: ServerResponse) => void;

/** What the local server answers, in order. The last one is repeated. It only speaks to this computer. */
let answers: Answer[] = [];
let received: string[] = [];
let claude: Claude;

const server = createServer((request, response) => {
  request.resume().on("end", () => {
    received.push(`${request.method ?? ""} ${request.url ?? ""}`);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    answer?.(request, response);
  });
});

beforeEach(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("ANTHROPIC_API_KEY", "not-a-real-key");
  received = [];
  claude = claudeOnThisMac({ msBetweenLooks: 1 });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const says =
  (status: number, body: unknown): Answer =>
  (_request, response) => {
    // The SDK's own tries would only make the tests slower.
    response.writeHead(status, { "content-type": "application/json", "x-should-retry": "false" });
    response.end(JSON.stringify(body));
  };
const fails = (status: number, message = "No") => says(status, { type: "error", error: { type: "api_error", message } });
const hangsUp: Answer = (request) => request.socket.destroy();

const requests: ClaudeRequest[] = [
  { customId: "first-1", params: { model: "claude-haiku-5-5", max_tokens: 1, messages: [{ role: "user", content: "Hi" }] } },
];
const submit = () => claude.submit(requests, new AbortController().signal);
const errorOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => error,
  );

test.each([
  ["hangs up", hangsUp],
  ["fails", (_request, response) => response.writeHead(500).end()],
] as [string, Answer][])("sends a batch only once when Claude %s, because it may have been taken", async (_name, answer) => {
  answers = [answer];

  const error = await errorOf(submit());

  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(NotSentError);
  expect(received).toHaveLength(1);
});

test.each([400, 401, 413])("knows that a batch wasn't taken after an answer with status %i", async (status) => {
  answers = [fails(status, "Your credit balance is too low")];

  expect(await errorOf(submit())).toBeInstanceOf(NotSentError);
  expect(received).toHaveLength(1);
});

test("knows that a batch wasn't taken when Claude couldn't be connected to", async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));

  expect(await errorOf(submit())).toBeInstanceOf(NotSentError);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

test("knows that a batch wasn't taken when none of Claude's addresses could be connected to", async () => {
  const refused = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" });
  const cause = Object.assign(new AggregateError([refused(), refused()]), { code: "ECONNREFUSED" });
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed", { cause })));
  claude = claudeOnThisMac({ msBetweenLooks: 1 });

  expect(await errorOf(submit())).toBeInstanceOf(NotSentError);
  vi.unstubAllGlobals();
});

test("sends a batch again when Claude was too busy to take it", async () => {
  answers = [fails(429), fails(429), says(200, { id: "msgbatch_1" })];

  expect(await submit()).toBe("msgbatch_1");
  expect(received).toHaveLength(3);
});

test("keeps waiting for a batch while Claude can't be reached", async () => {
  const batch = (processing_status: string) => says(200, { id: "msgbatch_1", processing_status, results_url: "/results" });
  const result = { custom_id: "first-1", result: { type: "expired" } };
  answers = [
    batch("in_progress"),
    hangsUp,
    hangsUp,
    hangsUp,
    hangsUp,
    fails(529),
    fails(429),
    batch("ended"),
    fails(500),
    batch("ended"),
    (_request, response) => response.writeHead(200, { "content-type": "application/x-jsonl" }).end(JSON.stringify(result)),
  ];

  expect(await claude.results("msgbatch_1", new AbortController().signal)).toEqual([result]);
}, 30_000);

test("stops waiting for a batch when waiting can't help", async () => {
  answers = [fails(401)];

  expect(await errorOf(claude.results("msgbatch_1", new AbortController().signal))).toMatchObject({
    message: expect.stringContaining("API key") as string,
  });
  expect(received).toHaveLength(1);
});

test("knows that a batch wasn't taken when the app stops between two tries", async () => {
  answers = [fails(429)];
  const patient = claudeOnThisMac({ msBetweenLooks: 60_000 });
  const control = new AbortController();
  const error = errorOf(patient.submit(requests, control.signal));
  await vi.waitFor(() => {
    expect(received).toHaveLength(1);
  });
  // Otherwise the app would stop while the answer is still on its way.
  await new Promise((resolve) => setTimeout(resolve, 100));
  control.abort();

  expect(await error).toBeInstanceOf(NotSentError);
});

test("sends a batch only once when the network goes away after it was sent", async () => {
  answers = [hangsUp];
  const fetchOnThisComputer = globalThis.fetch;
  vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) =>
    fetchOnThisComputer(...request).catch(() => {
      const cause = Object.assign(new Error("read EHOSTUNREACH"), { code: "EHOSTUNREACH", syscall: "read" });
      throw new TypeError("fetch failed", { cause });
    }),
  );
  claude = claudeOnThisMac({ msBetweenLooks: 1 });

  expect(await errorOf(submit())).not.toBeInstanceOf(NotSentError);
  vi.unstubAllGlobals();
  expect(received).toHaveLength(1);
});

test.each([
  ["the batch", [fails(404)]],
  ["its answers", [says(200, { id: "msgbatch_1", processing_status: "ended", results_url: null })]],
] as [string, Answer[]][])("says so when Claude doesn't have %s any more", async (_name, given) => {
  answers = given;

  expect(await claude.results("msgbatch_1", new AbortController().signal)).toBeNull();
});

test("says what to do when there is no key", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  claude = claudeOnThisMac({ msBetweenLooks: 1 });

  expect(await claude.problem()).toContain("has no Claude API key");
  expect(await errorOf(submit())).toBeInstanceOf(NotSentError);
  expect(received).toEqual([]);
});
