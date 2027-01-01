import type { ApiError, FolderContents, FolderListing } from "../api.ts";

async function get<T>(path: string, query: Record<string, string>): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${path}?${new URLSearchParams(query).toString()}`);
  } catch {
    throw new Error("The editor isn't running. Start it again with npm start.");
  }
  const body: unknown = await response.json();
  if (!response.ok) throw new Error((body as ApiError).error);
  return body as T;
}

export const getFolders = (path: string) => get<FolderListing>("/api/folders", { path });

export const getRecordings = (folder: string) => get<FolderContents>("/api/recordings", { folder });

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
