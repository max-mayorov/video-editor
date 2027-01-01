import { expect, type Page, test } from "@playwright/test";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startServer } from "../src/server/startServer.ts";
import { folderWith, insvFile } from "./generatedFiles.ts";

const pageFolder = join(import.meta.dirname, "../dist");

async function withEditor(home: string, dataFolder: string, use: (url: string) => Promise<void>) {
  const server = await startServer({ homeFolder: home, dataFolder, pageFolder, port: 0 });
  try {
    await use(server.url);
  } finally {
    await server.close();
  }
}

async function setUpOuting(page: Page, folderName: string) {
  await page.getByRole("button", { name: "Start a new Outing" }).click();
  await page.getByRole("button", { name: folderName }).click();
  await page.getByRole("button", { name: "Use this folder" }).click();
  await page.getByLabel("Spoken language").selectOption({ label: "German" });
  await page.getByLabel("Target Length").fill("2.5");
  await page.getByRole("button", { name: "Save the Outing" }).click();
}

test("the user sets up an Outing from a folder and sees its Recordings", async ({ page }) => {
  const home = await folderWith({});
  await mkdir(join(home, "Alps"));
  await writeFile(join(home, "Alps", "VID_20260704_140322_00_001.insv"), insvFile({ durationSeconds: 3723 }));
  await writeFile(join(home, "Alps", "broken.insv"), "not a video");

  await withEditor(home, await folderWith({}), async (url) => {
    await page.goto(url);
    await page.getByRole("button", { name: "Start a new Outing" }).click();
    await page.getByLabel("Folder path").fill("~/nowhere");
    await page.getByRole("button", { name: "Go" }).click();
    await expect(page.getByRole("alert")).toHaveText("This folder doesn't exist");
    await expect(page.getByRole("button", { name: "Use this folder" })).toBeHidden();
    await page.getByLabel("Folder path").fill("~");
    await page.getByRole("button", { name: "Go" }).click();
    await page.getByRole("button", { name: "Alps" }).click();
    await expect(page.getByLabel("Folder path")).toHaveValue(join(home, "Alps"));
    await page.getByRole("button", { name: "Use this folder" }).click();
    await page.getByLabel("Spoken language").selectOption({ label: "German" });
    await page.getByLabel("Target Length").fill("2.5");
    await page.getByRole("button", { name: "Save the Outing" }).click();

    await expect(page.getByRole("heading", { name: "Alps" })).toBeVisible();
    await expect(page.getByText("Spoken language: German")).toBeVisible();
    const recording = page.getByRole("table", { name: "Recordings" }).getByRole("row").nth(1);
    await expect(recording).toContainText("VID_20260704_140322_00_001.insv");
    await expect(recording).toContainText("2026");
    await expect(recording).toContainText("1:02:03");
    const unusable = page.getByRole("table", { name: "Files that can’t be used" });
    await expect(unusable).toContainText("The file is damaged or incomplete");
  });
});

test("the user reopens an Outing after a restart, changes its Target Length, and finds a moved folder", async ({
  page,
}) => {
  const home = await folderWith({});
  await mkdir(join(home, "Alps"));
  await writeFile(join(home, "Alps", "VID_20260704_140322_00_001.insv"), insvFile());
  const dataFolder = await folderWith({});

  await withEditor(home, dataFolder, async (url) => {
    await page.goto(url);
    await setUpOuting(page, "Alps");
    await expect(page.getByText("Saved: 2:30")).toBeVisible();
  });

  await withEditor(home, dataFolder, async (url) => {
    await page.goto(url);
    await page.getByRole("list", { name: "Your Outings" }).getByRole("button", { name: /Alps/ }).click();
    await expect(page.getByLabel("Target Length")).toHaveValue("2.5");
    await page.getByLabel("Target Length").fill("4");
    await page.getByRole("button", { name: "Change" }).click();
    await expect(page.getByText("Saved: 4:00")).toBeVisible();

    await rename(join(home, "Alps"), join(home, "Alps 2026"));
    await page.reload();
    await page.getByRole("button", { name: /Alps/ }).click();
    await expect(page.getByRole("alert")).toContainText("isn’t at");
    await expect(page.getByRole("alert")).toContainText("The Outing is still saved.");
    await page.getByRole("button", { name: "Pick its new folder" }).click();
    await page.getByRole("button", { name: "Alps 2026" }).click();
    await page.getByRole("button", { name: "Use this folder" }).click();

    await expect(page.getByRole("heading", { name: "Alps 2026" })).toBeVisible();
    await expect(page.getByText("Saved: 4:00")).toBeVisible();
    await expect(page.getByRole("table", { name: "Recordings" })).toContainText("VID_20260704_140322_00_001.insv");
  });
});
