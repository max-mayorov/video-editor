import type {
  Analysis,
  ApiError,
  FolderContents,
  FolderListing,
  Outing,
  OutingChanges,
  OutingSetup,
  Proposing,
} from "../api.ts";

/** What the local app refused, with its message for the user. */
export class LocalAppError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function request(path: string, query: Record<string, string>, options: RequestInit): Promise<Response> {
  let response: Response;
  try {
    const search = new URLSearchParams(query).toString();
    response = await fetch(search ? `${path}?${search}` : path, options);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new Error("The editor isn't running. Start it again with npm start.", { cause: error });
  }
  if (!response.ok) throw new LocalAppError(((await response.json()) as ApiError).error, response.status);
  return response;
}

async function send<T>(method: string, path: string, query: Record<string, string> = {}, body?: unknown): Promise<T> {
  const response = await request(path, query, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
  });
  return (await response.json()) as T;
}

export const getFolders = (path: string) => send<FolderListing>("GET", "/api/folders", { path });

export const getRecordings = (folder: string) => send<FolderContents>("GET", "/api/recordings", { folder });

export const getOutings = () => send<Outing[]>("GET", "/api/outings");

export const getOuting = (id: string) => send<Outing>("GET", `/api/outings/${encodeURIComponent(id)}`);

export const createOuting = (setup: OutingSetup) => send<Outing>("POST", "/api/outings", {}, setup);

export const changeOuting = (id: string, changes: OutingChanges) =>
  send<Outing>("PATCH", `/api/outings/${encodeURIComponent(id)}`, {}, changes);

export const getAnalysis = (id: string) => send<Analysis>("GET", `/api/outings/${encodeURIComponent(id)}/analysis`);

export const startAnalysis = (id: string) =>
  send<Analysis>("POST", `/api/outings/${encodeURIComponent(id)}/analysis/start`, {}, {});

export const stopAnalysis = (id: string) =>
  send<Analysis>("POST", `/api/outings/${encodeURIComponent(id)}/analysis/stop`, {}, {});

export const getProposing = (id: string) =>
  send<Proposing>("GET", `/api/outings/${encodeURIComponent(id)}/proposals`);

/** Nothing is sent to Claude before the user agrees to spend at most this much. */
export const startProposing = (id: string, agreedUsd: number | null) =>
  send<Proposing>("POST", `/api/outings/${encodeURIComponent(id)}/proposals/start`, {}, { agreedUsd });

/** The stitched video of a Recording, from a time in it to its end. */
export const getVideo = (folder: string, recording: string, start: number, signal: AbortSignal) =>
  request("/api/video", { folder, recording, start: String(start) }, { signal });

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isMissing(error: unknown): boolean {
  return error instanceof LocalAppError && error.status === 404;
}
