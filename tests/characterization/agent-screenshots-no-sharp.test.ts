import { describe, it, expect, beforeEach, vi } from "vitest";

// libvips unavailable: loadSharp() resolves to null and the raw bytes are stored.
vi.mock("sharp", () => {
  throw new Error("no libvips");
});

import { makeApp } from "../helpers/app";
import { resetDb, ownerDb } from "../helpers/db";
import { registerUser } from "../helpers/auth";
import { createCrmProject, createTask, startTimer } from "../helpers/fixtures";
import { loginDevice, PNG_1X1 } from "../helpers/agent";

// An 8x8 JPEG generated once with sharp (quality 88).
const JPEG_8X8 = Buffer.from(
  "/9j/2wBDAAQDAwMDAgQDAwMEBAQFBgoGBgUFBgwICQcKDgwPDg4MDQ0PERYTDxAVEQ0NExoTFRcYGRkZDxIbHRsYHRYYGRj/2wBDAQQEBAYFBgsGBgsYEA0QGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBj/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgj/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCQgAqqn//Z",
  "base64"
);

describe("desktop agent screenshot upload without sharp", () => {
  beforeEach(async () => {
    await resetDb();
  });

  async function uploadAs(contentType: string, body: Buffer) {
    const app = await makeApp();
    const user = await registerUser(app);
    const device = await loginDevice(app, user);
    const { crmProject } = await createCrmProject(user.agent, { status: "won_in_progress" });
    const task = await createTask(user.agent, crmProject.id);
    const entry = await startTimer(user.agent, crmProject.id, task.id);
    const slot = await device.request.post("/api/agent/screenshots/presign").send({
      deviceId: device.deviceId,
      timeEntryId: entry.id,
      capturedAt: new Date().toISOString(),
      clientType: "desktop",
      clientVersion: "0.1.0",
    });
    const put = await device.request.put(slot.body.uploadURL).set("Content-Type", contentType).send(body);
    const { timeEntryScreenshots } = await import("../../shared/schema");
    const [stored] = await ownerDb.select().from(timeEntryScreenshots);
    const image = await user.agent
      .get(`/api/time-tracking/screenshots/${slot.body.screenshotId}/image`)
      .buffer(true);
    return { put, stored, image };
  }

  it("stores a JPEG as .jpg and serves image/jpeg", async () => {
    const { put, stored, image } = await uploadAs("image/jpeg", JPEG_8X8);
    expect(put.status).toBe(200);
    expect(stored.storageKey).toMatch(/\.jpg$/);
    expect(image.status).toBe(200);
    expect(image.headers["content-type"]).toBe("image/jpeg");
  });

  it("stores a PNG as .png and serves image/png", async () => {
    const { put, stored, image } = await uploadAs("image/png", PNG_1X1);
    expect(put.status).toBe(200);
    expect(stored.storageKey).toMatch(/\.png$/);
    expect(image.headers["content-type"]).toBe("image/png");
  });
});
