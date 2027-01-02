import { chmod, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { Analysis, Outing, Still } from "../src/api.ts";
import { type RunningServer, startServer } from "../src/server/startServer.ts";
import { type Stitcher, StitchingError } from "../src/stitching/stitcher.ts";
import { folderWith, insvFile } from "./generatedFiles.ts";
import { standInStills, stillOf } from "./standInStitcher.ts";
import { standInClaude } from "./standInClaude.ts";

const first = "VID_20260704_140322_00_001.insv";
const second = "VID_20260704_235958_00_002.insv";

const running = new Set<RunningServer>();
afterEach(async () => {
  for (const server of running) await server.close();
  running.clear();
});

/** Starts the app the way `npm start` does. Closing it and starting it with the same data folder is a restart. */
async function startApp(dataFolder: string, stitcher: Stitcher) {
  const server = await startServer({ homeFolder: "/", pageFolder: "/", dataFolder, stitcher, claude: standInClaude(), port: 0 });
  running.add(server);
  async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${server.url}/api/outings${path}`, {
      method,
      // Otherwise the server waits for the connection when it closes.
      headers: { "Content-Type": "application/json", Connection: "close" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.status).toBeLessThan(300);
    return (await response.json()) as T;
  }
  const analysisOf = (id: string) => send<Analysis>("GET", `/${id}/analysis`);
  return {
    url: server.url,
    setUp: async (folder: string) =>
      (await send<Outing>("POST", "", { folder, language: "en", targetLengthSeconds: 180 })).id,
    pointAt: (id: string, folder: string) => send<Outing>("PATCH", `/${id}`, { folder }),
    start: (id: string) => send<Analysis>("POST", `/${id}/analysis/start`, {}),
    stop: (id: string) => send<Analysis>("POST", `/${id}/analysis/stop`, {}),
    analysisOf,
    stillsOf: (id: string) => send<Still[]>("GET", `/${id}/stills`),
    /** Waits until the analysis looks like this. */
    reaches: (id: string, expected: object) =>
      vi.waitFor(
        async () => {
          const analysis = await analysisOf(id);
          expect(analysis).toMatchObject(expected);
          return analysis;
        },
        { timeout: 5000, interval: 10 },
      ),
    quit: async () => {
      running.delete(server);
      await server.close();
    },
  };
}

const newDataFolder = () => mkdtemp(join(tmpdir(), "video-editor-data-"));

const twoRecordings = () =>
  folderWith({ [first]: insvFile({ durationSeconds: 5 }), [second]: insvFile({ durationSeconds: 7 }) });

test("analyses a whole Outing after one action, and keeps stills with their times", async () => {
  const folder = await twoRecordings();
  const app = await startApp(await newDataFolder(), standInStills());
  const id = await app.setUp(folder);
  expect(await app.analysisOf(id)).toMatchObject({ state: "not started", recordings: [] });

  await app.start(id);

  expect(await app.reaches(id, { state: "finished" })).toMatchObject({
    error: null,
    recordings: [
      { name: first, stillsTaken: 3, stillsPlanned: 3, error: null },
      { name: second, stillsTaken: 4, stillsPlanned: 4, error: null },
    ],
  });
  expect(await app.stillsOf(id)).toEqual([
    { recording: first, seconds: 0, takenAt: "2026-07-04T14:03:22" },
    { recording: first, seconds: 2, takenAt: "2026-07-04T14:03:24" },
    { recording: first, seconds: 4, takenAt: "2026-07-04T14:03:26" },
    { recording: second, seconds: 0, takenAt: "2026-07-04T23:59:58" },
    { recording: second, seconds: 2, takenAt: "2026-07-05T00:00:00" },
    { recording: second, seconds: 4, takenAt: "2026-07-05T00:00:02" },
    { recording: second, seconds: 6, takenAt: "2026-07-05T00:00:04" },
  ]);
  const picture = await fetch(`${app.url}/api/outings/${id}/still?recording=${second}&seconds=4`);
  expect(picture.headers.get("Content-Type")).toBe("image/jpeg");
  expect(Buffer.from(await picture.arrayBuffer())).toEqual(stillOf(second, 4));
  expect(await readdir(folder)).toEqual([first, second]);
});

test("only gives pictures of stills", async () => {
  const app = await startApp(await newDataFolder(), standInStills());
  const id = await app.setUp(await twoRecordings());
  await app.start(id);
  await app.reaches(id, { state: "finished" });

  for (const query of [`recording=${first}&seconds=3`, "recording=..%2F..&seconds=0", "recording=&seconds=0", ""]) {
    expect((await fetch(`${app.url}/api/outings/${id}/still?${query}`)).status).toBe(404);
  }
});

test("shows how far it has got, and goes on by itself after a restart without repeating anything", async () => {
  const dataFolder = await newDataFolder();
  const before = await startApp(dataFolder, standInStills({ most: 4 }));
  const id = await before.setUp(await twoRecordings());
  await before.start(id);
  await before.reaches(id, {
    state: "running",
    recordings: [
      { name: first, stillsTaken: 3, stillsPlanned: 3 },
      { name: second, stillsTaken: 1, stillsPlanned: 4 },
    ],
  });
  await before.quit();

  const stitcher = standInStills();
  const after = await startApp(dataFolder, stitcher);

  await after.reaches(id, { state: "finished" });
  expect(stitcher.requests).toEqual([{ recording: second, times: [2, 4, 6] }]);
  expect(await after.stillsOf(id)).toHaveLength(7);
});

test("can be stopped, stays stopped after a restart, and continues when asked", async () => {
  const dataFolder = await newDataFolder();
  const before = await startApp(dataFolder, standInStills({ most: 2 }));
  const id = await before.setUp(await twoRecordings());
  await before.start(id);
  await before.reaches(id, { recordings: [{ stillsTaken: 2 }, { stillsTaken: 0 }] });
  expect(await before.stop(id)).toMatchObject({ state: "stopped" });
  await before.quit();

  const stitcher = standInStills();
  const after = await startApp(dataFolder, stitcher);
  expect(await after.analysisOf(id)).toMatchObject({ state: "stopped", recordings: [{ stillsTaken: 2 }, {}] });
  expect(stitcher.requests).toEqual([]);

  await after.start(id);

  await after.reaches(id, { state: "finished" });
  expect(stitcher.requests).toEqual([
    { recording: first, times: [4] },
    { recording: second, times: [0, 2, 4, 6] },
  ]);
});

test("reports a Recording that fails, analyses the others, and can try again", async () => {
  const dataFolder = await newDataFolder();
  const failures = { [first]: new StitchingError("The picture is damaged") };
  const before = await startApp(dataFolder, standInStills({ failures }));
  const id = await before.setUp(await twoRecordings());

  await before.start(id);

  await before.reaches(id, {
    state: "finished",
    recordings: [
      { name: first, stillsTaken: 1, error: "The picture is damaged" },
      { name: second, stillsTaken: 4, error: null },
    ],
  });
  await before.quit();

  const stitcher = standInStills();
  const after = await startApp(dataFolder, stitcher);
  await after.start(id);

  await after.reaches(id, { state: "finished", recordings: [{ stillsTaken: 3, error: null }, { stillsTaken: 4 }] });
  expect(stitcher.requests).toEqual([{ recording: first, times: [2, 4] }]);
});

test("analyses one Outing at a time, also after a restart", async () => {
  const dataFolder = await newDataFolder();
  const before = await startApp(dataFolder, standInStills({ most: 1 }));
  const one = await before.setUp(await twoRecordings());
  const other = await before.setUp(await twoRecordings());
  const unwanted = await before.setUp(await twoRecordings());
  await before.start(one);
  await before.reaches(one, { state: "running", recordings: [{ stillsTaken: 1 }, {}] });
  for (const id of [other, unwanted]) expect(await before.start(id)).toMatchObject({ state: "waiting" });
  expect(await before.stop(unwanted)).toMatchObject({ state: "stopped" });
  await before.quit();

  const after = await startApp(dataFolder, standInStills());

  await after.reaches(one, { state: "finished" });
  await after.reaches(other, { state: "finished" });
  expect(await after.analysisOf(unwanted)).toMatchObject({ state: "stopped" });
});

test("says so when the folder isn't there, and goes on with the stills it has once it's found", async () => {
  const dataFolder = await newDataFolder();
  const folder = await twoRecordings();
  const before = await startApp(dataFolder, standInStills({ most: 3 }));
  const id = await before.setUp(folder);
  await before.start(id);
  await before.reaches(id, { recordings: [{ stillsTaken: 3 }, {}] });
  await before.quit();
  await rename(folder, `${folder}-moved`);

  const stitcher = standInStills();
  const after = await startApp(dataFolder, stitcher);
  await after.reaches(id, {
    state: "failed",
    error: "The folder of this Outing isn't there. Is its disk connected?",
    recordings: [{ stillsTaken: 3 }, { stillsTaken: 0 }],
  });
  await after.pointAt(id, `${folder}-moved`);
  await after.start(id);

  await after.reaches(id, { state: "finished", error: null });
  expect(stitcher.requests).toEqual([{ recording: second, times: [0, 2, 4, 6] }]);
});

test("a disk that is disconnected halfway isn't blamed on its Recordings", async () => {
  const folder = await twoRecordings();
  const failures = { [first]: new StitchingError("The Recording can't be read") };
  const stitcher = standInStills({ failures });
  const takeStills = stitcher.takeStills.bind(stitcher);
  stitcher.takeStills = async function* (...request) {
    await rename(folder, `${folder}-gone`);
    yield* takeStills(...request);
  };
  const app = await startApp(await newDataFolder(), stitcher);
  const id = await app.setUp(folder);

  await app.start(id);

  await app.reaches(id, { state: "failed", recordings: [{ error: null }, { error: null }] });
  expect(stitcher.requests).toHaveLength(1);
});

test("analyses only what is new when asked again, and starts over with a replaced Recording", async () => {
  const folder = await twoRecordings();
  const stitcher = standInStills();
  const app = await startApp(await newDataFolder(), stitcher);
  const id = await app.setUp(folder);
  await app.start(id);
  await app.reaches(id, { state: "finished" });
  stitcher.requests.length = 0;
  await writeFile(join(folder, second), insvFile({ durationSeconds: 7, withDirectory: true }));
  await writeFile(join(folder, "VID_20260705_100000_00_003.insv"), insvFile({ durationSeconds: 1 }));

  await app.start(id);

  await app.reaches(id, { state: "finished", recordings: [{}, {}, { stillsTaken: 1 }] });
  expect(stitcher.requests).toEqual([
    { recording: second, times: [0, 2, 4, 6] },
    { recording: "VID_20260705_100000_00_003.insv", times: [0] },
  ]);
});

test("says that a Recording can't be read any more, and keeps its stills", async () => {
  const folder = await twoRecordings();
  const app = await startApp(await newDataFolder(), standInStills());
  const id = await app.setUp(folder);
  await app.start(id);
  await app.reaches(id, { state: "finished" });
  await writeFile(join(folder, first), "");

  await app.start(id);

  await app.reaches(id, {
    state: "finished",
    recordings: [
      { name: second, error: null },
      { name: first, stillsTaken: 3, error: "The file is empty" },
    ],
  });
});

test("says that it failed, even when that can't be saved", async () => {
  const dataFolder = await newDataFolder();
  const stitcher = standInStills();
  const takeStills = stitcher.takeStills.bind(stitcher);
  let isFull = true;
  const app = await startApp(dataFolder, stitcher);
  const id = await app.setUp(await twoRecordings());
  const saved = join(dataFolder, "analyses", id);
  stitcher.takeStills = async function* (...request) {
    if (isFull) await chmod(saved, 0o555);
    yield* takeStills(...request);
  };

  await app.start(id);

  await app.reaches(id, { state: "failed", error: "Something went wrong in the editor" });
  isFull = false;
  await chmod(saved, 0o755);
  await app.start(id);
  await app.reaches(id, { state: "finished", error: null });
});

test("doesn't take the stills of a Recording that is gone for those of another with its name", async () => {
  const folder = await twoRecordings();
  const stitcher = standInStills();
  const app = await startApp(await newDataFolder(), stitcher);
  const id = await app.setUp(folder);
  await app.start(id);
  await app.reaches(id, { state: "finished" });
  await rm(join(folder, first));
  await app.start(id);
  expect((await app.reaches(id, { state: "finished" })).recordings).toHaveLength(1);
  stitcher.requests.length = 0;
  await writeFile(join(folder, first), insvFile({ durationSeconds: 9 }));

  await app.start(id);

  await app.reaches(id, { state: "finished", recordings: [{ stillsTaken: 5 }, {}] });
  expect(stitcher.requests).toEqual([{ recording: first, times: [0, 2, 4, 6, 8] }]);
});

test("goes past a time that can't be read, and says that stills are missing", async () => {
  const app = await startApp(await newDataFolder(), standInStills({ unreadable: [2] }));
  const id = await app.setUp(await twoRecordings());

  await app.start(id);

  const error = "1 of its stills couldn't be taken";
  await app.reaches(id, { state: "finished", recordings: [{ stillsTaken: 2, error }, { stillsTaken: 3, error }] });
  expect((await app.stillsOf(id)).map(({ seconds }) => seconds)).toEqual([0, 4, 0, 4, 6]);
});

test.each(["", "null", "{ half an anal"])("starts over from the saved stills when its file holds %j", async (damaged) => {
  const dataFolder = await newDataFolder();
  const before = await startApp(dataFolder, standInStills({ most: 4 }));
  const id = await before.setUp(await twoRecordings());
  await before.start(id);
  await before.reaches(id, { recordings: [{ stillsTaken: 3 }, { stillsTaken: 1 }] });
  await before.quit();
  await writeFile(join(dataFolder, "analyses", id, "analysis.json"), damaged);

  const stitcher = standInStills();
  const after = await startApp(dataFolder, stitcher);
  expect(await after.analysisOf(id)).toMatchObject({ state: "not started" });
  await after.start(id);

  await after.reaches(id, { state: "finished" });
  expect(stitcher.requests).toEqual([{ recording: second, times: [2, 4, 6] }]);
});
