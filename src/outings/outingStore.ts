import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { type Outing, type OutingSetup, SPOKEN_LANGUAGES, type SpokenLanguage } from "../api.ts";

/** The setup of an Outing can't be used as it is. The message tells the user why. */
export class InvalidSetup extends Error {}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The longest Target Length, far beyond the few minutes that Finished Videos are meant to be. */
const MAX_TARGET_LENGTH_SECONDS = 2 * 60 * 60;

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
    const setup = await checkSetup(input, false);
    const outing: Outing = {
      id: randomUUID(),
      name: basename(setup.folder),
      folder: setup.folder,
      language: setup.language,
      targetLengthSeconds: setup.targetLengthSeconds,
      createdAt: new Date().toISOString(),
    };
    await this.save(outing);
    return outing;
  }

  /** Newest first. */
  async list(): Promise<Outing[]> {
    const names = await readdir(this.folder).catch((error: unknown) => {
      if (isCode(error, "ENOENT")) return [];
      throw error;
    });
    const outings = await Promise.all(
      names.filter((name) => name.endsWith(".json")).map((name) => this.get(name.slice(0, -".json".length))),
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

  /** Changes the parts of the setup that are given. Null when there is no such Outing. */
  async update(id: string, input: unknown): Promise<Outing | null> {
    const outing = await this.get(id);
    if (outing === null) return null;
    const changes = await checkSetup(input, true);
    const updated: Outing = {
      ...outing,
      ...changes,
      ...(changes.folder === undefined ? {} : { name: basename(changes.folder) }),
    };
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

async function checkSetup(input: unknown, partial: true): Promise<Partial<OutingSetup>>;
async function checkSetup(input: unknown, partial: false): Promise<OutingSetup>;
async function checkSetup(input: unknown, partial: boolean): Promise<Partial<OutingSetup>> {
  if (typeof input !== "object" || input === null) throw new InvalidSetup("The Outing's setup is missing");
  const { folder, language, targetLengthSeconds } = input as Record<string, unknown>;
  const setup: Partial<OutingSetup> = {};

  if (folder !== undefined || !partial) {
    if (typeof folder !== "string" || folder === "") throw new InvalidSetup("No folder was chosen");
    const isFolder = await stat(folder).then(
      (info) => info.isDirectory(),
      () => false,
    );
    if (!isFolder) throw new InvalidSetup("This folder doesn't exist");
    setup.folder = folder;
  }
  if (language !== undefined || !partial) {
    if (!SPOKEN_LANGUAGES.some(({ code }) => code === language)) {
      throw new InvalidSetup("Pick the spoken language from the list");
    }
    setup.language = language as SpokenLanguage;
  }
  if (targetLengthSeconds !== undefined || !partial) {
    if (
      typeof targetLengthSeconds !== "number" ||
      !Number.isInteger(targetLengthSeconds) ||
      targetLengthSeconds < 1 ||
      targetLengthSeconds > MAX_TARGET_LENGTH_SECONDS
    ) {
      throw new InvalidSetup("The Target Length must be a whole number of seconds, up to 2 hours");
    }
    setup.targetLengthSeconds = targetLengthSeconds;
  }
  return setup;
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
