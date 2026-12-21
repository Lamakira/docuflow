import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { userData } = vi.hoisted(() => ({ userData: { dir: "" } }));
vi.mock("electron", () => ({ app: { getPath: () => userData.dir } }));
vi.mock("../../desktop-agent/node_modules/electron/index.js", () => ({ app: { getPath: () => userData.dir } }));

import { ApiClient } from "../../desktop-agent/src/lib/ApiClient";
import { AgentStore } from "../../desktop-agent/src/lib/AgentStore";
import {
  CAPTURE_JPEG_QUALITIES,
  CAPTURE_MAX_BYTES,
  captureContentType,
  captureMimeFromName,
  encodeCapture,
  isCaptureFileName,
} from "../../desktop-agent/src/lib/captureImage";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);

/** An image whose JPEG size per quality is given by `sizes`. */
function fakeImage(sizes: Record<number, number>) {
  const calls: number[] = [];
  return {
    calls,
    toJPEG(q: number) {
      calls.push(q);
      return Buffer.alloc(sizes[q] ?? 0, 1);
    },
  };
}

describe("encodeCapture", () => {
  it("uses the ladder 88, 75, 60, 45 and a 5 MB limit", () => {
    expect([...CAPTURE_JPEG_QUALITIES]).toEqual([88, 75, 60, 45]);
    expect(CAPTURE_MAX_BYTES).toBe(5 * 1024 * 1024);
  });

  it("keeps the first quality when it fits", () => {
    const img = fakeImage({ 88: 1000 });
    const out = encodeCapture(img);
    expect(out?.quality).toBe(88);
    expect(out?.bytes.length).toBe(1000);
    expect(img.calls).toEqual([88]);
  });

  it("steps down the ladder when over the limit and reports the quality", () => {
    const img = fakeImage({ 88: 200, 75: 150, 60: 90, 45: 50 });
    const out = encodeCapture(img, 100);
    expect(out?.quality).toBe(60);
    expect(out?.bytes.length).toBe(90);
    expect(img.calls).toEqual([88, 75, 60]);
  });

  it("accepts a size equal to the limit", () => {
    expect(encodeCapture(fakeImage({ 88: 100 }), 100)?.quality).toBe(88);
  });

  it("returns null when every quality is over the limit", () => {
    const img = fakeImage({ 88: 200, 75: 200, 60: 200, 45: 200 });
    expect(encodeCapture(img, 100)).toBeNull();
    expect(img.calls).toEqual([88, 75, 60, 45]);
  });

  it("skips an empty buffer", () => {
    const img = fakeImage({ 88: 0, 75: 10 });
    expect(encodeCapture(img, 100)?.quality).toBe(75);
  });
});

describe("capture file helpers", () => {
  it("sniffs the content type from the bytes", () => {
    expect(captureContentType(JPEG)).toBe("image/jpeg");
    expect(captureContentType(PNG)).toBe("image/png");
  });

  it("recognises capture file names", () => {
    expect(isCaptureFileName("screenshot-1.jpg")).toBe(true);
    expect(isCaptureFileName("screenshot-1.png")).toBe(true);
    expect(isCaptureFileName("screenshot-1.json")).toBe(false);
    expect(isCaptureFileName("screenshot-1.webp")).toBe(false);
  });

  it("maps a name to its mime type", () => {
    expect(captureMimeFromName("screenshot-1.jpg")).toBe("image/jpeg");
    expect(captureMimeFromName("screenshot-1.png")).toBe("image/png");
  });
});

describe("ApiClient.uploadScreenshot content type", () => {
  let client: ApiClient;
  beforeEach(() => {
    userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), "capture-encoding-"));
    client = new ApiClient(new AgentStore());
    (client as any).ensureAccessToken = async () => {};
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(userData.dir, { recursive: true, force: true });
  });

  async function sentContentType(bytes: Buffer): Promise<string> {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await client.uploadScreenshot("/api/agent/screenshots/upload/abc", bytes);
    const init = (fetchMock.mock.calls[0] as any[])[1];
    return init.headers["Content-Type"];
  }

  it("sends image/jpeg for JPEG bytes", async () => {
    expect(await sentContentType(JPEG)).toBe("image/jpeg");
  });

  it("sends image/png for PNG bytes", async () => {
    expect(await sentContentType(PNG)).toBe("image/png");
  });
});

describe("agent sources", () => {
  const read = (rel: string) =>
    fs.readFileSync(path.resolve(import.meta.dirname, "../../desktop-agent/src", rel), "utf8");

  it("the screenshots IPC handlers accept both capture formats", () => {
    expect(read("main/index.ts")).toContain("isCaptureFileName");
  });

  it("the capture worker encodes JPEG captures", () => {
    const src = read("workers/ScreenCaptureWorker.ts");
    expect(src).toContain("encodeCapture");
    expect(src).toContain(".jpg");
    expect(src).not.toContain("MAX_PNG_SIZE_BYTES");
  });
});
