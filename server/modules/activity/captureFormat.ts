export type CaptureFormat = "png" | "jpeg";

/** How an upload is stored when it cannot be converted to WebP (sharp unavailable). */
export const RAW_CAPTURE_STORAGE: Record<CaptureFormat, { ext: string; mime: string }> = {
  png: { ext: "png", mime: "image/png" },
  jpeg: { ext: "jpg", mime: "image/jpeg" },
};

/** The image format of an agent upload, decided by its signature bytes. */
export function detectCaptureFormat(bytes: Buffer): CaptureFormat | null {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  return null;
}
