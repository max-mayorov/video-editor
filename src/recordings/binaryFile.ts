import { open } from "node:fs/promises";

/** Read-only access to parts of a file, so that a Recording of many gigabytes is never loaded whole. */
export interface BinaryFile {
  size: number;
  /** Returns fewer bytes than asked for when the range passes the end of the file. */
  read(position: number, length: number): Promise<Buffer>;
}

export async function withBinaryFile<T>(path: string, use: (file: BinaryFile) => Promise<T>): Promise<T> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    return await use({
      size,
      async read(position, length) {
        const available = Math.max(0, Math.min(length, size - position));
        const buffer = Buffer.alloc(available);
        if (available === 0) return buffer;
        const { bytesRead } = await handle.read(buffer, 0, available, position);
        return buffer.subarray(0, bytesRead);
      },
    });
  } finally {
    await handle.close();
  }
}
