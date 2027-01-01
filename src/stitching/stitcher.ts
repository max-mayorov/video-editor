import type { Readable } from "node:stream";

/**
 * Turns a Recording into a steady, level video of the whole sphere, in which the page looks around.
 * Tests and computers other than a Mac use a stand-in.
 */
export interface Stitcher {
  /**
   * Starts stitching at a time in the Recording. Resolves once the first part of the video is ready.
   * Destroying the video stops the work. Rejects with a StitchingError when the user can be told why.
   */
  stitch(recordingPath: string, startSeconds: number): Promise<StitchedVideo>;
}

export interface StitchedVideo {
  /** What a MediaSource needs to know, such as `video/mp4; codecs="…"`. */
  type: string;
  /**
   * Each picture holds the full 360° from left to right and 180° from top to bottom, with the camera's
   * heading in the middle. Times count from the start of the Recording.
   */
  video: Readable;
}

/** The message is shown to the user. */
export class StitchingError extends Error {}
