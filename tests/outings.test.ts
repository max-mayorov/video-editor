import { mkdir, mkdtemp, readdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { type Outing, SPOKEN_LANGUAGES } from "../src/api.ts";
import { createApp } from "../src/server/app.ts";
import { folderWith, insvFile } from "./generatedFiles.ts";
import { noStitcher } from "./standInStitcher.ts";
import { standInClaude } from "./standInClaude.ts";

/** Starts the app the way `npm start` would. Starting it again with the same data folder is a restart. */
function startApp(dataFolder: string) {
  const app = createApp({ homeFolder: "/", pageFolder: "/", dataFolder, stitcher: noStitcher, claude: standInClaude() });
  return async (method: string, path: string, body?: unknown) => {
    const response = await app.request(`http://localhost${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  };
}

const newDataFolder = () => mkdtemp(join(tmpdir(), "video-editor-data-"));

test("an Outing is still there after a restart, and can be reopened from the list", async () => {
  const dataFolder = await newDataFolder();
  const recordings = await folderWith({ "VID_20260704_140322_00_001.insv": insvFile() });
  const created = await startApp(dataFolder)("POST", "/api/outings", {
    folder: recordings,
    language: "de",
    targetLengthSeconds: 180,
  });
  expect(created.status).toBe(201);
  const outing = created.body as Outing;
  expect(outing).toMatchObject({ folder: recordings, language: "de", targetLengthSeconds: 180 });

  const restarted = startApp(dataFolder);

  expect((await restarted("GET", "/api/outings")).body).toEqual([outing]);
  expect(await restarted("GET", `/api/outings/${outing.id}`)).toEqual({ status: 200, body: outing });
});

async function setUpOuting(dataFolder: string, recordings: string) {
  const { body } = await startApp(dataFolder)("POST", "/api/outings", {
    folder: recordings,
    language: "en",
    targetLengthSeconds: 180,
  });
  return body as Outing;
}

test("the Target Length can be changed later, and stays changed", async () => {
  const dataFolder = await newDataFolder();
  const outing = await setUpOuting(dataFolder, await folderWith({}));

  const changed = await startApp(dataFolder)("PATCH", `/api/outings/${outing.id}`, { targetLengthSeconds: 300 });

  expect(changed).toEqual({ status: 200, body: { ...outing, targetLengthSeconds: 300 } });
  expect((await startApp(dataFolder)("GET", `/api/outings/${outing.id}`)).body).toEqual({
    ...outing,
    targetLengthSeconds: 300,
  });
});

test.each([
  ["a language that isn't in the list", { language: "xx" }, "Pick the spoken language from the list"],
  ["no language", { language: undefined }, "Pick the spoken language from the list"],
  [
    "a Target Length of zero",
    { targetLengthSeconds: 0 },
    "The Target Length must be a whole number of seconds, up to 2 hours",
  ],
  [
    "a Target Length that isn't a number",
    { targetLengthSeconds: "3 minutes" },
    "The Target Length must be a whole number of seconds, up to 2 hours",
  ],
  ["a folder that doesn't exist", { folder: "/no/such/folder" }, "This folder doesn't exist"],
])("refuses to set up an Outing with %s", async (_, change, error) => {
  const dataFolder = await newDataFolder();
  const request = startApp(dataFolder);
  const setup = { folder: await folderWith({}), language: "en", targetLengthSeconds: 180, ...change };

  expect(await request("POST", "/api/outings", setup)).toEqual({ status: 400, body: { error } });
  expect((await request("GET", "/api/outings")).body).toEqual([]);
});

test("refuses to change an Outing into one that can't be used", async () => {
  const dataFolder = await newDataFolder();
  const outing = await setUpOuting(dataFolder, await folderWith({}));
  const request = startApp(dataFolder);

  expect((await request("PATCH", `/api/outings/${outing.id}`, { targetLengthSeconds: -5 })).status).toBe(400);
  expect((await request("GET", `/api/outings/${outing.id}`)).body).toEqual(outing);
});

test("offers every spoken language in the list", async () => {
  const dataFolder = await newDataFolder();
  const request = startApp(dataFolder);

  for (const { code } of SPOKEN_LANGUAGES) {
    const setup = { folder: await folderWith({}), language: code, targetLengthSeconds: 60 };
    expect((await request("POST", "/api/outings", setup)).status).toBe(201);
  }
});

test("saves nothing in the Recordings folder", async () => {
  const name = "VID_20260704_140322_00_001.insv";
  const recordings = await folderWith({ [name]: insvFile() });
  const dataFolder = await newDataFolder();

  const outing = await setUpOuting(dataFolder, recordings);
  await startApp(dataFolder)("PATCH", `/api/outings/${outing.id}`, { targetLengthSeconds: 90 });

  expect(await readdir(recordings)).toEqual([name]);
});

test("a missing or moved folder keeps the Outing, says so, and the Outing can be pointed at its new place", async () => {
  const dataFolder = await newDataFolder();
  const parent = await folderWith({});
  const original = join(parent, "Alps");
  await mkdir(original);
  const outing = await setUpOuting(dataFolder, original);
  const moved = join(parent, "Alps 2026");
  await rename(original, moved);
  const request = startApp(dataFolder);

  expect((await request("GET", "/api/outings")).body).toEqual([outing]);
  expect(await request("GET", `/api/recordings?folder=${encodeURIComponent(outing.folder)}`)).toEqual({
    status: 404,
    body: { error: "This folder doesn't exist" },
  });

  const repointed = await request("PATCH", `/api/outings/${outing.id}`, { folder: moved });

  expect(repointed).toEqual({ status: 200, body: { ...outing, folder: moved, name: "Alps 2026" } });
});

test("says when an Outing doesn't exist", async () => {
  const request = startApp(await newDataFolder());
  const error = { status: 404, body: { error: "This Outing doesn't exist" } };

  expect(await request("GET", "/api/outings/00000000-0000-0000-0000-000000000000")).toEqual(error);
  expect(await request("GET", "/api/outings/..%2F..%2Fetc%2Fpasswd")).toEqual(error);
  expect(await request("PATCH", "/api/outings/00000000-0000-0000-0000-000000000000", { targetLengthSeconds: 60 })).toEqual(
    error,
  );
});

test("lists Outings newest first", async () => {
  const dataFolder = await newDataFolder();
  const first = await setUpOuting(dataFolder, await folderWith({}));
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await setUpOuting(dataFolder, await folderWith({}));

  expect((await startApp(dataFolder)("GET", "/api/outings")).body).toEqual([second, first]);
});

test("other websites can't set up an Outing", async () => {
  const dataFolder = await newDataFolder();
  const app = createApp({ homeFolder: "/", pageFolder: "/", dataFolder, stitcher: noStitcher, claude: standInClaude() });
  const setup = { folder: await folderWith({}), language: "en", targetLengthSeconds: 180 };

  // What a page on another website can send without the browser asking this app first.
  const response = await app.request("http://127.0.0.1/api/outings", {
    method: "POST",
    body: JSON.stringify(setup),
    headers: { "Content-Type": "text/plain" },
  });

  expect(response.status).toBe(415);
  expect((await startApp(dataFolder)("GET", "/api/outings")).body).toEqual([]);

  const withCharset = await app.request("http://127.0.0.1/api/outings", {
    method: "POST",
    body: JSON.stringify(setup),
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
  expect(withCharset.status).toBe(201);
});

test("a damaged saved Outing doesn't hide the others", async () => {
  const dataFolder = await newDataFolder();
  const outing = await setUpOuting(dataFolder, await folderWith({}));
  await writeFile(join(dataFolder, "outings", "00000000-0000-0000-0000-000000000000.json"), "{ half an Outi");

  expect((await startApp(dataFolder)("GET", "/api/outings")).body).toEqual([outing]);
});

test("refuses a folder that is only spaces", async () => {
  const request = startApp(await newDataFolder());

  expect(await request("POST", "/api/outings", { folder: "   ", language: "en", targetLengthSeconds: 60 })).toEqual({
    status: 400,
    body: { error: "No folder was chosen" },
  });
});

test("only the Target Length and the folder can be changed", async () => {
  const dataFolder = await newDataFolder();
  const outing = await setUpOuting(dataFolder, await folderWith({}));

  const changed = await startApp(dataFolder)("PATCH", `/api/outings/${outing.id}`, { language: "fr" });

  expect(changed.body).toEqual(outing);
});
