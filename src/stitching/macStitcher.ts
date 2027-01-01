import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Stitcher } from "./stitcher.ts";
import { StitchingError } from "./stitcher.ts";

/** H.264 High 5.1 with AAC, as SphereStream.swift writes it. */
const TYPE = 'video/mp4; codecs="avc1.640033,mp4a.40.2"';

/** Stitches with the Swift program in `stitcher/`, which gets ready the first time it's needed. */
export function macStitcher(getProgram: () => Promise<string>): Stitcher {
  return {
    async stitch(recordingPath, startSeconds) {
      const child = spawn(await getProgram(), ["sphere", recordingPath, String(startSeconds)], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const { stdout: video, stderr } = child;
      // A paused program waits for room to write, so it only notices that it can stop when told.
      video.once("close", () => child.kill());

      let complaint = "";
      stderr.setEncoding("utf8").on("data", (text: string) => {
        complaint += text;
      });
      const failed = once(child, "close").then(([code]) => {
        if (complaint) console.error(`Stitching stopped: ${complaint.trim()}`);
        // Code 1 comes with a reason that is written for the user.
        throw new StitchingError(code === 1 && complaint ? complaint.trim() : "Stitching stopped unexpectedly");
      });
      // Once the video has started, a failure only shows as a video that ends early.
      failed.catch(() => undefined);
      await Promise.race([once(video, "readable"), failed]);
      if (video.readableLength === 0) await failed;
      return { type: TYPE, video };
    },
  };
}
