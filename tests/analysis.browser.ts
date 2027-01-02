import { expect, test } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startServer } from "../src/server/startServer.ts";
import { StitchingError } from "../src/stitching/stitcher.ts";
import { folderWith, insvFile } from "./generatedFiles.ts";
import { standInStills } from "./standInStitcher.ts";
import { standInClaude } from "./standInClaude.ts";

const first = "VID_20260704_140322_00_001.insv";
const second = "VID_20260704_151000_00_002.insv";

test("the user starts the analysis, closes the page, and finds out later how it went", async ({ page, context }) => {
  const home = await folderWith({});
  await mkdir(join(home, "Alps"));
  await writeFile(join(home, "Alps", first), insvFile({ durationSeconds: 10 }));
  await writeFile(join(home, "Alps", second), insvFile({ durationSeconds: 10 }));
  const options = { homeFolder: home, dataFolder: await folderWith({}), pageFolder: join(import.meta.dirname, "../dist") };

  const editor = await startServer({ ...options, stitcher: standInStills({ most: 3 }), claude: standInClaude(), port: 0 });
  await page.goto(editor.url);
  await page.getByRole("button", { name: "Start a new Outing" }).click();
  await page.getByRole("button", { name: "Alps" }).click();
  await page.getByRole("button", { name: "Use this folder" }).click();
  await page.getByLabel("Spoken language").selectOption({ label: "German" });
  await page.getByRole("button", { name: "Save the Outing" }).click();
  await page.getByRole("button", { name: "Analyse the Outing" }).click();
  await expect(page.getByRole("status")).toHaveText("3 of 10 stills taken");
  await page.close();

  const reopened = await context.newPage();
  await reopened.goto(editor.url);
  await reopened.getByRole("button", { name: /Alps/ }).click();
  await expect(reopened.getByRole("status")).toHaveText("3 of 10 stills taken");
  await expect(reopened.getByRole("progressbar", { name: "Stills taken" })).toHaveAttribute("value", "3");
  await reopened.getByRole("button", { name: "Stop" }).click();
  await expect(reopened.getByRole("status")).toHaveText("Stopped. 3 of 10 stills taken.");
  await editor.close();

  const failures = { [second]: new StitchingError("The picture is damaged") };
  const restarted = await startServer({ ...options, stitcher: standInStills({ failures }), claude: standInClaude(), port: 0 });
  await reopened.goto(restarted.url);
  await reopened.getByRole("button", { name: /Alps/ }).click();
  await reopened.getByRole("button", { name: "Continue" }).click();
  await expect(reopened.getByRole("status")).toHaveText("Analysed 1 of 2 Recordings. 6 of 10 stills taken.");
  await expect(reopened.getByRole("list", { name: "Recordings that failed" })).toHaveText(
    `${second}: The picture is damaged`,
  );
  await expect(reopened.getByRole("button", { name: "Try again" })).toBeEnabled();
  await reopened.close();
  await restarted.close();
});
