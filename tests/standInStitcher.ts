import { basename } from "node:path";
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
    takeStills: (...request) => noStitcher.takeStills(...request),
  };
}

/** For tests that don't play anything. */
export const noStitcher: Stitcher = {
  stitch: () => Promise.reject(new Error("This test doesn't stitch")),
  takeStills: () => {
    throw new Error("This test doesn't take stills");
  },
};

export interface StandInStills extends Stitcher {
  /** What it was asked for, in order. */
  requests: { recording: string; times: number[] }[];
}

/**
 * Takes made-up stills that say what they show. After `most` stills it gets stuck until it's aborted.
 * Recordings in `failures` fail after one still, and the times in `unreadable` can't be read.
 */
export function standInStills(
  options: { most?: number; failures?: Record<string, Error>; unreadable?: number[] } = {},
): StandInStills {
  let left = options.most ?? Infinity;
  const stitcher: StandInStills = {
    ...noStitcher,
    requests: [],
    async *takeStills(recordingPath, times, signal) {
      const recording = basename(recordingPath);
      stitcher.requests.push({ recording, times });
      for (const [index, time] of times.entries()) {
        const failure = options.failures?.[recording];
        if (failure && index === 1) throw failure;
        if (left === 0 && !signal.aborted) {
          await new Promise((resolve) => {
            signal.addEventListener("abort", resolve);
          });
        }
        signal.throwIfAborted();
        left -= 1;
        yield options.unreadable?.includes(time) ? null : stillOf(recording, time);
      }
    },
  };
  return stitcher;
}

export const stillOf = (recording: string, seconds: number) => Buffer.from(`${recording} at ${seconds}`);
