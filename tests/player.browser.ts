import { expect, type Locator, type Page, test } from "@playwright/test";
import { join } from "node:path";
import { startServer } from "../src/server/startServer.ts";
import { StitchingError } from "../src/stitching/stitcher.ts";
import { folderWith, insvFile } from "./generatedFiles.ts";
import { standInStitcher } from "./standInStitcher.ts";
import { standInClaude } from "./standInClaude.ts";

const name = "VID_20260704_140322_00_001.insv";
const TYPE = 'video/webm; codecs="vp8,opus"';
const SECONDS = 4;

/**
 * Lets the browser record a tiny sphere video. Ahead is red, right is green, behind is blue, left is
 * yellow, and the sky is white.
 */
async function recordSphere(page: Page): Promise<Buffer> {
  const bytes = await page.evaluate(
    async ({ type, seconds }) => {
      const canvas = document.createElement("canvas");
      canvas.width = 512;
      canvas.height = 256;
      const drawing = canvas.getContext("2d");
      if (!drawing) throw new Error("No canvas");
      const draw = () => {
        // From left to right: behind, left, ahead, right, behind, each a quarter of the way around.
        ["#00f", "#ff0", "#f00", "#0f0", "#00f"].forEach((colour, i) => {
          drawing.fillStyle = colour;
          drawing.fillRect(i * 128 - 64, 0, 128, 256);
        });
        drawing.fillStyle = "#fff";
        drawing.fillRect(0, 0, 512, 48);
      };
      draw();
      const redraw = setInterval(draw, 40);
      const sound = new AudioContext();
      const output = sound.createMediaStreamDestination();
      const tone = sound.createOscillator();
      tone.connect(output);
      tone.start();
      const stream = new MediaStream([...canvas.captureStream(25).getTracks(), ...output.stream.getTracks()]);
      const recorder = new MediaRecorder(stream, { mimeType: type });
      const parts: Blob[] = [];
      recorder.ondataavailable = ({ data }) => parts.push(data);
      const stopped = new Promise((resolve) => (recorder.onstop = resolve));
      recorder.start();
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      recorder.stop();
      await stopped;
      clearInterval(redraw);
      await sound.close();
      return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
    },
    { type: TYPE, seconds: SECONDS },
  );
  return Buffer.from(bytes);
}

/** The colour in the middle of the flat view, as it is on screen. */
async function middleOf(view: Locator): Promise<string> {
  const image = (await view.screenshot()).toString("base64");
  const [red = 0, green = 0, blue = 0] = await view.page().evaluate(async (image) => {
    const picture = await createImageBitmap(await (await fetch(`data:image/png;base64,${image}`)).blob());
    const drawing = new OffscreenCanvas(picture.width, picture.height).getContext("2d");
    drawing?.drawImage(picture, 0, 0);
    return [...(drawing?.getImageData(picture.width / 2, picture.height / 2, 1, 1).data ?? [])];
  }, image);
  const names: Record<string, string> = { "100": "red", "010": "green", "001": "blue", "110": "yellow", "111": "white" };
  return names[[red, green, blue].map((value) => (value > 127 ? 1 : 0)).join("")] ?? "black";
}

async function openRecording(page: Page, folder: string, stitcher: ReturnType<typeof standInStitcher>) {
  const server = await startServer({
    homeFolder: folder,
    pageFolder: join(import.meta.dirname, "../dist"),
    dataFolder: await folderWith({}),
    stitcher,
    claude: standInClaude(),
    port: 0,
  });
  await page.goto(server.url);
  await page.getByRole("button", { name: "Start a new Outing" }).click();
  await page.getByRole("button", { name: "Use this folder" }).click();
  await page.getByLabel("Spoken language").selectOption({ label: "German" });
  await page.getByRole("button", { name: "Save the Outing" }).click();
  await page.getByRole("button", { name }).click();
  return server;
}

test("the user plays a Recording and looks around", async ({ page }) => {
  const folder = await folderWith({ [name]: insvFile({ durationSeconds: SECONDS }) });
  const stitcher = standInStitcher({ type: TYPE, video: await recordSphere(page) });
  const server = await openRecording(page, folder, stitcher);
  try {
    const view = page.getByRole("img", { name: /Flat view/ });
    await expect(page.getByRole("status")).toBeHidden();
    await expect.poll(() => middleOf(view)).toBe("red");
    const box = await view.boundingBox();
    if (!box) throw new Error("The view isn't on screen");
    expect(box.width / box.height).toBeCloseTo(16 / 9, 1);

    // The view is 90 degrees wide, so this turns it 72 degrees to the right.
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.1, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => middleOf(view)).toBe("green");

    await view.focus();
    for (let i = 0; i < 14; i++) await page.keyboard.press("ArrowUp");
    await expect.poll(() => middleOf(view)).toBe("white");

    await page.getByRole("button", { name: "Play" }).click();
    const time = page.getByLabel("Time");
    await expect.poll(async () => Number(await time.inputValue())).toBeGreaterThan(1);
    const hasSound = await page
      .locator("video")
      .evaluate((video: HTMLVideoElement & { webkitAudioDecodedByteCount?: number }) => {
        return !video.muted && video.volume > 0 && (video.webkitAudioDecodedByteCount ?? 0) > 0;
      });
    expect(hasSound).toBe(true);
    await page.getByRole("button", { name: "Pause" }).click();
    await expect(page.getByRole("button", { name: "Play" })).toBeVisible();

    await page.getByRole("button", { name: "Back to the Outing" }).click();
    await expect(page.getByRole("table", { name: "Recordings" })).toBeVisible();
    await expect.poll(stitcher.running).toBe(0);
    expect(stitcher.requests).toEqual([{ recordingPath: join(folder, name), startSeconds: 0 }]);
  } finally {
    await server.close();
  }
});

test("jumping past what is ready stitches from there", async ({ page }) => {
  const folder = await folderWith({ [name]: insvFile({ durationSeconds: 600 }) });
  const stitcher = standInStitcher({ type: TYPE, video: await recordSphere(page) });
  const server = await openRecording(page, folder, stitcher);
  try {
    await expect(page.getByRole("status")).toBeHidden();
    await page.getByLabel("Time").fill("300");
    await expect.poll(() => stitcher.requests.map(({ startSeconds }) => startSeconds)).toEqual([0, 300]);
  } finally {
    await server.close();
  }
});

test("the user is told why a Recording can't be played", async ({ page }) => {
  const folder = await folderWith({ [name]: insvFile() });
  const server = await openRecording(page, folder, standInStitcher(new StitchingError("The camera data is damaged")));
  try {
    await expect(page.getByRole("alert")).toHaveText("The camera data is damaged");
  } finally {
    await server.close();
  }
});
