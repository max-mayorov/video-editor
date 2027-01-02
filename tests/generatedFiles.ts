import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TRAILER_MARKER = "8db42d694ccc418790edff439fe026bf";

export interface InsvOptions {
  camera?: string | null;
  durationSeconds?: number;
  createdAt?: Date;
  /** Newer cameras end the file with a directory of records instead of only chaining them. */
  withDirectory?: boolean;
  /** Uses the 64-bit forms that files over 4 GB need. */
  large?: boolean;
}

/** Builds a tiny file with the same layout as an `.insv` Recording, but without any picture or sound. */
export function insvFile(options: InsvOptions = {}): Buffer {
  const { camera = "Insta360 X4" } = options;
  const movie = Buffer.concat([
    box("ftyp", Buffer.from("avc1")),
    box("mdat", Buffer.alloc(64, 7), options.large),
    box("moov", Buffer.concat([box("free", Buffer.alloc(4)), movieHeader(options)])),
  ]);
  return camera === null ? movie : Buffer.concat([movie, trailer(camera, options.withDirectory ?? false)]);
}

function box(type: string, content: Buffer, large = false): Buffer {
  const header = Buffer.alloc(large ? 16 : 8);
  header.writeUInt32BE(large ? 1 : 8 + content.length, 0);
  header.write(type, 4, "latin1");
  if (large) header.writeBigUInt64BE(BigInt(16 + content.length), 8);
  return Buffer.concat([header, content]);
}

function movieHeader({ durationSeconds = 60, createdAt, large }: InsvOptions): Buffer {
  const timescale = 1000;
  const created = createdAt ? createdAt.getTime() / 1000 + 2_082_844_800 : 0;
  const content = Buffer.alloc(large ? 112 : 100);
  if (large) {
    content.writeUInt8(1, 0);
    content.writeBigUInt64BE(BigInt(created), 4);
    content.writeUInt32BE(timescale, 20);
    content.writeBigUInt64BE(BigInt(durationSeconds * timescale), 24);
  } else {
    content.writeUInt32BE(created, 4);
    content.writeUInt32BE(timescale, 12);
    content.writeUInt32BE(durationSeconds * timescale, 16);
  }
  return box("mvhd", content);
}

function trailer(camera: string, withDirectory: boolean): Buffer {
  const cameraRecord = Buffer.concat([field(0x0a, "SERIAL"), field(0x12, camera), field(0x1a, "v1.0")]);
  const motionRecord = Buffer.alloc(40, 3);
  const records: [id: number, data: Buffer][] = [
    [0x101, cameraRecord],
    [0x300, motionRecord],
  ];
  if (withDirectory) {
    const directory = Buffer.alloc(20);
    directory.writeUInt16LE(0x300, 0);
    directory.writeUInt32LE(motionRecord.length, 2);
    directory.writeUInt32LE(cameraRecord.length + 6, 6);
    directory.writeUInt16LE(0x101, 10);
    directory.writeUInt32LE(cameraRecord.length, 12);
    directory.writeUInt32LE(0, 16);
    records.push([0, directory]);
  }
  const body = Buffer.concat(records.flatMap(([id, data]) => [data, footer(id, data.length)]));
  const padding = Buffer.alloc(72);
  padding.writeUInt32LE(body.length + padding.length, 32);
  padding.write(TRAILER_MARKER, 40, "latin1");
  return Buffer.concat([body, padding]);
}

function field(id: number, value: string): Buffer {
  return Buffer.concat([Buffer.from([id, value.length]), Buffer.from(value)]);
}

function footer(id: number, length: number): Buffer {
  const buffer = Buffer.alloc(6);
  buffer.writeUInt16LE(id, 0);
  buffer.writeUInt32LE(length, 2);
  return buffer;
}

/** Writes the files into a new temporary folder and returns its path. */
export async function folderWith(files: Record<string, Buffer | string>): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "video-editor-"));
  await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(folder, name), content)));
  return folder;
}

/** Builds the start of a JPEG file that says how big its picture is, with a comment instead of the picture. */
export function jpegFile(comment: string, width: number, height: number): Buffer {
  const text = Buffer.from(comment);
  const commentSegment = Buffer.alloc(4);
  commentSegment.writeUInt16BE(0xfffe, 0);
  commentSegment.writeUInt16BE(2 + text.length, 2);
  const frame = Buffer.alloc(19);
  frame.writeUInt16BE(0xffc0, 0);
  frame.writeUInt16BE(17, 2);
  frame.writeUInt8(8, 4);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  frame.writeUInt8(3, 9);
  for (let component = 0; component < 3; component += 1) {
    frame.writeUInt8(component + 1, 10 + component * 3);
    frame.writeUInt8(0x11, 11 + component * 3);
  }
  return Buffer.concat([Buffer.from([0xff, 0xd8]), commentSegment, text, frame, Buffer.from([0xff, 0xd9])]);
}

/** The comment in a JPEG file from `jpegFile`, or null when it has none. */
export function commentOf(jpeg: Uint8Array): string | null {
  const file = Buffer.from(jpeg);
  if (file.readUInt16BE(0) !== 0xffd8 || file.readUInt16BE(2) !== 0xfffe) return null;
  return file.subarray(6, 4 + file.readUInt16BE(4)).toString();
}
