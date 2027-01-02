import { mkdir, readdir, readFile, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { FolderContents, FolderListing } from "../src/api.ts";
import { createApp } from "../src/server/app.ts";
import { startServer } from "../src/server/startServer.ts";
import { folderWith, insvFile } from "./generatedFiles.ts";
import { noStitcher, standInStitcher } from "./standInStitcher.ts";
import { standInClaude } from "./standInClaude.ts";

async function request(homeFolder: string, path: string, query: Record<string, string> = {}) {
  const app = createApp({ homeFolder, pageFolder: homeFolder, dataFolder: await folderWith({}), stitcher: noStitcher, claude: standInClaude() });
  const response = await app.request(`http://localhost${path}?${new URLSearchParams(query).toString()}`);
  return { status: response.status, body: (await response.json()) as unknown };
}

async function recordingsIn(folder: string): Promise<FolderContents> {
  const { status, body } = await request("/", "/api/recordings", { folder });
  expect(status).toBe(200);
  return body as FolderContents;
}

test("lists X4 Recordings with name, date and length, oldest first", async () => {
  const folder = await folderWith({
    "VID_20260704_151000_00_002.insv": insvFile({ durationSeconds: 3723.5 }),
    "VID_20260704_140322_00_001.insv": insvFile({ durationSeconds: 42 }),
  });

  expect(await recordingsIn(folder)).toEqual({
    recordings: [
      { name: "VID_20260704_140322_00_001.insv", recordedAt: "2026-07-04T14:03:22", durationSeconds: 42 },
      { name: "VID_20260704_151000_00_002.insv", recordedAt: "2026-07-04T15:10:00", durationSeconds: 3723.5 },
    ],
    unusableFiles: [],
  });
});

test.each([
  ["a directory of records", { withDirectory: true }],
  ["64-bit sizes", { large: true }],
])("reads Recordings that use %s", async (_, options) => {
  const folder = await folderWith({
    "VID_20260704_140322_00_001.insv": insvFile({ ...options, durationSeconds: 90 }),
  });

  const { recordings } = await recordingsIn(folder);

  expect(recordings).toMatchObject([{ durationSeconds: 90 }]);
});

test("takes the date from inside a renamed Recording, and leaves it out when there is none", async () => {
  const folder = await folderWith({
    "beach.insv": insvFile({ createdAt: new Date(2026, 6, 4, 14, 3, 22) }),
    "VID_20269999_999999_00_001.insv": insvFile(),
  });

  const { recordings } = await recordingsIn(folder);

  expect(recordings.map(({ name, recordedAt }) => [name, recordedAt])).toEqual([
    ["VID_20269999_999999_00_001.insv", null],
    ["beach.insv", "2026-07-04T14:03:22"],
  ]);
});

test("lists files that can't be used with the reason", async () => {
  const complete = insvFile();
  const folder = await folderWith({
    "cut-off.insv": complete.subarray(0, 60),
    "empty.insv": "",
    "garbage.insv": "this is not a video",
    "other-camera.insv": insvFile({ camera: "Insta360 X3" }),
    "photo.jpg": "a photo",
    "unknown-camera.insv": insvFile({ camera: null }),
  });
  await symlink(join(folder, "gone"), join(folder, "broken-link.insv"));

  expect(await recordingsIn(folder)).toEqual({
    recordings: [],
    unusableFiles: [
      { name: "broken-link.insv", reason: "The file is missing, or is a link to a missing file" },
      { name: "cut-off.insv", reason: "The file is damaged or incomplete" },
      { name: "empty.insv", reason: "The file is empty" },
      { name: "garbage.insv", reason: "The file is damaged or incomplete" },
      { name: "other-camera.insv", reason: "Made with Insta360 X3; only the Insta360 X4 is supported" },
      { name: "photo.jpg", reason: "Not an .insv file" },
      { name: "unknown-camera.insv", reason: "The file doesn't say which camera made it" },
    ],
  });
});

test("doesn't mention hidden files, subfolders or the camera's .lrv previews", async () => {
  const folder = await folderWith({
    ".DS_Store": "",
    "._VID_20260704_140322_00_001.insv": "",
    "LRV_20260704_140322_01_001.lrv": insvFile(),
  });
  await mkdir(join(folder, "more"));

  expect(await recordingsIn(folder)).toEqual({ recordings: [], unusableFiles: [] });
});

test("leaves the folder exactly as it was", async () => {
  const content = insvFile();
  const name = "VID_20260704_140322_00_001.insv";
  const folder = await folderWith({ [name]: content, "broken.insv": "x" });
  const before = await stat(join(folder, name));

  await recordingsIn(folder);

  expect((await readdir(folder)).sort()).toEqual([name, "broken.insv"].sort());
  expect(await readFile(join(folder, name))).toEqual(content);
  expect((await stat(join(folder, name))).mtimeMs).toBe(before.mtimeMs);
});

test("browses folders from the home folder", async () => {
  const home = await folderWith({ "notes.txt": "" });
  await mkdir(join(home, "Movies", "Alps"), { recursive: true });
  await mkdir(join(home, ".hidden"));

  const start = (await request(home, "/api/folders")).body as FolderListing;
  const movies = (await request(home, "/api/folders", { path: "~/Movies" })).body;

  expect(start.path).toBe(home);
  expect(start.subfolders).toEqual([{ name: "Movies", path: join(home, "Movies") }]);
  expect(movies).toEqual({
    path: join(home, "Movies"),
    parent: home,
    subfolders: [{ name: "Alps", path: join(home, "Movies", "Alps") }],
  });
  expect((await request(home, "/api/folders", { path: "/" })).body).toMatchObject({ parent: null });
});

test("explains why a folder can't be opened", async () => {
  const home = await folderWith({ "notes.txt": "" });

  expect(await request(home, "/api/recordings", { folder: "~/missing" })).toEqual({
    status: 404,
    body: { error: "This folder doesn't exist" },
  });
  expect(await request(home, "/api/folders", { path: "~/notes.txt" })).toEqual({
    status: 400,
    body: { error: "This is not a folder" },
  });
});

test("answers with the stitched video of a Recording, from the time that was asked for", async () => {
  const folder = await folderWith({ "a.insv": insvFile() });
  const stitcher = standInStitcher({ type: "video/mp4", video: Buffer.from("a video") });
  const app = createApp({ homeFolder: folder, pageFolder: folder, dataFolder: await folderWith({}), stitcher, claude: standInClaude() });

  const response = await app.request("http://localhost/api/video?folder=~&recording=a.insv&start=12.5");

  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("video/mp4");
  expect(await response.text()).toBe("a video");
  expect(stitcher.requests).toEqual([{ recordingPath: join(folder, "a.insv"), startSeconds: 12.5 }]);
});

test.each([
  ["a Recording that is gone", { recording: "gone.insv" }, 404, "This Recording isn't there any more"],
  ["a path instead of a name", { recording: "../a.insv" }, 400, "No Recording was chosen"],
  ["a time that isn't one", { recording: "a.insv", start: "soon" }, 400, "No Recording was chosen"],
])("doesn't stitch %s", async (_, query, status, error) => {
  const folder = await folderWith({ "a.insv": insvFile() });

  expect(await request("/", "/api/video", { folder, ...query })).toEqual({ status, body: { error } });
});

test("can only be reached from the computer it runs on", async () => {
  const home = await folderWith({});
  const server = await startServer({ homeFolder: home, pageFolder: home, dataFolder: await folderWith({}), stitcher: noStitcher, claude: standInClaude(), port: 0 });
  try {
    expect(server.address.address).toBe("127.0.0.1");
    expect((await fetch(`${server.url}/api/folders`)).status).toBe(200);
  } finally {
    await server.close();
  }

  const app = createApp({ homeFolder: home, pageFolder: home, dataFolder: await folderWith({}), stitcher: noStitcher, claude: standInClaude() });
  const disguised = await app.request("http://attacker.example/api/folders");
  expect(disguised.status).toBe(403);
});
