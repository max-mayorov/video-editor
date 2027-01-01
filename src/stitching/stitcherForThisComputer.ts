import { release } from "node:os";
import { fileURLToPath } from "node:url";
import { buildSwift, swiftFilesIn } from "./buildStitcher.ts";
import { macStitcher } from "./macStitcher.ts";
import type { Stitcher } from "./stitcher.ts";
import { StitchingError } from "./stitcher.ts";

const projectFile = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

/** macOS 15, which buildStitcher.ts builds for, comes with version 24 of its kernel. */
const OLDEST_KERNEL = 24;

export function stitcherForThisComputer(): Stitcher {
  if (process.platform !== "darwin" || process.arch !== "arm64" || Number.parseInt(release()) < OLDEST_KERNEL) {
    return {
      stitch: () =>
        Promise.reject(
          new StitchingError("Recordings can only be played on a Mac with Apple Silicon and macOS 15 or newer"),
        ),
    };
  }
  let building: Promise<string> | undefined;
  return macStitcher(() => {
    building ??= swiftFilesIn(projectFile("stitcher"))
      .then((sources) => buildSwift("stitcher", sources, projectFile("build")))
      .catch((error: unknown) => {
        // Try again next time, when the command line tools may be there.
        building = undefined;
        throw error;
      });
    return building;
  });
}
