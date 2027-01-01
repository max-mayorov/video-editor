import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { MAX_TARGET_LENGTH_SECONDS, type Outing, SPOKEN_LANGUAGES, type SpokenLanguage } from "../api.ts";

/** The setup of an Outing can't be used as it is. The message tells the user why. */
export class InvalidSetup extends Error {}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Keeps Outings in the editor's own data folder, one file each, so nothing is ever written next to the Recordings.
 * An Outing stays saved when its folder is missing, so that it can be pointed at the folder's new place.
 */
export class OutingStore {
  private readonly folder: string;

  constructor(dataFolder: string) {
    this.folder = join(dataFolder, "outings");
  }

  async create(input: unknown): Promise<Outing> {
    const fields = fieldsOf(input);
    const folder = await checkFolder(fields.folder);
    const outing: Outing = {
      id: randomUUID(),
      name: basename(folder),
      folder,
      language: checkLanguage(fields.language),
      targetLengthSeconds: checkTargetLength(fields.targetLengthSeconds),
      createdAt: new Date().toISOString(),
    };
    await this.save(outing);
    return outing;
  }

  /** Newest first. An Outing whose saved file is damaged is left out, so that it can't hide the others. */
  async list(): Promise<Outing[]> {
    const names = await readdir(this.folder).catch((error: unknown) => {
      if (isCode(error, "ENOENT")) return [];
      throw error;
    });
    const outings = await Promise.all(
      names
        .filter((name) => name.endsWith(".json"))
        .map((name) =>
          this.get(name.slice(0, -".json".length)).catch((error: unknown) => {
            console.error(`The saved Outing ${name} can't be read`, error);
            return null;
          }),
        ),
    );
    return outings
      .filter((outing) => outing !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.name.localeCompare(b.name));
  }

  /** Null when there is no such Outing. */
  async get(id: string): Promise<Outing | null> {
    if (!ID.test(id)) return null;
    try {
      return JSON.parse(await readFile(this.fileOf(id), "utf8")) as Outing;
    } catch (error) {
      if (isCode(error, "ENOENT")) return null;
      throw error;
    }
  }

  /** Changes the Target Length, the folder, or both, when they are given. Null when there is no such Outing. */
  async update(id: string, input: unknown): Promise<Outing | null> {
    const outing = await this.get(id);
    if (outing === null) return null;
    const fields = fieldsOf(input);
    const updated = { ...outing };
    if (fields.targetLengthSeconds !== undefined) {
      updated.targetLengthSeconds = checkTargetLength(fields.targetLengthSeconds);
    }
    if (fields.folder !== undefined) {
      updated.folder = await checkFolder(fields.folder);
      updated.name = basename(updated.folder);
    }
    await this.save(updated);
    return updated;
  }

  private async save(outing: Outing): Promise<void> {
    await mkdir(this.folder, { recursive: true });
    // Writing a new file and then renaming it means a crash can never leave half an Outing behind.
    const file = this.fileOf(outing.id);
    const unfinished = `${file}.${randomUUID()}.tmp`;
    await writeFile(unfinished, JSON.stringify(outing, null, 2));
    await rename(unfinished, file);
  }

  private fileOf(id: string): string {
    return join(this.folder, `${id}.json`);
  }
}

function fieldsOf(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null) throw new InvalidSetup("The Outing's setup is missing");
  return input as Record<string, unknown>;
}

async function checkFolder(folder: unknown): Promise<string> {
  if (typeof folder !== "string" || folder.trim() === "") throw new InvalidSetup("No folder was chosen");
  const isFolder =
    isAbsolute(folder) &&
    (await stat(folder).then(
      (info) => info.isDirectory(),
      () => false,
    ));
  if (!isFolder) throw new InvalidSetup("This folder doesn't exist");
  return folder;
}

function checkLanguage(language: unknown): SpokenLanguage {
  const known = SPOKEN_LANGUAGES.find(({ code }) => code === language);
  if (!known) throw new InvalidSetup("Pick the spoken language from the list");
  return known.code;
}

function checkTargetLength(seconds: unknown): number {
  if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TARGET_LENGTH_SECONDS) {
    throw new InvalidSetup("The Target Length must be a whole number of seconds, up to 2 hours");
  }
  return seconds;
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
