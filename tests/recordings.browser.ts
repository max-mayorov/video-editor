import { expect, test } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startServer } from "../src/server/startServer.ts";
import { folderWith, insvFile } from "./generatedFiles.ts";
import { noStitcher } from "./standInStitcher.ts";

test("the user picks a folder and sees its Recordings", async ({ page }) => {
  const home = await folderWith({});
  await mkdir(join(home, "Alps"));
  await writeFile(join(home, "Alps", "VID_20260704_140322_00_001.insv"), insvFile({ durationSeconds: 3723 }));
  await writeFile(join(home, "Alps", "broken.insv"), "not a video");
  const server = await startServer({
    homeFolder: home,
    pageFolder: join(import.meta.dirname, "../dist"),
    stitcher: noStitcher,
    port: 0,
  });

  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Alps" }).click();
    await expect(page.getByLabel("Folder path")).toHaveValue(join(home, "Alps"));
    await page.getByRole("button", { name: "Use this folder" }).click();

    const recording = page.getByRole("table", { name: "Recordings" }).getByRole("row").nth(1);
    await expect(recording).toContainText("VID_20260704_140322_00_001.insv");
    await expect(recording).toContainText("2026");
    await expect(recording).toContainText("1:02:03");
    const unusable = page.getByRole("table", { name: "Files that can’t be used" });
    await expect(unusable).toContainText("The file is damaged or incomplete");

    await page.getByRole("button", { name: "Pick another folder" }).click();
    await page.getByLabel("Folder path").fill("~/nowhere");
    await page.getByRole("button", { name: "Go" }).click();
    await expect(page.getByRole("alert")).toHaveText("This folder doesn't exist");
    await expect(page.getByRole("button", { name: "Use this folder" })).toBeHidden();
  } finally {
    await server.close();
  }
});
