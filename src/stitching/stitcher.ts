import type { Readable } from "node:stream";

/**
 * Turns Recordings into steady, level pictures of the whole sphere. Tests and computers other than a Mac use
 * a stand-in.
 */
export interface Stitcher {
  /**
   * Makes a video in which the page looks around, starting at a time in the Recording. Resolves once the first part of the video is ready.
   * Destroying the video stops the work. Rejects with a StitchingError when the user can be told why.
   */
  stitch(recordingPath: string, startSeconds: number): Promise<StitchedVideo>;

  /**
   * Takes small JPEG stills at these times in the Recording, and gives them in the same order, each as
   * soon as it's ready, or null for a time whose picture can't be read. Ask for all stills of a Recording at once, because opening it takes seconds.
   * Aborting the signal stops the work, which then throws some error. Otherwise it throws a
   * StitchingError when the user can be told why.
   */
  takeStills(recordingPath: string, times: number[], signal: AbortSignal): AsyncIterable<Uint8Array | null>;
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
