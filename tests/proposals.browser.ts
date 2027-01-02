import { expect, type Page, test } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Claude } from "../src/claude/claude.ts";
import { startServer } from "../src/server/startServer.ts";
import { folderWith, insvFile } from "./generatedFiles.ts";
import { type AnsweredMoment, type ShownStill, standInClaude } from "./standInClaude.ts";
import { standInStills } from "./standInStitcher.ts";

const first = "VID_20260704_140322_00_001.insv";

/** Sees a marmot in the stills from 4 to 8 seconds, and nothing else. */
function seeingAMarmot(_model: string, shown: ShownStill[]): AnsweredMoment[] {
  const numbers = shown.flatMap(({ seconds }, index) => (seconds >= 4 && seconds <= 8 ? [index + 1] : []));
  if (numbers.length === 0) return [];
  const moment = { subject: "A marmot by the path", kind: "animal", x: 0.5, y: 0.6, interest: 9 };
  return [{ ...moment, first: Math.min(...numbers), last: Math.max(...numbers) }];
}

/** Opens the editor on an Outing whose stills have been taken. */
async function openAnalysedOuting(page: Page, claude: Claude) {
  const home = await folderWith({});
  await mkdir(join(home, "Alps"));
  await writeFile(join(home, "Alps", first), insvFile({ durationSeconds: 20 }));
  const editor = await startServer({
    homeFolder: home,
    dataFolder: await folderWith({}),
    pageFolder: join(import.meta.dirname, "../dist"),
    stitcher: standInStills(),
    claude,
    port: 0,
  });
  await page.goto(editor.url);
  await page.getByRole("button", { name: "Start a new Outing" }).click();
  await page.getByRole("button", { name: "Alps" }).click();
  await page.getByRole("button", { name: "Use this folder" }).click();
  await page.getByLabel("Spoken language").selectOption({ label: "English" });
  await page.getByRole("button", { name: "Save the Outing" }).click();
  await page.getByRole("button", { name: "Analyse the Outing" }).click();
  return { ...editor, folder: join(home, "Alps") };
}

test("the user sees what Claude costs, agrees, and gets the list of Proposals", async ({ page }) => {
  const claude = standInClaude({ answer: seeingAMarmot });
  const editor = await openAnalysedOuting(page, claude);
  const moments = page.getByRole("region", { name: "Moments" });

  await expect(moments.getByRole("status")).toContainText("Claude looks at all 10 stills. This costs at most $");
  expect(claude.batches).toEqual([]);
  await moments.getByRole("button", { name: /Find Moments for at most \$0\.\d\d/ }).click();

  await expect(moments.getByRole("status")).toContainText("Claude proposed 1 Moment for");
  await expect(moments.getByRole("list", { name: "Proposals" })).toHaveText(
    `Animal: A marmot by the path ${first}, 0:04 to 0:10`,
  );
  await editor.close();
});

test("the user is told what to do when the editor has no Claude API key", async ({ page }) => {
  const problem = "The editor has no Claude API key. Set ANTHROPIC_API_KEY, then start the editor again.";
  const editor = await openAnalysedOuting(page, standInClaude({ problem }));
  const moments = page.getByRole("region", { name: "Moments" });

  await expect(moments.getByRole("alert")).toHaveText(problem);
  await expect(moments.getByRole("button", { name: /Find Moments/ })).toBeDisabled();
  await editor.close();
});

test("the user is offered to look at stills that were added later, and can try again after a failure", async ({ page }) => {
  const options = { answer: seeingAMarmot, isOverloaded: true };
  const editor = await openAnalysedOuting(page, standInClaude(options));
  const moments = page.getByRole("region", { name: "Moments" });
  await moments.getByRole("button", { name: /Find Moments for at most/ }).click();
  await expect(moments.getByRole("alert")).toHaveText("Claude couldn't answer: Overloaded");

  options.isOverloaded = false;
  await moments.getByRole("button", { name: /Try again for at most \$0\.\d\d/ }).click();
  await expect(moments.getByRole("status")).toContainText("Claude proposed 1 Moment for");

  await writeFile(join(editor.folder, "VID_20260704_151000_00_002.insv"), insvFile({ durationSeconds: 10 }));
  await page.getByRole("button", { name: "Check for new Recordings" }).click();
  await moments.getByRole("button", { name: /Look at the new stills for at most/ }).click({ timeout: 20_000 });
  await expect(moments.getByRole("status")).toContainText("Claude proposed 2 Moments for");
  await expect(moments.getByRole("list", { name: "Proposals" }).getByRole("listitem")).toHaveCount(2);
  await editor.close();
});
