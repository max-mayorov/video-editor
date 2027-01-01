import type { ApiError, FolderContents, FolderListing, Outing, OutingChanges, OutingSetup } from "../api.ts";

/** What the local app refused, with its message for the user. */
export class LocalAppError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function send<T>(method: string, path: string, query: Record<string, string> = {}, body?: unknown): Promise<T> {
  let response: Response;
  try {
    const search = new URLSearchParams(query).toString();
    response = await fetch(search ? `${path}?${search}` : path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    });
  } catch {
    throw new Error("The editor isn't running. Start it again with npm start.");
  }
  const answer: unknown = await response.json();
  if (!response.ok) throw new LocalAppError((answer as ApiError).error, response.status);
  return answer as T;
}

export const getFolders = (path: string) => send<FolderListing>("GET", "/api/folders", { path });

export const getRecordings = (folder: string) => send<FolderContents>("GET", "/api/recordings", { folder });

export const getOutings = () => send<Outing[]>("GET", "/api/outings");

export const getOuting = (id: string) => send<Outing>("GET", `/api/outings/${encodeURIComponent(id)}`);

export const createOuting = (setup: OutingSetup) => send<Outing>("POST", "/api/outings", {}, setup);

export const changeOuting = (id: string, changes: OutingChanges) =>
  send<Outing>("PATCH", `/api/outings/${encodeURIComponent(id)}`, {}, changes);

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isMissing(error: unknown): boolean {
  return error instanceof LocalAppError && error.status === 404;
}
