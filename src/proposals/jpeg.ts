/** The most visual tokens Claude spends on one picture, because it makes larger ones smaller first. */
export const MOST_TOKENS_PER_PICTURE = 4784;

/**
 * The most tokens Claude can spend on a JPEG picture: one for each 28 x 28 pixels. A file whose size can't be read
 * counts as the most that any picture can cost.
 */
export function tokensOfPicture(jpeg: Uint8Array): number {
  const size = sizeOf(jpeg);
  if (!size) return MOST_TOKENS_PER_PICTURE;
  return Math.min(Math.ceil(size.width / 28) * Math.ceil(size.height / 28), MOST_TOKENS_PER_PICTURE);
}

/** Reads the size from the frame header, which comes before the picture itself. */
function sizeOf(jpeg: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  if (jpeg.length < 4 || view.getUint16(0) !== 0xffd8) return null;
  let at = 2;
  while (at + 4 <= jpeg.length) {
    if (jpeg[at] !== 0xff) return null;
    const marker = view.getUint8(at + 1);
    const length = view.getUint16(at + 2);
    // Start of frame, in all its kinds except those that aren't frames.
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (at + 9 > jpeg.length) return null;
      const height = view.getUint16(at + 5);
      const width = view.getUint16(at + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    at += 2 + length;
  }
  return null;
}
