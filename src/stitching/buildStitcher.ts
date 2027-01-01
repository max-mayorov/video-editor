import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { StitchingError } from "./stitcher.ts";

/**
 * Builds a Swift program from the files in a folder, and returns its path. A program that was built
 * from the same files before is used again.
 */
export async function buildSwift(name: string, sources: string[], buildFolder: string): Promise<string> {
  const contents = await Promise.all(sources.map((source) => readFile(source)));
  const version = createHash("sha256");
  for (const content of contents) version.update(content).update("\0");
  const program = join(buildFolder, `${name}-${version.digest("hex").slice(0, 16)}`);
  const isBuilt = await access(program).then(
    () => true,
    () => false,
  );
  if (isBuilt) return program;

  await mkdir(buildFolder, { recursive: true });
  const unfinished = `${program}.${process.pid}`;
  try {
    await promisify(execFile)("swiftc", [
      ...["-O", "-wmo", "-target", "arm64-apple-macosx15.0", "-module-name", name.replaceAll("-", "_")],
      ...["-o", unfinished, ...sources],
    ]);
  } catch (error) {
    console.error(error);
    throw new StitchingError(
      "The stitching program couldn't be built. It needs Apple's command line tools: run xcode-select --install.",
    );
  }
  await rename(unfinished, program);
  return program;
}

export async function swiftFilesIn(folder: string): Promise<string[]> {
  const names = await readdir(folder);
  return names
    .filter((name) => name.endsWith(".swift"))
    .sort()
    .map((name) => join(folder, name));
}
