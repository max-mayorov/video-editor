import { readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { FolderContents, Recording, UnusableFile } from "../api.ts";
import { withBinaryFile } from "./binaryFile.ts";
import { readCameraModel } from "./insta360Trailer.ts";
import { readMovieHeader } from "./mp4.ts";

const SUPPORTED_CAMERA = "Insta360 X4";

/** Finds the X4 Recordings directly inside a folder. Files are only ever opened for reading. */
export async function listRecordings(folder: string): Promise<FolderContents> {
  const names = (await readdir(folder)).filter(isWorthMentioning);

  const recordings: Recording[] = [];
  const unusableFiles: UnusableFile[] = [];
  // One at a time, so that a large folder can't run out of open files.
  for (const name of names) {
    const file = await inspectFile(folder, name);
    if (file === null) continue;
    if ("reason" in file) unusableFiles.push(file);
    else recordings.push(file);
  }
  recordings.sort(
    (a, b) => (a.recordedAt ?? "").localeCompare(b.recordedAt ?? "") || a.name.localeCompare(b.name),
  );
  unusableFiles.sort((a, b) => a.name.localeCompare(b.name));
  return { recordings, unusableFiles };
}

/** Skips hidden files, and the `.lrv` previews that the camera writes next to each Recording. */
function isWorthMentioning(name: string): boolean {
  return !name.startsWith(".") && extname(name).toLowerCase() !== ".lrv";
}

/** Returns null for anything that isn't a file, such as a subfolder. */
async function inspectFile(folder: string, name: string): Promise<Recording | UnusableFile | null> {
  const path = join(folder, name);
  try {
    if (!(await stat(path)).isFile()) return null;
    if (extname(name).toLowerCase() !== ".insv") {
      return { name, reason: "Not an .insv file" };
    }
    return await withBinaryFile(path, async (file) => {
      if (file.size === 0) return { name, reason: "The file is empty" };
      const movie = await readMovieHeader(file);
      if (!movie) return { name, reason: "The file is damaged or incomplete" };
      const camera = await readCameraModel(file);
      if (camera === null) return { name, reason: "The file doesn't say which camera made it" };
      if (camera !== SUPPORTED_CAMERA) {
        return { name, reason: `Made with ${camera}; only the ${SUPPORTED_CAMERA} is supported` };
      }
      return {
        name,
        recordedAt: timeFromName(name) ?? (movie.createdAt && toLocalTime(movie.createdAt)),
        durationSeconds: movie.durationSeconds,
      };
    });
  } catch (error) {
    return { name, reason: describeReadError(error) };
  }
}

/** The camera names files after its own clock, as in VID_20260704_140322_00_001.insv. */
function timeFromName(name: string): string | null {
  const match = /^VID_(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)_/.exec(name);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const time = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  const parsed = new Date(`${time}Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(time) ? time : null;
}

function toLocalTime(date: Date): string {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 19);
}

function describeReadError(error: unknown): string {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (code === "EACCES" || code === "EPERM") return "The editor isn't allowed to read this file";
  if (code === "ENOENT") return "The file is missing, or is a link to a missing file";
  return "The file could not be read";
}
