/** What the local app answers to the browser page. */

export interface Recording {
  name: string;
  /** The camera's local time without a time zone, as in 2026-07-04T14:03:22. */
  recordedAt: string | null;
  durationSeconds: number;
}

export interface UnusableFile {
  name: string;
  reason: string;
}

/** GET /api/recordings?folder=… */
export interface FolderContents {
  recordings: Recording[];
  unusableFiles: UnusableFile[];
}

/**
 * GET /api/video?folder=…&recording=…&start=… answers with the Recording as a steady, level video of
 * the whole sphere, from `start` seconds to its end. `StitchedVideo` describes the picture. It is made
 * while it is being read, so a page that stops reading holds the work back.
 */

/** GET /api/folders?path=… (the home folder when there is no path) */
export interface FolderListing {
  path: string;
  /** Null at the top of the disk. */
  parent: string | null;
  subfolders: { name: string; path: string }[];
}

/**
 * GET /api/outings/:id/analysis tells how far the analysis of an Outing has got. It goes on without the
 * page. POST /api/outings/:id/analysis/start starts or continues it, and …/stop stops it. Work that is
 * done is never repeated, and Recordings that failed are tried again.
 */
export interface Analysis {
  /** An Outing is waiting while another one is being analysed. */
  state: "not started" | "waiting" | "running" | "stopped" | "finished" | "failed";
  /** Why nothing could be analysed at all, when it failed. */
  error: string | null;
  /** Empty until the Recordings have been found. */
  recordings: RecordingAnalysis[];
  /** A guess, once there is enough to base it on. */
  secondsLeft: number | null;
}

export interface RecordingAnalysis {
  name: string;
  stillsTaken: number;
  stillsPlanned: number;
  /** Why this Recording couldn't be analysed, or only in part. */
  error: string | null;
}

/**
 * GET /api/outings/:id/stills lists the stills taken so far, in the order of the Outing's Recordings.
 * GET /api/outings/:id/still?recording=…&seconds=… is the picture: a JPEG of the whole sphere, laid out
 * as in `StitchedVideo`.
 */
export interface Still {
  recording: string;
  /** From the start of the Recording. */
  seconds: number;
  /** When it was filmed, by the camera's clock, as in `Recording.recordedAt`. */
  takenAt: string | null;
}

/** The reasons a Moment may be interesting. */
export const MOMENT_KINDS = ["scenery", "action", "reaction", "speech", "animal", "arrival and landmark"] as const;

export type MomentKind = (typeof MOMENT_KINDS)[number];

/** Where the flat view points, in degrees. Both are 0 when it looks along the camera's heading at the horizon. */
export interface Direction {
  /** To the right. */
  yaw: number;
  /** Upwards. */
  pitch: number;
}

/**
 * GET /api/outings/:id/proposals tells what finding Moments with Claude costs, how far it has got, and the Proposals it
 * found. Nothing is sent to Claude until POST …/proposals/start with `{ agreedUsd }`, the most the user agreed to spend.
 * It goes on without the page, also after a restart.
 */
export interface Proposing {
  /** It is "not ready" until the stills have been taken. */
  state: "not ready" | "not started" | "waiting" | "running" | "finished" | "failed";
  /** What the user has to do before Claude can be used, such as giving the editor an API key. */
  claudeProblem: string | null;
  /**
   * What it will cost to look at the stills that Claude hasn't looked at yet: all of them before it starts, those that
   * are left after it failed, and those that were added after it finished. After a failure it can also be only for
   * checking the Moments that were found. Null when nothing of that is left, and while it is under way or
   * answers that are already counted as spent can still be fetched.
   */
  estimate: CostEstimate | null;
  /** What has been spent on this Outing so far, counting requests whose cost isn't known yet as the most they can cost. */
  spentUsd: number;
  /** The most that may ever be spent on one Outing. */
  capUsd: number;
  /** Why it failed. */
  error: string | null;
  /** In the order they happened. */
  proposals: Proposal[];
}

export interface CostEstimate {
  /** The stills that are sent, spread evenly over those left. Fewer than are left when all would cost too much. */
  stillsSent: number;
  /** The stills that Claude hasn't looked at yet. */
  stillsLeft: number;
  /** The most it can cost. Usually it costs less. 0 when what is left of the cap isn't enough to go on. */
  mostUsd: number;
}

/** A Moment that the editor has found and the user hasn't decided on. */
export interface Proposal {
  id: string;
  recording: string;
  /** From the start of the Recording. */
  startSeconds: number;
  endSeconds: number;
  subject: string;
  kind: MomentKind;
  /** Where the view starts out pointing. */
  direction: Direction;
}

export interface ApiError {
  error: string;
}

/** The languages that speech in an Outing can be transcribed in, by their two-letter code. */
export const SPOKEN_LANGUAGES = [
  { code: "ar", name: "Arabic" },
  { code: "zh", name: "Chinese" },
  { code: "cs", name: "Czech" },
  { code: "da", name: "Danish" },
  { code: "nl", name: "Dutch" },
  { code: "en", name: "English" },
  { code: "fi", name: "Finnish" },
  { code: "fr", name: "French" },
  { code: "de", name: "German" },
  { code: "el", name: "Greek" },
  { code: "hi", name: "Hindi" },
  { code: "hu", name: "Hungarian" },
  { code: "it", name: "Italian" },
  { code: "ja", name: "Japanese" },
  { code: "ko", name: "Korean" },
  { code: "no", name: "Norwegian" },
  { code: "pl", name: "Polish" },
  { code: "pt", name: "Portuguese" },
  { code: "ro", name: "Romanian" },
  { code: "ru", name: "Russian" },
  { code: "es", name: "Spanish" },
  { code: "sv", name: "Swedish" },
  { code: "tr", name: "Turkish" },
  { code: "uk", name: "Ukrainian" },
] as const;

export type SpokenLanguage = (typeof SPOKEN_LANGUAGES)[number]["code"];

/** The longest Target Length, far beyond the few minutes that Finished Videos are meant to be. */
export const MAX_TARGET_LENGTH_SECONDS = 2 * 60 * 60;

/** What the user chooses when setting up an Outing. POST /api/outings makes an Outing from it. */
export interface OutingSetup {
  /** Where the Outing's Recordings are. */
  folder: string;
  language: SpokenLanguage;
  targetLengthSeconds: number;
}

/** PATCH /api/outings/:id changes these. */
export type OutingChanges = Partial<Pick<OutingSetup, "folder" | "targetLengthSeconds">>;

/** GET /api/outings lists them, newest first. GET /api/outings/:id opens one. */
export interface Outing extends OutingSetup {
  id: string;
  /** The name of the Outing's folder. */
  name: string;
  /** When the Outing was set up, as an ISO 8601 time. */
  createdAt: string;
}
