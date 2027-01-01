import { Readable } from "node:stream";
import { type Stitcher, StitchingError } from "../src/stitching/stitcher.ts";

export interface StandInStitcher extends Stitcher {
  /** What it was asked for, in order. */
  requests: { recordingPath: string; startSeconds: number }[];
  /** How many of its videos are still being read. */
  running: () => number;
}

/** Answers every request with the same small video, without reading the Recording. */
export function standInStitcher(answer: { type: string; video: Buffer } | StitchingError): StandInStitcher {
  const requests: StandInStitcher["requests"] = [];
  let running = 0;
  return {
    requests,
    running: () => running,
    stitch(recordingPath, startSeconds) {
      requests.push({ recordingPath, startSeconds });
      if (answer instanceof StitchingError) return Promise.reject(answer);
      running += 1;
      const video = Readable.from([answer.video], { objectMode: false });
      video.once("close", () => {
        running -= 1;
      });
      return Promise.resolve({ type: answer.type, video });
    },
  };
}

/** For tests that don't play anything. */
export const noStitcher: Stitcher = {
  stitch: () => Promise.reject(new Error("This test doesn't stitch")),
};
