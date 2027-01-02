import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import { buildSwift, swiftFilesIn } from "../src/stitching/buildStitcher.ts";
import { macStitcher } from "../src/stitching/macStitcher.ts";
import type { Analysis, Outing, Still } from "../src/api.ts";
import type { Stitcher } from "../src/stitching/stitcher.ts";
import { folderWith } from "./generatedFiles.ts";
import { standInClaude } from "./standInClaude.ts";

type Direction = [x: number, y: number, z: number];

/** What `testing look` prints. */
interface Look {
  hasSound: boolean;
  pictures: { time: number; points: { yaw: number; pitch: number; shows: Direction }[] }[];
}

const run = promisify(execFile);
const root = join(import.meta.dirname, "..");
const name = "VID_20260704_140322_00_001.insv";

/** The made-up camera's stick points this far to the right in the made-up world. */
const HEADING = 40;

// The stitcher uses the Mac's own video and graphics, so this can't run on GitHub's Linux runners.
describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")("the Mac's stitcher", () => {
  let folder: string;
  let testing: string;
  let app: ReturnType<typeof createApp>;
  let stitcher: Stitcher;

  beforeAll(async () => {
    const buildFolder = join(root, "build");
    const sources = await swiftFilesIn(join(root, "stitcher"));
    const shared = sources.filter((path) => /(Trailer|Lenses)\.swift$/.test(path));
    const [program, tool, empty] = await Promise.all([
      buildSwift("stitcher", sources, buildFolder),
      buildSwift("testing", [...shared, join(root, "stitcher/testing/main.swift")], buildFolder),
      folderWith({}),
    ]);
    testing = tool;
    folder = empty;
    await run(testing, ["make", join(folder, name)]);
    stitcher = macStitcher(() => Promise.resolve(program));
    app = createApp({
      homeFolder: folder,
      pageFolder: folder,
      dataFolder: await folderWith({}),
      stitcher,
      claude: standInClaude(),
    });
  }, 120_000);

  const request = (path: string, query: Record<string, string>) =>
    app.request(`http://localhost${path}?${new URLSearchParams(query).toString()}`);

  async function lookFrom(start: number, recording = name): Promise<Look & { startsAt: number; type: string | null }> {
    const response = await request("/api/video", { folder, recording, start: String(start) });
    expect(response.status).toBe(200);
    const video = join(await folderWith({}), "sphere.mp4");
    const bytes = Buffer.from(await response.arrayBuffer());
    await writeFile(video, bytes);
    const { stdout } = await run(testing, ["look", video], { maxBuffer: 64 * 1024 * 1024 });
    return { ...(JSON.parse(stdout) as Look), startsAt: startOfVideo(bytes), type: response.headers.get("Content-Type") };
  }

  test("shows a leaning, shaking Recording level and steady, with its sound", { timeout: 60_000 }, async () => {
    const original = createHash("sha256").update(await readFile(join(folder, name))).digest("hex");

    const { hasSound, pictures, type } = await lookFrom(0);

    expect(hasSound).toBe(true);
    expect(type).toBe('video/mp4; codecs="avc1.640033,mp4a.40.2"');
    expect(pictures.length).toBeGreaterThan(110);
    // Colours are only good for a few degrees, but that error stays the same from picture to picture.
    const errors = pictures.flatMap(({ points }) =>
      points.map(({ yaw, pitch, shows }) => angleBetween(shows, toDirection(yaw + HEADING, pitch))),
    );
    expect(Math.max(...errors)).toBeLessThan(6);
    // The made-up camera shakes by 4 degrees. This goes past the limit when the motion is read 16 ms
    // off (0.53), or when the rows of a picture are taken to be from the same moment (0.28).
    const heights = (pictures[0]?.points ?? []).map((_, point) =>
      pictures.map(({ points }) => Math.asin(-(points[point]?.shows[1] ?? NaN)) * DEGREES),
    );
    expect(median(heights.map(spread))).toBeLessThan(0.23);

    expect(createHash("sha256").update(await readFile(join(folder, name))).digest("hex")).toBe(original);
  });

  test("starts at the time it was asked for", { timeout: 60_000 }, async () => {
    const { pictures, startsAt } = await lookFrom(2.5);

    expect(startsAt).toBeCloseTo(2.5, 1);
    expect(pictures.length).toBe(45);
  });

  test("plays a Recording without sound, and doesn't promise any", { timeout: 60_000 }, async () => {
    await run(testing, ["make", join(folder, "silent.insv"), "silent"]);

    const { hasSound, pictures, type } = await lookFrom(3, "silent.insv");

    expect(hasSound).toBe(false);
    expect(pictures.length).toBe(30);
    expect(type).toBe('video/mp4; codecs="avc1.640033"');
  });

  test("plays a Recording without a directory of records", { timeout: 60_000 }, async () => {
    await run(testing, ["make", join(folder, "chained.insv"), "chained"]);

    const response = await request("/api/video", { folder, recording: "chained.insv", start: "3" });

    expect(response.status).toBe(200);
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  });

  test("takes level stills of a Recording, and says why one can't be analysed", { timeout: 60_000 }, async () => {
    const outingFolder = await folderWith({});
    await run(testing, ["make", join(outingFolder, name)]);
    // Everything but the camera's data, which the list of Recordings doesn't look at.
    const whole = await readFile(join(outingFolder, name));
    const damaged = Buffer.from(whole);
    damaged.fill(0, damaged.indexOf("ftyp") + 64, damaged.indexOf("moov") - 8);
    await writeFile(join(outingFolder, "damaged.insv"), damaged);
    const send = async (path: string, body?: object) => {
      const response = await app.request(`http://localhost/api/outings${path}`, {
        ...(body && { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
      });
      return response;
    };
    const setup = { folder: outingFolder, language: "en", targetLengthSeconds: 60 };
    const { id } = (await (await send("", setup)).json()) as Outing;

    await send(`/${id}/analysis/start`, {});
    const analysis = await vi.waitFor(
      async () => {
        const found = (await (await send(`/${id}/analysis`)).json()) as Analysis;
        expect(found.state).toBe("finished");
        return found;
      },
      { timeout: 30_000, interval: 100 },
    );

    expect(analysis.recordings.find(({ name }) => name === "damaged.insv")).toMatchObject({
      stillsTaken: 0,
      error: expect.any(String) as string,
    });
    const stills = (await (await send(`/${id}/stills`)).json()) as Still[];
    expect(stills).toEqual([
      { recording: name, seconds: 0, takenAt: "2026-07-04T14:03:22" },
      { recording: name, seconds: 2, takenAt: "2026-07-04T14:03:24" },
    ]);
    for (const { seconds } of stills) {
      const picture = await send(`/${id}/still?recording=${name}&seconds=${seconds}`);
      const file = join(await folderWith({}), "still.jpg");
      await writeFile(file, Buffer.from(await picture.arrayBuffer()));
      const { stdout } = await run(testing, ["look", file]);
      const errors = (JSON.parse(stdout) as Look).pictures[0]?.points.map(({ yaw, pitch, shows }) =>
        angleBetween(shows, toDirection(yaw + HEADING, pitch)),
      );
      expect(Math.max(...(errors ?? [NaN]))).toBeLessThan(6);
    }
  });

  test("skips what is damaged in a Recording, and takes the later stills", { timeout: 60_000 }, async () => {
    const recording = join(await folderWith({}), name);
    await run(testing, ["make", recording]);
    const damaged = await readFile(recording);
    // After the box's type and its length, which the writer can put there.
    const pictures = damaged.indexOf("mdat") + 12;
    damaged.fill(0, pictures, pictures + Math.round((damaged.indexOf("moov") - pictures) / 8));
    await writeFile(recording, damaged);

    const stills: (Uint8Array | null)[] = [];
    for await (const still of stitcher.takeStills(recording, [0, 2], new AbortController().signal)) stills.push(still);

    expect(stills.map((still) => still && Buffer.from(still.subarray(0, 2)).toString("hex"))).toEqual([null, "ffd8"]);
  });

  test("says why a Recording can't be played", async () => {
    await writeFile(join(folder, "broken.insv"), "not a video");

    const tooLate = await request("/api/video", { folder, recording: name, start: "60" });
    const broken = await request("/api/video", { folder, recording: "broken.insv" });

    expect(tooLate.status).toBe(500);
    expect(await tooLate.json()).toEqual({ error: "The Recording is shorter than that" });
    expect(await broken.json()).toEqual({ error: "The Recording's camera data is damaged or missing" });
  });
});

/** The time of the first picture, which most players hide by starting at zero. The picture track comes first. */
function startOfVideo(mp4: Buffer): number {
  const unitsPerSecond = mp4.readUInt32BE(mp4.indexOf("mdhd") + 16);
  return Number(mp4.readBigUInt64BE(mp4.indexOf("tfdt") + 8)) / unitsPerSecond;
}

const DEGREES = 180 / Math.PI;

/** In the made-up world, x is to the right, y down and z ahead. */
function toDirection(yaw: number, pitch: number): Direction {
  const level = Math.cos(pitch / DEGREES);
  return [Math.sin(yaw / DEGREES) * level, -Math.sin(pitch / DEGREES), Math.cos(yaw / DEGREES) * level];
}

function angleBetween(a: Direction, b: Direction): number {
  return Math.acos(Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])) * DEGREES;
}

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

/** The standard deviation. */
function spread(values: number[]): number {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
}
