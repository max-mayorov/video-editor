import type { BinaryFile } from "./binaryFile.ts";

// Insta360 cameras append a block of records after the MP4 data. The format is undocumented;
// this follows ExifTool's ProcessInsta360. Each record is its data followed by a 6-byte footer
// (id, length). The last footer is padded to 78 bytes and ends with the trailer length and a
// marker. In newer files the last record is a directory that says where the others are.
const MARKER = "8db42d694ccc418790edff439fe026bf";
const LAST_FOOTER_LENGTH = 78;
const FOOTER_LENGTH = 6;
const DIRECTORY_ENTRY_LENGTH = 10;
const DIRECTORY_RECORD = 0;
const CAMERA_RECORD = 0x101;
const MODEL_FIELD = 0x12;
/** The camera record and the directory are small; anything larger means the trailer is damaged. */
const MAX_RECORD_LENGTH = 1024 * 1024;

interface RecordLocation {
  start: number;
  length: number;
}

/** Returns the camera model that made the file, such as "Insta360 X4", or null when it doesn't say. */
export async function readCameraModel(file: BinaryFile): Promise<string | null> {
  const record = await findCameraRecord(file);
  if (!record || record.length > MAX_RECORD_LENGTH) return null;
  return readModelField(await file.read(record.start, record.length));
}

async function findCameraRecord(file: BinaryFile): Promise<RecordLocation | null> {
  if (file.size < LAST_FOOTER_LENGTH) return null;
  let footerStart = file.size - LAST_FOOTER_LENGTH;
  let footer = await file.read(footerStart, LAST_FOOTER_LENGTH);
  if (footer.toString("latin1", LAST_FOOTER_LENGTH - MARKER.length) !== MARKER) return null;
  const trailerStart = file.size - footer.readUInt32LE(38);
  if (trailerStart < 0) return null;

  for (;;) {
    const id = footer.readUInt16LE(0);
    const length = footer.readUInt32LE(2);
    const start = footerStart - length;
    if (start < trailerStart) return null;
    if (id === CAMERA_RECORD) return { start, length };
    if (id === DIRECTORY_RECORD) {
      if (length > MAX_RECORD_LENGTH) return null;
      return findInDirectory(await file.read(start, length), trailerStart, file.size);
    }
    footerStart = start - FOOTER_LENGTH;
    if (footerStart < trailerStart) return null;
    footer = await file.read(footerStart, FOOTER_LENGTH);
  }
}

function findInDirectory(directory: Buffer, trailerStart: number, trailerEnd: number): RecordLocation | null {
  for (let entry = 0; entry + DIRECTORY_ENTRY_LENGTH <= directory.length; entry += DIRECTORY_ENTRY_LENGTH) {
    if (directory.readUInt16LE(entry) !== CAMERA_RECORD) continue;
    const length = directory.readUInt32LE(entry + 2);
    const start = trailerStart + directory.readUInt32LE(entry + 6);
    return start + length <= trailerEnd ? { start, length } : null;
  }
  return null;
}

function readModelField(record: Buffer): string | null {
  let position = 0;
  while (position + 2 <= record.length) {
    const field = record.readUInt8(position);
    const length = record.readUInt8(position + 1);
    const value = record.subarray(position + 2, position + 2 + length);
    if (value.length < length) return null;
    if (field === MODEL_FIELD) return value.toString("utf8");
    position += 2 + length;
  }
  return null;
}
