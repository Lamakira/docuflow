import { describe, expect, it } from "vitest";
import { detectCaptureFormat } from "../../server/modules/activity/captureFormat";

describe("detectCaptureFormat", () => {
  it("reads the format from the signature", () => {
    expect(detectCaptureFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]))).toBe("png");
    expect(detectCaptureFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
  });

  it("returns null for anything else", () => {
    expect(detectCaptureFormat(Buffer.from("GIF89a not a png"))).toBeNull();
    expect(detectCaptureFormat(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(detectCaptureFormat(Buffer.alloc(0))).toBeNull();
  });
});
