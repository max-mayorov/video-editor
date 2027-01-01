import type { ApiError, FolderContents, FolderListing } from "../api.ts";

async function request(path: string, query: Record<string, string>, signal?: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${path}?${new URLSearchParams(query).toString()}`, signal ? { signal } : {});
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error("The editor isn't running. Start it again with npm start.", { cause: error });
  }
  if (!response.ok) throw new Error(((await response.json()) as ApiError).error);
  return response;
}

const get = async <T>(path: string, query: Record<string, string>) =>
  (await (await request(path, query)).json()) as T;

export const getFolders = (path: string) => get<FolderListing>("/api/folders", { path });

export const getRecordings = (folder: string) => get<FolderContents>("/api/recordings", { folder });

/** The stitched video of a Recording, from a time in it to its end. */
export const getVideo = (folder: string, recording: string, start: number, signal: AbortSignal) =>
  request("/api/video", { folder, recording, start: String(start) }, signal);

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
