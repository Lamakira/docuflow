/**
 * Capture image encoding. Pure — no electron import, so it is testable on its own.
 * Captures are JPEG; PNG stays recognised for files queued by older agent versions.
 */

export const CAPTURE_MAX_BYTES = 5 * 1024 * 1024; // the server's 5 MB limit
export const CAPTURE_JPEG_QUALITIES = [88, 75, 60, 45] as const;

/** First JPEG quality of the ladder whose output is non-empty and within `maxBytes`; null if none. */
export function encodeCapture(
  image: { toJPEG(quality: number): Buffer },
  maxBytes = CAPTURE_MAX_BYTES
): { bytes: Buffer; quality: number } | null {
  for (const quality of CAPTURE_JPEG_QUALITIES) {
    const bytes = image.toJPEG(quality);
    if (bytes.length > 0 && bytes.length <= maxBytes) return { bytes, quality };
  }
  return null;
}

/** JPEG when the bytes start FF D8 FF, else PNG (files queued by the previous agent version). */
export function captureContentType(bytes: Buffer): "image/jpeg" | "image/png" {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    ? "image/jpeg"
    : "image/png";
}

/** Local capture files: JPEG now, PNG from agents before 0.2.11. */
export const CAPTURE_FILE_EXTENSIONS = [".jpg", ".png"] as const;

export function isCaptureFileName(name: string): boolean {
  return CAPTURE_FILE_EXTENSIONS.some((ext) => name.endsWith(ext));
}

export function captureMimeFromName(name: string): "image/jpeg" | "image/png" {
  return name.endsWith(".jpg") ? "image/jpeg" : "image/png";
}
