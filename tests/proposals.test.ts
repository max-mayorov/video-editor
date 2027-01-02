import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { Analysis, Outing, Proposing } from "../src/api.ts";
import { type Claude, ClaudeError, NotSentError } from "../src/claude/claude.ts";
import { type RunningServer, startServer } from "../src/server/startServer.ts";
import type { Stitcher } from "../src/stitching/stitcher.ts";
import { folderWith, insvFile } from "./generatedFiles.ts";
import { type AnsweredMoment, type ShownStill, sameAccountAs, type StandInOptions, standInClaude, stillsIn } from "./standInClaude.ts";
import { shownIn, standInStills, stillOf } from "./standInStitcher.ts";

const first = "VID_20260704_140322_00_001.insv";
const second = "VID_20260704_151000_00_002.insv";

const running = new Set<RunningServer>();
afterEach(async () => {
  for (const server of running) await server.close();
  running.clear();
});

/** Starts the app the way `npm start` does. Closing it and starting it with the same data folder is a restart. */
async function startApp(dataFolder: string, claude: Claude, stitcher: Stitcher = standInStills()) {
  const server = await startServer({ homeFolder: "/", pageFolder: "/", dataFolder, stitcher, claude, port: 0 });
  running.add(server);
  async function send<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    const response = await fetch(`${server.url}/api/outings${path}`, {
      method,
      // Otherwise the server waits for the connection when it closes.
      headers: { "Content-Type": "application/json", Connection: "close" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as T };
  }
  async function ok<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await send<T>(method, path, body);
    expect(response.status).toBeLessThan(300);
    return response.body;
  }
  const proposingOf = (id: string) => ok<Proposing>("GET", `/${id}/proposals`);
  const waitFor = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 10 });
  const setUp = async (folder: string) =>
    (await ok<Outing>("POST", "", { folder, language: "en", targetLengthSeconds: 180 })).id;
  const startAnalysis = (id: string) => ok<Analysis>("POST", `/${id}/analysis/start`, {});
  const reachesAnalysis = (id: string, expected: object) =>
    waitFor(async () => {
      expect(await ok<Analysis>("GET", `/${id}/analysis`)).toMatchObject(expected);
    });
  const analyse = async (id: string) => {
    await startAnalysis(id);
    await reachesAnalysis(id, { state: "finished" });
  };
  return {
    setUp,
    startAnalysis,
    /** Sets up an Outing and takes its stills. */
    analysed: async (folder: string) => {
      const id = await setUp(folder);
      await analyse(id);
      return id;
    },
    analyse,
    reachesAnalysis,
    proposingOf,
    startWith: (id: string, body: object) => send<Proposing | { error: string }>("POST", `/${id}/proposals/start`, body),
    /** Agrees to the estimate, as the page does. */
    agree: async (id: string) => {
      const { estimate } = await proposingOf(id);
      return send<Proposing | { error: string }>("POST", `/${id}/proposals/start`, { agreedUsd: estimate?.mostUsd });
    },
    reaches: (id: string, expected: object) =>
      waitFor(async () => {
        const proposing = await proposingOf(id);
        expect(proposing).toMatchObject(expected);
        return proposing;
      }),
    quit: async () => {
      running.delete(server);
      await server.close();
    },
  };
}

const newDataFolder = () => mkdtemp(join(tmpdir(), "video-editor-data-"));

const twoRecordings = () =>
  folderWith({ [first]: insvFile({ durationSeconds: 20 }), [second]: insvFile({ durationSeconds: 10 }) });

/** Something on the footage that Claude would see, from one time to another in a Recording. */
interface Sight {
  recording: string;
  from: number;
  to: number;
  subject: string;
  kind: string;
  x: number;
  y: number;
}

/** Answers like a Claude that sees these sights in the stills it is shown, and nothing in the others. */
function seeing(sights: Sight[]) {
  return (_model: string, shown: ShownStill[]): AnsweredMoment[] =>
    sights.flatMap(({ recording, from, to, subject, kind, x, y }) => {
      const numbers = shown.flatMap((still, index) =>
        still.recording === recording && still.seconds >= from && still.seconds <= to ? [index + 1] : [],
      );
      if (numbers.length === 0) return [];
      return [{ first: Math.min(...numbers), last: Math.max(...numbers), subject, kind, x, y, interest: 8 }];
    });
}

const lake: Sight = { recording: first, from: 2, to: 6, subject: "The lake below the pass", kind: "scenery", x: 0.75, y: 0.5 };

test("shows what it costs before anything is sent, and sends nothing until the user agrees", async () => {
  const claude = standInClaude({ answer: seeing([lake]) });
  const app = await startApp(await newDataFolder(), claude);
  const id = await app.analysed(await twoRecordings());

  const proposing = await app.proposingOf(id);

  expect(proposing).toMatchObject({
    state: "not started",
    claudeProblem: null,
    estimate: { stillsSent: 15, stillsLeft: 15 },
    spentUsd: 0,
    capUsd: 1,
    proposals: [],
  });
  expect(proposing.estimate?.mostUsd).toBeGreaterThan(0);
  expect(proposing.estimate?.mostUsd).toBeLessThanOrEqual(1);
  expect(claude.batches).toEqual([]);
});

test("proposes scenery, animals, arrivals and landmarks once the user agrees, and leaves out uneventful stretches", async () => {
  const hut: Sight = { recording: second, from: 4, to: 4, subject: "Arriving at the hut", kind: "arrival and landmark", x: 0.5, y: 0.25 };
  const ibex: Sight = { recording: first, from: 12, to: 16, subject: "An ibex on the ridge", kind: "animal", x: 0.25, y: 0.5 };
  const claude = standInClaude({ answer: seeing([lake, ibex, hut]) });
  const app = await startApp(await newDataFolder(), claude);
  const id = await app.analysed(await twoRecordings());

  expect((await app.agree(id)).status).toBe(200);

  const { proposals, spentUsd } = await app.reaches(id, { state: "finished", error: null });
  expect(proposals).toMatchObject([
    {
      recording: first,
      startSeconds: 2,
      endSeconds: 8,
      subject: "The lake below the pass",
      kind: "scenery",
      direction: { yaw: 90, pitch: 0 },
    },
    {
      recording: first,
      startSeconds: 12,
      endSeconds: 18,
      subject: "An ibex on the ridge",
      kind: "animal",
      direction: { yaw: -90, pitch: 0 },
    },
    {
      recording: second,
      startSeconds: 4,
      endSeconds: 6,
      subject: "Arriving at the hut",
      kind: "arrival and landmark",
      direction: { yaw: 0, pitch: 45 },
    },
  ]);
  expect(spentUsd).toBeGreaterThan(0);
  const [scan, check] = claude.batches.map(({ requests }) => requests.map(({ params }) => params.model));
  expect(scan).toEqual(["claude-haiku-5-5"]);
  expect(check).toEqual(["claude-sonnet-5-6"]);
});

test("proposes two Subjects at the same time as two Proposals", async () => {
  const laughing: Sight = { ...lake, subject: "Anna laughing", kind: "reaction", x: 0.5, y: 0.5 };
  const app = await startApp(await newDataFolder(), standInClaude({ answer: seeing([lake, laughing]) }));
  const id = await app.analysed(await twoRecordings());

  await app.agree(id);

  const { proposals } = await app.reaches(id, { state: "finished" });
  expect(proposals).toMatchObject([
    { startSeconds: 2, endSeconds: 8, subject: "The lake below the pass", kind: "scenery", direction: { yaw: 90 } },
    { startSeconds: 2, endSeconds: 8, subject: "Anna laughing", kind: "reaction", direction: { yaw: 0 } },
  ]);
});

test("sends only the small stills, and not even the names of the Recordings or their folder", async () => {
  const claude = standInClaude({ answer: seeing([lake]) });
  const app = await startApp(await newDataFolder(), claude);
  const folder = await twoRecordings();
  const id = await app.analysed(folder);

  await app.agree(id);
  await app.reaches(id, { state: "finished" });

  const requests = claude.batches.flatMap(({ requests }) => requests);
  expect(requests).toHaveLength(2);
  for (const { params } of requests) {
    const { messages, system, ...rest } = params;
    expect(Object.keys(rest).sort()).toEqual(["max_tokens", "model", "output_config"]);
    const words = [typeof system === "string" ? system : "", rest.model];
    for (const { role, content } of messages) {
      expect(role).toBe("user");
      if (typeof content === "string") throw new Error("Only blocks are expected");
      for (const block of content) {
        if (block.type === "text") {
          words.push(block.text);
        } else if (block.type === "image" && block.source.type === "base64") {
          expect(block.source.media_type).toBe("image/jpeg");
          const { recording, seconds } = shownIn(Buffer.from(block.source.data, "base64"));
          expect(Buffer.from(block.source.data, "base64")).toEqual(stillOf(recording, seconds));
        } else {
          throw new Error(`A ${block.type} block was sent`);
        }
      }
    }
    for (const word of [first, second, folder, "VID_"]) expect(words.join("\n")).not.toContain(word);
  }
  expect(stillsIn(requests[0]?.params ?? { model: "", max_tokens: 0, messages: [] })).toHaveLength(15);
});

test("analyses an Outing that would cost more than the cap with fewer stills, spread evenly over it", async () => {
  // Something to see every minute, far more than the stronger model can check.
  const sights = Array.from({ length: 180 }, (_, minute): Sight => ({
    ...lake,
    from: minute * 60,
    to: minute * 60 + 10,
    subject: `Sight ${minute}`,
  }));
  const claude = standInClaude({ answer: seeing(sights) });
  const app = await startApp(await newDataFolder(), claude);
  const id = await app.analysed(await folderWith({ [first]: insvFile({ durationSeconds: 3 * 3600 }) }));

  const { estimate } = await app.proposingOf(id);
  expect(estimate?.stillsLeft).toBe(5400);
  expect(estimate?.stillsSent).toBeLessThan(5400);
  expect(estimate?.mostUsd).toBeLessThanOrEqual(1);
  await app.agree(id);

  const { spentUsd, proposals } = await app.reaches(id, { state: "finished" });
  expect(spentUsd).toBeLessThanOrEqual(1);
  const [scan, ...checks] = claude.batches.map(({ requests }) => requests.flatMap(({ params }) => stillsIn(params)));
  const sent = (scan ?? []).map(({ seconds }) => seconds);
  expect(sent).toHaveLength(estimate?.stillsSent ?? 0);
  expect(sent[0]).toBe(0);
  expect(sent.at(-1)).toBe(10798);
  const gaps = new Set(sent.slice(1).map((seconds, index) => seconds - (sent[index] ?? 0)));
  expect([...gaps].sort()).toEqual([2, 4]);
  expect(checks.length).toBeGreaterThan(0);
  expect(proposals.length).toBeGreaterThan(0);
  expect(proposals.length).toBeLessThan(sights.length);
}, 30_000);

test("counts the most a request can cost as spent before it's sent, also when the app dies while sending it", async () => {
  const dataFolder = await newDataFolder();
  const stuck = standInClaude({ answer: seeing([lake]), isStuckSending: true });
  const before = await startApp(dataFolder, stuck);
  const id = await before.analysed(await twoRecordings());
  await before.agree(id);
  const reserved = await vi.waitFor(async () => {
    const { spentUsd } = await before.proposingOf(id);
    expect(spentUsd).toBeGreaterThan(0);
    return spentUsd;
  });
  expect(stuck.batches).toEqual([]);
  await before.quit();

  const claude = standInClaude({ answer: seeing([lake]) });
  const after = await startApp(dataFolder, claude);
  expect((await after.proposingOf(id)).spentUsd).toBe(reserved);

  const { spentUsd, proposals } = await after.reaches(id, { state: "finished" });
  expect(proposals).toMatchObject([{ subject: "The lake below the pass" }]);
  // What may have been sent before stays spent.
  expect(spentUsd).toBeGreaterThan(reserved);
  expect(spentUsd).toBeLessThanOrEqual(1);
});

test("waits for the answers to what it sent before a restart, instead of sending it again", async () => {
  const dataFolder = await newDataFolder();
  const slow = standInClaude({ answer: seeing([lake]), isSlow: true });
  const before = await startApp(dataFolder, slow);
  const id = await before.analysed(await twoRecordings());
  await before.agree(id);
  await vi.waitFor(() => {
    expect(slow.batches).toHaveLength(1);
  });
  await before.quit();

  const claude = sameAccountAs(slow, { answer: seeing([lake]) });
  const after = await startApp(dataFolder, claude);

  await after.reaches(id, { state: "finished", proposals: [{ subject: "The lake below the pass" }] });
  expect(claude.batches.map(({ requests }) => requests.map(({ params }) => params.model))).toEqual([
    ["claude-haiku-5-5"],
    ["claude-sonnet-5-6"],
  ]);
});

test("keeps counting what was spent when the saved Proposals are damaged", async () => {
  const dataFolder = await newDataFolder();
  const before = await startApp(dataFolder, standInClaude({ answer: seeing([lake]) }));
  const id = await before.analysed(await twoRecordings());
  await before.agree(id);
  const { spentUsd } = await before.reaches(id, { state: "finished" });
  await before.quit();
  await writeFile(join(dataFolder, "analyses", id, "proposals.json"), "{ half a propos");

  const after = await startApp(dataFolder, standInClaude({ answer: seeing([lake]) }));

  const { estimate } = await after.reaches(id, { state: "not started", spentUsd });
  expect(estimate?.mostUsd).toBeLessThanOrEqual(1 - spentUsd);
});

test("says so when Claude couldn't answer, and sends those requests again when the user tries again", async () => {
  const options = { answer: seeing([lake]), isOverloaded: true };
  const claude = standInClaude(options);
  const app = await startApp(await newDataFolder(), claude);
  const id = await app.analysed(await twoRecordings());
  await app.agree(id);
  const { spentUsd } = await app.reaches(id, { state: "failed", error: "Claude couldn't answer: Overloaded" });
  expect(spentUsd).toBe(0);

  options.isOverloaded = false;
  expect(await app.startWith(id, {})).toMatchObject({ status: 200 });

  await app.reaches(id, { state: "finished", proposals: [{ subject: "The lake below the pass" }] });
  expect(claude.batches.map(({ requests }) => requests.map(({ params }) => params.model))).toEqual([
    ["claude-haiku-5-5"],
    ["claude-haiku-5-5"],
    ["claude-sonnet-5-6"],
  ]);
});

test("counts the whole cap as spent when what was spent can't be read any more, and sends nothing", async () => {
  const dataFolder = await newDataFolder();
  const claude = standInClaude({ answer: seeing([lake]) });
  const app = await startApp(dataFolder, claude);
  const id = await app.analysed(await twoRecordings());
  await writeFile(join(dataFolder, "analyses", id, "spending.json"), "{ half a spend");

  expect(await app.proposingOf(id)).toMatchObject({ spentUsd: 1, estimate: { stillsSent: 0, mostUsd: 0 } });
  expect(await app.agree(id)).toMatchObject({ status: 409 });
  expect(claude.batches).toEqual([]);
});

test("says what to do when Claude can't be used, and sends nothing", async () => {
  const problem = "The editor has no Claude API key";
  const claude = standInClaude({ problem });
  const app = await startApp(await newDataFolder(), claude);
  const id = await app.analysed(await twoRecordings());

  expect(await app.proposingOf(id)).toMatchObject({ state: "not started", claudeProblem: problem });
  expect(await app.agree(id)).toEqual({ status: 409, body: { error: problem } });
  expect(await app.proposingOf(id)).toMatchObject({ state: "not started" });
});

test("waits for the stills, and starts only when the user agreed to the estimate", async () => {
  const claude = standInClaude({ answer: seeing([lake]) });
  const app = await startApp(await newDataFolder(), claude, standInStills({ most: 3 }));
  const unfinished = await app.setUp(await twoRecordings());
  await app.startAnalysis(unfinished);
  expect(await app.proposingOf(unfinished)).toMatchObject({ state: "not ready", estimate: null });
  expect(await app.startWith(unfinished, { agreedUsd: 1 })).toMatchObject({ status: 409 });

  const other = await startApp(await newDataFolder(), claude);
  const id = await other.analysed(await twoRecordings());
  const { estimate } = await other.proposingOf(id);
  for (const body of [{}, { agreedUsd: "1" }, { agreedUsd: (estimate?.mostUsd ?? 0) / 2 }]) {
    expect(await other.startWith(id, body)).toMatchObject({ status: 409 });
  }
  expect(await other.proposingOf(id)).toMatchObject({ state: "not started" });
  expect(claude.batches).toEqual([]);
});

/** An Outing that takes several requests. */
const longOuting = () => folderWith({ [first]: insvFile({ durationSeconds: 1200 }) });

const secondsSent = (batch: { requests: { params: Parameters<typeof stillsIn>[0] }[] } | undefined) =>
  (batch?.requests ?? []).flatMap(({ params }) => stillsIn(params).map(({ seconds }) => seconds));

test.each(["refusal", "max_tokens", "schema_enforcement_failed"] as const)(
  "says so when an answer stops because of %s, keeps what the others found, and looks only at the rest again",
  async (reason) => {
    const late: Sight = { ...lake, from: 1000, to: 1010, subject: "A late lake" };
    const options: StandInOptions = {
      answer: seeing([lake, late]),
      interrupted: { still: { recording: first, seconds: 1000 }, reason },
    };
    const claude = standInClaude(options);
    const app = await startApp(await newDataFolder(), claude);
    const id = await app.analysed(await longOuting());
    await app.agree(id);

    const failed = await app.reaches(id, { state: "failed", proposals: [{ subject: "The lake below the pass" }] });
    expect(failed.proposals).toHaveLength(1);
    expect(failed.error).toMatch(/Try again to look at the rest/);
    expect(failed.estimate?.stillsLeft).toBeLessThan(600);
    const all = secondsSent(claude.batches[0]);
    expect(all).toHaveLength(600);

    delete options.interrupted;
    await app.agree(id);
    const finished = await app.reaches(id, {
      state: "finished",
      error: null,
      proposals: [{ id: failed.proposals[0]?.id }, { subject: "A late lake" }],
    });
    // The unusable answer was paid for too.
    expect(finished.spentUsd).toBeGreaterThan(failed.spentUsd);
    const again = secondsSent(claude.batches[2]);
    expect(again).toHaveLength(failed.estimate?.stillsLeft ?? 0);
    expect(again).toContain(1000);
    expect(again).not.toContain(0);
  },
);

test("doesn't take an answer that can't be read for one without Moments", async () => {
  const claude = standInClaude({ answer: seeing([lake]), text: '{ "moments": [' });
  const app = await startApp(await newDataFolder(), claude);
  const id = await app.analysed(await twoRecordings());
  await app.agree(id);

  const { spentUsd } = await app.reaches(id, { state: "failed", estimate: { stillsSent: 15, stillsLeft: 15 } });
  expect(spentUsd).toBeGreaterThan(0);
});

test("spends nothing on a batch that Claude refused, and tries again with all of it", async () => {
  const options: StandInOptions = { answer: seeing([lake]), failure: new NotSentError("Claude is too busy right now") };
  const app = await startApp(await newDataFolder(), standInClaude(options));
  const id = await app.analysed(await twoRecordings());
  await app.agree(id);
  await app.reaches(id, { state: "failed", error: "Claude is too busy right now", spentUsd: 0, estimate: { stillsSent: 15 } });

  delete options.failure;
  await app.startWith(id, {});
  await app.reaches(id, { state: "finished", proposals: [{ subject: "The lake below the pass" }] });
});

test("spreads what is left over the whole Outing when a batch may have been lost, and never goes over the cap", async () => {
  const options: StandInOptions = { answer: seeing([]), failure: new ClaudeError("Claude can't be reached") };
  const claude = standInClaude(options);
  const app = await startApp(await newDataFolder(), claude);
  const id = await app.analysed(await folderWith({ [first]: insvFile({ durationSeconds: 7200 }) }));
  await app.agree(id);
  const { spentUsd, estimate } = await app.reaches(id, { state: "failed", error: "Claude can't be reached" });
  expect(spentUsd).toBeGreaterThan(0);
  expect(estimate?.stillsLeft).toBe(3600);
  expect(estimate?.stillsSent).toBeLessThan(3600);

  delete options.failure;
  await app.agree(id);
  const finished = await app.reaches(id, { state: "finished", estimate: null });
  const sent = secondsSent(claude.batches[0]);
  expect(sent[0]).toBe(0);
  expect(sent.at(-1)).toBe(7198);
  expect(sent).toHaveLength(estimate?.stillsSent ?? 0);
  expect(finished.spentUsd).toBeLessThanOrEqual(1);
}, 30_000);

test("stops and says so when what is left is too little to look at the whole Outing", async () => {
  const options: StandInOptions = { answer: seeing([]), failure: new ClaudeError("Claude can't be reached") };
  const claude = standInClaude(options);
  const app = await startApp(await newDataFolder(), claude);
  const id = await app.analysed(await folderWith({ [first]: insvFile({ durationSeconds: 77 * 60 }) }));
  await app.agree(id);
  for (let tries = 0; tries < 20; tries += 1) {
    const { estimate } = await app.reaches(id, { state: "failed" });
    if (estimate?.mostUsd === 0) break;
    await app.agree(id);
  }

  expect(await app.proposingOf(id)).toMatchObject({ state: "failed", estimate: { stillsSent: 0, mostUsd: 0 } });
  delete options.failure;
  expect(await app.agree(id)).toMatchObject({ status: 409 });
  // Also without a new agreement, it doesn't end as if everything was looked at.
  await app.startWith(id, {});
  await app.reaches(id, { state: "failed", error: expect.stringContaining("isn't enough") as string });
  expect(claude.batches).toEqual([]);
  expect((await app.proposingOf(id)).spentUsd).toBeLessThanOrEqual(1);
}, 30_000);

test("waits for an analysis that goes on after a restart, and never sends a request without its stills", async () => {
  const dataFolder = await newDataFolder();
  const folder = await twoRecordings();
  const stuck = standInClaude({ answer: seeing([lake]), isStuckSending: true });
  const before = await startApp(dataFolder, stuck);
  const id = await before.analysed(folder);
  await before.agree(id);
  await before.quit();
  // Another file with the same name, whose stills are taken again.
  await writeFile(join(folder, first), insvFile({ durationSeconds: 30 }));
  const slowStills = await startApp(dataFolder, stuck, standInStills({ most: 3 }));
  await slowStills.startAnalysis(id);
  await slowStills.quit();

  const claude = standInClaude({ answer: seeing([lake]) });
  const after = await startApp(dataFolder, claude);
  await after.reaches(id, { state: "finished", proposals: [{ subject: "The lake below the pass" }] });
  expect(secondsSent(claude.batches[0])).toHaveLength(20);
  for (const { requests } of claude.batches) for (const { params } of requests) expect(stillsIn(params)).not.toEqual([]);
});

test("says why it can't go on when the analysis that it needs has failed", async () => {
  const dataFolder = await newDataFolder();
  const folder = await twoRecordings();
  const before = await startApp(dataFolder, standInClaude({ answer: seeing([lake]), isStuckSending: true }));
  const id = await before.analysed(folder);
  await before.agree(id);
  await rm(folder, { recursive: true });
  await before.startAnalysis(id);
  await before.reachesAnalysis(id, { state: "failed" });
  await before.quit();

  const claude = standInClaude({ answer: seeing([lake]) });
  const after = await startApp(dataFolder, claude);
  await after.reaches(id, { state: "failed", error: expect.stringContaining("Analyse the Outing again") as string });
  expect(claude.batches).toEqual([]);
});

test("offers to look at the stills that were added after it finished, and keeps the Proposals it had", async () => {
  const hut: Sight = { recording: second, from: 4, to: 4, subject: "Arriving at the hut", kind: "arrival and landmark", x: 0.5, y: 0.5 };
  const claude = standInClaude({ answer: seeing([lake, hut]) });
  const app = await startApp(await newDataFolder(), claude);
  const folder = await folderWith({ [first]: insvFile({ durationSeconds: 20 }) });
  const id = await app.analysed(folder);
  await app.agree(id);
  const before = await app.reaches(id, { state: "finished", estimate: null });
  expect(before.proposals).toHaveLength(1);

  await writeFile(join(folder, second), insvFile({ durationSeconds: 10 }));
  await app.analyse(id);
  expect(await app.proposingOf(id)).toMatchObject({ state: "finished", estimate: { stillsSent: 5, stillsLeft: 5 } });
  expect(await app.startWith(id, {})).toMatchObject({ status: 409 });
  expect(claude.batches).toHaveLength(2);

  await app.agree(id);
  const after = await app.reaches(id, {
    state: "finished",
    estimate: null,
    proposals: [{ id: before.proposals[0]?.id }, { subject: "Arriving at the hut" }],
  });
  expect(after.spentUsd).toBeGreaterThan(before.spentUsd);
  expect(secondsSent(claude.batches[2])).toEqual([0, 2, 4, 6, 8]);
});

test("looks again at a Recording that was replaced by another file, and drops its old Proposals", async () => {
  const claude = standInClaude({ answer: seeing([lake]) });
  const app = await startApp(await newDataFolder(), claude);
  const folder = await twoRecordings();
  const id = await app.analysed(folder);
  await app.agree(id);
  await app.reaches(id, { state: "finished", proposals: [{ subject: "The lake below the pass" }] });

  await writeFile(join(folder, first), insvFile({ durationSeconds: 30 }));
  await app.analyse(id);

  const { proposals } = await app.reaches(id, { state: "finished", estimate: { stillsLeft: 15 } });
  expect(proposals).toEqual([]);
});

test("checks Moments from the whole Outing when more are equally promising than can be checked", async () => {
  const sights = Array.from({ length: 77 }, (_, minute): Sight => ({
    ...lake,
    from: minute * 60,
    to: minute * 60 + 10,
    subject: `Sight ${minute}`,
  }));
  const app = await startApp(await newDataFolder(), standInClaude({ answer: seeing(sights) }));
  const id = await app.analysed(await folderWith({ [first]: insvFile({ durationSeconds: 77 * 60 }) }));
  await app.agree(id);

  const { proposals } = await app.reaches(id, { state: "finished" });
  expect(proposals.length).toBeLessThan(77);
  expect(proposals[0]?.startSeconds).toBe(0);
  expect(proposals.at(-1)?.startSeconds).toBe(76 * 60);
  const gaps = proposals.slice(1).map(({ startSeconds }, index) => startSeconds - (proposals[index]?.startSeconds ?? 0));
  expect(Math.max(...gaps)).toBeLessThanOrEqual(4 * 60);
}, 30_000);

test("keeps the start and the end of a long Moment", async () => {
  const ridge: Sight = { ...lake, from: 60, to: 160, subject: "Along the ridge" };
  const app = await startApp(await newDataFolder(), standInClaude({ answer: seeing([ridge]) }));
  const id = await app.analysed(await folderWith({ [first]: insvFile({ durationSeconds: 300 }) }));
  await app.agree(id);

  await app.reaches(id, { state: "finished", proposals: [{ startSeconds: 60, endSeconds: 162 }] });
});

test("makes a Moment that goes on in the next Recording one Proposal for each, and ends none after its Recording", async () => {
  const claude = standInClaude({
    answer: (_model, shown) => [
      { first: shown.length - 3, last: shown.length, subject: "The descent", kind: "action", x: 0.5, y: 0.5, interest: 9 },
    ],
  });
  const app = await startApp(await newDataFolder(), claude);
  const folder = await folderWith({ [first]: insvFile({ durationSeconds: 9 }), [second]: insvFile({ durationSeconds: 3 }) });
  const id = await app.analysed(folder);
  await app.agree(id);

  await app.reaches(id, {
    state: "finished",
    proposals: [
      { recording: first, endSeconds: 9 },
      { recording: second, startSeconds: 0, endSeconds: 3 },
    ],
  });
});

test("looks at the stills again when Claude doesn't have the answers any more, and keeps counting the lost ones", async () => {
  const options: StandInOptions = { answer: seeing([lake]), isForgetful: true };
  const app = await startApp(await newDataFolder(), standInClaude(options));
  const id = await app.analysed(await twoRecordings());
  await app.agree(id);
  const { spentUsd } = await app.reaches(id, { state: "failed", estimate: { stillsLeft: 15 } });
  expect(spentUsd).toBeGreaterThan(0);

  options.isForgetful = false;
  await app.agree(id);
  const finished = await app.reaches(id, { state: "finished", proposals: [{ subject: "The lake below the pass" }] });
  expect(finished.spentUsd).toBeGreaterThan(spentUsd);
});

test("offers stills that couldn't be read at first, also between others that Claude looked at", async () => {
  const stills = { unreadable: [6, 8, 10] };
  const claude = standInClaude({ answer: seeing([{ ...lake, from: 8, to: 8 }]) });
  const app = await startApp(await newDataFolder(), claude, standInStills(stills));
  const id = await app.analysed(await folderWith({ [first]: insvFile({ durationSeconds: 20 }) }));
  await app.agree(id);
  await app.reaches(id, { state: "finished", proposals: [], estimate: null });

  stills.unreadable = [];
  await app.analyse(id);
  await app.reaches(id, { state: "finished", estimate: { stillsSent: 3, stillsLeft: 3 } });
  await app.agree(id);
  await app.reaches(id, { state: "finished", proposals: [{ startSeconds: 8, endSeconds: 10 }] });
});

test("keeps what it found when the Outing is analysed again before it is checked", async () => {
  const folder = await twoRecordings();
  let isAnalysing = false;
  const claude = standInClaude({
    answer: (model, shown) => {
      if (model === "claude-haiku-5-5" && !isAnalysing) {
        isAnalysing = true;
        void writeFile(join(folder, second), insvFile({ durationSeconds: 30 })).then(() => app.startAnalysis(id));
      }
      return seeing([lake])(model, shown);
    },
  });
  const app = await startApp(await newDataFolder(), claude);
  const id = await app.analysed(folder);
  await app.agree(id);

  await app.reaches(id, { state: "finished", proposals: [{ subject: "The lake below the pass" }] });
});

test.each(["claude-haiku-5-5", "claude-sonnet-5-6"])(
  "can always fetch answers of %s that it paid for, also when nothing more can be sent",
  async (lockedModel) => {
    const sights = Array.from({ length: 180 }, (_, minute): Sight => ({
      ...lake,
      from: minute * 60,
      to: minute * 60 + 10,
      subject: `Sight ${minute}`,
    }));
    const options: StandInOptions = { answer: seeing(sights), lockedModel };
    const claude = standInClaude(options);
    const app = await startApp(await newDataFolder(), claude);
    const id = await app.analysed(await folderWith({ [first]: insvFile({ durationSeconds: 180 * 60 }) }));
    await app.agree(id);
    await app.reaches(id, { state: "failed", error: "Check the key", estimate: null });
    const sentBefore = claude.batches.length;

    delete options.lockedModel;
    expect(await app.startWith(id, { agreedUsd: null })).toMatchObject({ status: 200 });

    const { proposals, spentUsd } = await app.reaches(id, { state: "finished" });
    expect(proposals.length).toBeGreaterThan(0);
    expect(spentUsd).toBeLessThanOrEqual(1);
    expect(claude.batches).toHaveLength(2);
    expect(sentBefore).toBe(lockedModel === "claude-haiku-5-5" ? 1 : 2);
  },
  30_000,
);
