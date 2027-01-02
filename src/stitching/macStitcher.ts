import { type ChildProcessByStdio, spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import type { Stitcher } from "./stitcher.ts";
import { StitchingError } from "./stitcher.ts";

/** H.264 High 5.1 and AAC, as SphereStream.swift writes them. */
const PICTURE_CODEC = "avc1.640033";
const SOUND_CODEC = "mp4a.40.2";

/** Stitches with the Swift program in `stitcher/`, which gets ready the first time it's needed. */
export function macStitcher(getProgram: () => Promise<string>): Stitcher {
  return {
    async stitch(recordingPath, startSeconds) {
      const child = spawn(await getProgram(), ["sphere", recordingPath, String(startSeconds)], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const { stdout: video } = child;
      // A paused program waits for room to write, so it only notices that it can stop when told.
      video.once("close", () => child.kill());

      const failed = ended(child).then((problem) => {
        throw problem ?? new StitchingError(STOPPED);
      });
      // Once the video has started, a failure only shows as a video that ends early.
      failed.catch(() => undefined);
      await Promise.race([once(video, "readable"), failed]);
      if (video.readableLength === 0) await failed;
      return { type: typeOf(video), video };
    },

    async *takeStills(recordingPath, times, signal) {
      const program = await getProgram();
      signal.throwIfAborted();
      const child = spawn(program, ["stills", recordingPath, ...times.map(String)], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const end = ended(child);
      end.catch(() => undefined);
      const stop = () => child.kill();
      signal.addEventListener("abort", stop);
      try {
        yield* stillsIn(child.stdout);
        const problem = await end;
        if (problem) throw problem;
      } finally {
        signal.removeEventListener("abort", stop);
        stop();
      }
    },
  };
}

const STOPPED = "Stitching stopped unexpectedly";

/** Resolves when the program ends, with the reason if it couldn't do its work. */
async function ended(child: ChildProcessByStdio<null, Readable, Readable>): Promise<StitchingError | null> {
  let complaint = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    complaint += text;
  });
  const [code] = (await once(child, "close")) as [number | null];
  if (complaint) console.error(`The stitcher said: ${complaint.trim()}`);
  if (code === 0) return null;
  // Code 1 comes with a reason that is written for the user.
  return new StitchingError(code === 1 && complaint ? complaint.trim() : STOPPED);
}

/** Takes apart what Stills.swift writes: the length of each still, and then the still. A failed one has no length. */
async function* stillsIn(output: Readable): AsyncGenerator<Buffer | null> {
  let received = Buffer.alloc(0);
  for await (const chunk of output as AsyncIterable<Buffer>) {
    received = Buffer.concat([received, chunk]);
    while (received.length >= 4) {
      const end = 4 + received.readUInt32LE(0);
      if (received.length < end) break;
      yield end > 4 ? received.subarray(4, end) : null;
      received = received.subarray(end);
    }
  }
}

/** Browsers refuse a video with other tracks than it was said to have, and a Recording can be without sound. */
function typeOf(video: Readable): string {
  // The program writes the description of all tracks in one go, before anything else.
  const description = video.read() as Buffer;
  video.unshift(description);
  const codecs = description.includes("mp4a") ? `${PICTURE_CODEC},${SOUND_CODEC}` : PICTURE_CODEC;
  return `video/mp4; codecs="${codecs}"`;
}
