import { access, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Analysis, Recording, RecordingAnalysis, Still } from "../api.ts";
import { isCode, saveFile } from "../files.ts";
import { OutingStore } from "../outings/outingStore.ts";
import { listRecordings } from "../recordings/listRecordings.ts";
import { type Stitcher, StitchingError } from "../stitching/stitcher.ts";

/** Short enough that a Moment can't easily fall between two stills. Later steps can use fewer of them. */
export const SECONDS_BETWEEN_STILLS = 2;

/** What is saved about an Outing's analysis. Which stills are done shows from the stills themselves. */
interface SavedAnalysis {
  /** An analysis that is under way goes on by itself when the app starts again. */
  state: "under way" | "stopped" | "finished" | "failed";
  startedAt: string;
  error: string | null;
  recordings: SavedRecording[];
}

interface SavedRecording extends Recording {
  sizeBytes: number;
  error: string | null;
}

/** Saved with the stills of a Recording, to tell whether a file with its name is still the same one. */
type Identity = Pick<SavedRecording, "sizeBytes" | "durationSeconds">;

/** The whole analysis can't go on. The message tells the user why. */
class AnalysisProblem extends Error {}

/** An analysis that this app is working on or is going to. */
interface Job {
  control: AbortController;
  /** Settles when the work on it ends. Null while it waits for its turn. */
  work: Promise<void> | null;
  /** When it started taking stills, and how many it has taken since. */
  pace: { since: number; taken: number } | null;
}

/** How many stills to take before guessing how long the rest will take. */
const STILLS_BEFORE_GUESSING = 10;

/**
 * Analyses Outings one after the other, without needing the page. Everything is kept in the editor's own
 * data folder, and every still is saved as soon as it's taken, so an interruption loses at most one.
 */
export class Analyses {
  private readonly folder: string;
  private readonly outings: OutingStore;
  private readonly stitcher: Stitcher;
  /** By the Outing's id, in the order of their turns. */
  private readonly jobs = new Map<string, Job>();
  /** Why analyses failed that couldn't be saved as failed, such as on a full disk. */
  private readonly unsavedFailures = new Map<string, string>();
  private isWorking = false;
  private isInterrupted = false;
  private lastCommand: Promise<unknown> = Promise.resolve();

  constructor(dataFolder: string, stitcher: Stitcher) {
    this.folder = join(dataFolder, "analyses");
    this.outings = new OutingStore(dataFolder);
    this.stitcher = stitcher;
  }

  /** Starts an Outing's analysis, or goes on where it stopped. */
  start(outingId: string): Promise<void> {
    return this.inTurn(async () => {
      if (this.jobs.has(outingId)) return;
      const recordings = (await this.read(outingId))?.recordings ?? [];
      await this.save(outingId, {
        state: "under way",
        startedAt: new Date().toISOString(),
        error: null,
        recordings: recordings.map((recording) => ({ ...recording, error: null })),
      });
      this.unsavedFailures.delete(outingId);
      this.queue(outingId);
    });
  }

  stop(outingId: string): Promise<void> {
    return this.inTurn(async () => {
      const job = this.jobs.get(outingId);
      if (!job) return;
      job.control.abort();
      if (job.work) await job.work;
      else this.jobs.delete(outingId);
      const saved = await this.read(outingId);
      // It may just have finished.
      if (saved?.state === "under way") await this.save(outingId, { ...saved, state: "stopped" });
    });
  }

  /** Goes on with what was under way when the app stopped. */
  resume(): Promise<void> {
    return this.inTurn(async () => {
      const interrupted: { id: string; startedAt: string }[] = [];
      for (const { id } of await this.outings.list()) {
        const saved = await this.read(id);
        if (saved?.state === "under way") interrupted.push({ id, startedAt: saved.startedAt });
      }
      interrupted.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      for (const { id } of interrupted) if (!this.jobs.has(id)) this.queue(id);
    });
  }

  /** Stops all work because the app stops. `resume` goes on with it. */
  interrupt(): Promise<void> {
    this.isInterrupted = true;
    return this.inTurn(async () => {
      for (const job of this.jobs.values()) job.control.abort();
      await Promise.all([...this.jobs.values()].map(({ work }) => work ?? Promise.resolve()));
    });
  }

  async get(outingId: string): Promise<Analysis> {
    const job = this.jobs.get(outingId);
    const saved = await this.read(outingId);
    if (!saved) return { state: "not started", error: null, recordings: [], secondsLeft: null };
    const recordings = await Promise.all(
      saved.recordings.map(async (recording) => ({
        name: recording.name,
        stillsTaken: (await this.timesTaken(outingId, recording)).length,
        stillsPlanned: plannedTimes(recording).length,
        error: recording.error,
      })),
    );
    const unsavedFailure = this.unsavedFailures.get(outingId);
    if (!job && unsavedFailure !== undefined) {
      return { state: "failed", error: unsavedFailure, recordings, secondsLeft: null };
    }
    return {
      state: job?.work ? "running" : job || saved.state === "under way" ? "waiting" : saved.state,
      error: saved.error,
      recordings,
      secondsLeft: secondsLeft(job?.pace ?? null, recordings),
    };
  }

  async stills(outingId: string): Promise<Still[]> {
    const recordings = (await this.read(outingId))?.recordings ?? [];
    const stills = await Promise.all(
      recordings.map(async (recording) =>
        (await this.timesTaken(outingId, recording)).map((seconds) => ({
          recording: recording.name,
          seconds,
          takenAt: recording.recordedAt && later(recording.recordedAt, seconds),
        })),
      ),
    );
    return stills.flat();
  }

  /** By the names of the Recordings, in their order. Another file with the same name has another version. */
  async files(outingId: string): Promise<Map<string, { version: string; durationSeconds: number }>> {
    const recordings = (await this.read(outingId))?.recordings ?? [];
    return new Map(
      recordings.map(({ name, sizeBytes, durationSeconds }) => [
        name,
        { version: `${sizeBytes} ${durationSeconds}`, durationSeconds },
      ]),
    );
  }

  /** The JPEG of a still, or null when there is no such still. */
  async picture(outingId: string, recordingName: string, seconds: number): Promise<Uint8Array<ArrayBuffer> | null> {
    const recording = (await this.read(outingId))?.recordings.find(({ name }) => name === recordingName);
    if (!recording || !plannedTimes(recording).includes(seconds)) return null;
    return readOrNull(this.stillFile(outingId, recordingName, seconds));
  }

  /** Commands wait for each other, so that stopping and starting quickly can't get mixed up. */
  private inTurn<T>(command: () => Promise<T>): Promise<T> {
    const result = this.lastCommand.then(command);
    this.lastCommand = result.catch(() => undefined);
    return result;
  }

  private queue(outingId: string): void {
    if (this.isInterrupted) return;
    this.jobs.set(outingId, { control: new AbortController(), work: null, pace: null });
    if (!this.isWorking) void this.workThroughJobs();
  }

  private async workThroughJobs(): Promise<void> {
    this.isWorking = true;
    while (!this.isInterrupted) {
      const [next] = this.jobs;
      if (!next) break;
      const [outingId, job] = next;
      job.work = this.work(outingId, job);
      await job.work;
    }
    this.isWorking = false;
  }

  /** Never rejects, so that one Outing can't keep the next from being analysed. */
  private async work(outingId: string, job: Job): Promise<void> {
    try {
      await this.analyse(outingId, job);
    } catch (error) {
      if (!(error instanceof AnalysisProblem)) console.error("An analysis failed", error);
      const message = isCode(error, "ENOSPC")
        ? "There isn't enough room on this Mac for the stills"
        : error instanceof AnalysisProblem
          ? error.message
          : "Something went wrong in the editor";
      await this.read(outingId)
        .then((saved) => saved && this.save(outingId, { ...saved, state: "failed", error: message }))
        .catch((error: unknown) => {
          console.error("The analysis can't be saved", error);
          this.unsavedFailures.set(outingId, message);
        });
    } finally {
      this.jobs.delete(outingId);
    }
  }

  private async analyse(outingId: string, job: Job): Promise<void> {
    const outing = await this.outings.get(outingId);
    const before = await this.read(outingId);
    if (!outing || !before) return;
    const recordings = await this.findRecordings(outingId, outing.folder, before.recordings);
    const analysis: SavedAnalysis = { ...before, recordings };
    await this.save(outingId, analysis);

    const isStopped = () => job.control.signal.aborted;
    job.pace = { since: performance.now(), taken: 0 };
    for (const recording of recordings) {
      if (isStopped()) return;
      if (recording.error !== null) continue;
      try {
        await this.takeStills(outingId, outing.folder, recording, job);
      } catch (error) {
        if (isStopped()) return;
        if (isCode(error, "ENOSPC")) throw error;
        // When a disk is disconnected, its Recordings aren't to blame.
        await checkFolder(outing.folder);
        if (!(error instanceof StitchingError)) console.error(`${recording.name} can't be analysed`, error);
        recording.error = error instanceof StitchingError ? error.message : "This Recording couldn't be analysed";
        await this.save(outingId, analysis);
      }
    }
    if (isStopped()) return;
    await this.save(outingId, { ...analysis, state: "finished" });
  }

  private async findRecordings(outingId: string, folder: string, before: SavedRecording[]): Promise<SavedRecording[]> {
    await checkFolder(folder);
    try {
      return await this.listWithSizes(outingId, folder, before);
    } finally {
      // A disk that is disconnected by now makes the list wrong, or fails it for a less helpful reason.
      await checkFolder(folder);
    }
  }

  private async listWithSizes(outingId: string, folder: string, before: SavedRecording[]): Promise<SavedRecording[]> {
    const found: SavedRecording[] = [];
    const { recordings, unusableFiles } = await listRecordings(folder);
    for (const recording of recordings) {
      const { size } = await stat(join(folder, recording.name));
      await this.prepareStills(outingId, recording.name, {
        sizeBytes: size,
        durationSeconds: recording.durationSeconds,
      });
      found.push({ ...recording, sizeBytes: size, error: null });
    }
    // The page lists files that can't be used, but one that could be used before has stills, which stay.
    for (const { name, reason } of unusableFiles) {
      const known = before.find((recording) => recording.name === name);
      if (known) found.push({ ...known, error: reason });
    }
    return found;
  }

  /** Removes the stills of another file that had the same name, because they show something else. */
  private async prepareStills(outingId: string, recordingName: string, identity: Identity): Promise<void> {
    const folder = this.stillsFolder(outingId, recordingName);
    const file = join(folder, "recording.json");
    const current = JSON.stringify(identity);
    const saved = await readOrNull(file);
    if (saved && new TextDecoder().decode(saved) === current) return;
    await rm(folder, { recursive: true, force: true });
    await saveFile(file, current);
  }

  private async takeStills(outingId: string, folder: string, recording: SavedRecording, job: Job): Promise<void> {
    const taken = new Set(await this.timesTaken(outingId, recording));
    const missing = plannedTimes(recording).filter((time) => !taken.has(time));
    if (missing.length === 0) return;
    let done = 0;
    let failed = 0;
    for await (const still of this.stitcher.takeStills(join(folder, recording.name), missing, job.control.signal)) {
      const time = missing[done];
      if (time === undefined) break;
      done += 1;
      if (still === null) {
        failed += 1;
        continue;
      }
      await saveFile(this.stillFile(outingId, recording.name, time), still);
      if (job.pace) job.pace.taken += 1;
    }
    if (job.control.signal.aborted) return;
    failed += missing.length - done;
    if (failed > 0) throw new StitchingError(`${failed} of its stills couldn't be taken`);
  }

  private async timesTaken(outingId: string, recording: SavedRecording): Promise<number[]> {
    const names = await readdir(this.stillsFolder(outingId, recording.name)).catch((error: unknown) => {
      if (isCode(error, "ENOENT")) return [];
      throw error;
    });
    const files = new Set(names);
    return plannedTimes(recording).filter((time) => files.has(stillName(time)));
  }

  /** Null when there is none, or a damaged one. Starting over then finds the stills that were taken. */
  private async read(outingId: string): Promise<SavedAnalysis | null> {
    const file = await readOrNull(this.fileOf(outingId));
    if (!file) return null;
    try {
      const saved = JSON.parse(new TextDecoder().decode(file)) as Partial<SavedAnalysis> | null;
      if (Array.isArray(saved?.recordings)) return saved as SavedAnalysis;
    } catch {
      // Falls through to the same answer as for a file with something else in it.
    }
    console.error(`The saved analysis of Outing ${outingId} is damaged`);
    return null;
  }

  private save(outingId: string, analysis: SavedAnalysis): Promise<void> {
    return saveFile(this.fileOf(outingId), JSON.stringify(analysis, null, 2));
  }

  private fileOf(outingId: string): string {
    return join(this.folder, outingId, "analysis.json");
  }

  private stillsFolder(outingId: string, recordingName: string): string {
    return join(this.folder, outingId, "stills", recordingName);
  }

  private stillFile(outingId: string, recordingName: string, seconds: number): string {
    return join(this.stillsFolder(outingId, recordingName), stillName(seconds));
  }
}

const stillName = (seconds: number) => `${seconds}.jpg`;

/** In seconds from the start of the Recording. */
function plannedTimes({ durationSeconds }: Recording): number[] {
  const times = [0];
  // The picture can end slightly before the sound, so the very end is left alone.
  for (let time = SECONDS_BETWEEN_STILLS; time < durationSeconds - 0.5; time += SECONDS_BETWEEN_STILLS) times.push(time);
  return times;
}

function secondsLeft(pace: Job["pace"], recordings: RecordingAnalysis[]): number | null {
  if (!pace || pace.taken < STILLS_BEFORE_GUESSING) return null;
  const left = recordings
    .filter(({ error }) => error === null)
    .reduce((sum, { stillsPlanned, stillsTaken }) => sum + stillsPlanned - stillsTaken, 0);
  return (left * (performance.now() - pace.since)) / 1000 / pace.taken;
}

/** Adds seconds to a time without a time zone. */
function later(time: string, seconds: number): string {
  return new Date(Date.parse(`${time}Z`) + seconds * 1000).toISOString().slice(0, 19);
}

async function checkFolder(folder: string): Promise<void> {
  await access(folder).catch(() => {
    throw new AnalysisProblem("The folder of this Outing isn't there. Is its disk connected?");
  });
}

async function readOrNull(path: string): Promise<Uint8Array<ArrayBuffer> | null> {
  return readFile(path).catch((error: unknown) => {
    if (isCode(error, "ENOENT")) return null;
    throw error;
  });
}
