import type { BinaryFile } from "./binaryFile.ts";

export interface MovieHeader {
  durationSeconds: number;
  createdAt: Date | null;
}

/** Seconds between 1904, where MP4 time starts, and 1970. */
const MP4_EPOCH_OFFSET = 2_082_844_800;

interface Box {
  contentStart: number;
  end: number;
}

async function findBox(file: BinaryFile, type: string, start: number, end: number): Promise<Box | null> {
  let position = start;
  while (position + 8 <= end) {
    const header = await file.read(position, 16);
    if (header.length < 8) return null;
    let size = header.readUInt32BE(0);
    let headerLength = 8;
    if (size === 1 && header.length === 16) {
      size = Number(header.readBigUInt64BE(8));
      headerLength = 16;
    } else if (size === 0) {
      size = end - position;
    }
    if (size < headerLength || position + size > end) return null;
    if (header.toString("latin1", 4, 8) === type) {
      return { contentStart: position + headerLength, end: position + size };
    }
    position += size;
  }
  return null;
}

/** Reads the length and creation time of an MP4-based file, or null when it has no usable movie header. */
export async function readMovieHeader(file: BinaryFile): Promise<MovieHeader | null> {
  const movie = await findBox(file, "moov", 0, file.size);
  if (!movie) return null;
  const header = await findBox(file, "mvhd", movie.contentStart, movie.end);
  if (!header) return null;

  const content = await file.read(header.contentStart, Math.min(32, header.end - header.contentStart));
  const isLong = content[0] === 1;
  if (content.length < (isLong ? 32 : 20)) return null;
  const created = isLong ? Number(content.readBigUInt64BE(4)) : content.readUInt32BE(4);
  const timescale = content.readUInt32BE(isLong ? 20 : 12);
  const duration = isLong ? Number(content.readBigUInt64BE(24)) : content.readUInt32BE(16);
  if (timescale === 0 || duration === 0) return null;

  return {
    durationSeconds: duration / timescale,
    createdAt: created > MP4_EPOCH_OFFSET ? new Date((created - MP4_EPOCH_OFFSET) * 1000) : null,
  };
}
