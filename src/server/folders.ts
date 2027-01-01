import { readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { FolderListing } from "../api.ts";

/** Turns what the user typed or picked into an absolute path, with `~` as the home folder. */
export function resolveFolder(input: string | undefined, homeFolder: string): string {
  const path = input?.trim();
  if (!path || path === "~") return homeFolder;
  if (path.startsWith("~/")) return join(homeFolder, path.slice(2));
  return resolve(homeFolder, path);
}

export async function listFolders(path: string): Promise<FolderListing> {
  const names = (await readdir(path)).filter((name) => !name.startsWith("."));
  const subfolders = await Promise.all(
    names.map(async (name) => {
      const subpath = join(path, name);
      const isFolder = await stat(subpath).then(
        (info) => info.isDirectory(),
        () => false,
      );
      return isFolder ? { name, path: subpath } : null;
    }),
  );
  const parent = dirname(path);
  return {
    path,
    parent: parent === path ? null : parent,
    subfolders: subfolders
      .filter((folder) => folder !== null)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
  };
}
