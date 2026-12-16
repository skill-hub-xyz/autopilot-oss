/** The eight bytes every PNG file starts with. */
const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** The chunk every PNG file ends with: no data, the type IEND, and its checksum. */
const END = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];

/**
 * A PNG's size in pixels, from its header, when the bytes are a whole PNG file: its signature,
 * the header chunk first, the end chunk last. Null for anything else, a file cut short included.
 */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 8 + 25 + END.length) return null;
  if (SIGNATURE.some((byte, at) => bytes[at] !== byte)) return null;
  if (END.some((byte, at) => bytes[bytes.length - END.length + at] !== byte)) return null;
  // The header chunk: its length (13), its type, then the width and the height.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") return null;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}
