import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplitStoragePort } from "../../server/replitStorage";
import { startReplitAppStorageFake, type ReplitAppStorageFake } from "../fakes/replitAppStorage";
import { makeApp } from "../helpers/app";
import { registerAdmin } from "../helpers/auth";
import { bucketPathOf, captureRow, erasureJournalRows, purgeQueue, trackingUser, uploadCapture } from "../helpers/captures";
import { resetDb } from "../helpers/db";

/**
 * Deleting from Replit App Storage, through the real `@replit/object-storage`
 * client. In production every image the capture purge deleted was recorded as
 * failed: a capture has no `.acl.json` beside it, and Google answers "No such
 * object: …" for that second delete (#68).
 */
const DAY_MS = 86_400_000;
const ref = { bucketName: "replit-objstore-test", objectName: ".private/agent-screenshots/one" };
const path = `${ref.bucketName}/${ref.objectName}`;

let appStorage: ReplitAppStorageFake;

beforeEach(async () => {
  appStorage = await startReplitAppStorageFake();
});

afterEach(async () => {
  await appStorage.close();
  vi.restoreAllMocks();
});

describe("ReplitStoragePort.delete", () => {
  it("deletes an image that has no access policy beside it", async () => {
    appStorage.objects.set(path, "image");

    await new ReplitStoragePort().delete(ref);

    expect(Array.from(appStorage.objects.keys())).toEqual([]);
  });

  it("deletes the access policy with its object, and leaves the neighbours", async () => {
    appStorage.objects.set(path, "image");
    appStorage.objects.set(`${path}.acl.json`, "{}");
    appStorage.objects.set(`${path}-other`, "another image");

    await new ReplitStoragePort().delete(ref);

    expect(Array.from(appStorage.objects.keys())).toEqual([`${path}-other`]);
  });

  it("counts an object that is already gone as deleted, so a retry can finish", async () => {
    await expect(new ReplitStoragePort().delete(ref)).resolves.toBeUndefined();
  });

  it("still fails when storage refuses, and names the object", async () => {
    appStorage.objects.set(path, "image");
    appStorage.refuseDeletes(403, "Permission denied");

    await expect(new ReplitStoragePort().delete(ref)).rejects.toThrow(
      `delete(${ref.objectName}) failed — Permission denied`
    );
    expect(appStorage.objects.has(path)).toBe(true);
  });
});

describe("capture image purge on Replit App Storage", () => {
  beforeEach(async () => {
    await resetDb();
    process.env.CAPTURE_IMAGE_PURGE_FROM = new Date(Date.now() - 60 * DAY_MS).toISOString();
  });

  afterEach(() => {
    delete process.env.CAPTURE_IMAGE_PURGE_FROM;
  });

  async function purge() {
    const { runCaptureImagePurgePass } = await import("../../server/modules/activity/imagePurge");
    const storage = new ReplitStoragePort();
    // The journal's copy to storage is not what is tested, and the fake takes no upload.
    vi.spyOn(storage, "writeBytes").mockResolvedValue();
    return runCaptureImagePurgePass({ now: new Date(Date.now() + 8 * DAY_MS), storage });
  }

  async function deletedCapture() {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    const admin = await registerAdmin(app);
    const id = await uploadCapture(tracked, tracked.entry.id);
    const { storageKey } = await captureRow(id);
    expect((await admin.agent.delete(`/api/time-tracking/screenshots/${id}`).send({})).status).toBe(200);
    return { id, object: bucketPathOf(storageKey) };
  }

  it("removes a deleted capture's image, journals it and empties the queue", async () => {
    const { id, object } = await deletedCapture();
    appStorage.objects.set(object, "image");

    expect(await purge()).toMatchObject({ detached: 1, purged: 1, failed: 0 });

    expect(appStorage.objects.has(object)).toBe(false);
    expect(await purgeQueue()).toEqual([]);
    expect((await erasureJournalRows()).map((row) => row.resource_id)).toEqual([id]);
  });

  it("finishes an image an earlier pass deleted and recorded as failed", async () => {
    // The image is not in storage: this is the state production was left in.
    const { id } = await deletedCapture();

    expect(await purge()).toMatchObject({ purged: 1, failed: 0 });

    expect(await purgeQueue()).toEqual([]);
    expect((await erasureJournalRows()).map((row) => row.resource_id)).toEqual([id]);
  });
});
