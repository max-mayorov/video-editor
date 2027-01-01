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

export interface ApiError {
  error: string;
}
