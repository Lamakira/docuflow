import type { Express } from "express";
import { eq } from "drizzle-orm";
import { timeEntryScreenshots } from "../../shared/schema";
import { ownerDb, getOwnerPool } from "./db";
import { registerUser, type TestUser } from "./auth";
import { createCrmProject, createTask, startTimer } from "./fixtures";
import { bearer, loginDevice, PNG_1X1, type AgentDevice } from "./agent";

export interface TrackingUser {
  app: Express;
  user: TestUser;
  device: AgentDevice;
  entry: { id: string };
  crmProjectId: string;
}

/** A Member with a paired Device and a running Timer, ready to send captures. */
export async function trackingUser(app: Express): Promise<TrackingUser> {
  const user = await registerUser(app);
  const device = await loginDevice(app, user);
  const { crmProject } = await createCrmProject(user.agent, { status: "won_in_progress" });
  const task = await createTask(user.agent, crmProject.id);
  const entry = await startTimer(user.agent, crmProject.id, task.id);
  return { app, user, device, entry, crmProjectId: crmProject.id };
}

/**
 * One capture sent the way the desktop agent sends it: presign, upload, confirm.
 * Each capture goes out from its own address: the upload routes allow 10
 * requests a minute per address, which three captures would use up.
 */
export async function uploadCapture(
  from: Pick<TrackingUser, "app" | "device">,
  timeEntryId: string,
  capturedAt: string = new Date().toISOString(),
  image: Buffer = PNG_1X1
): Promise<string> {
  const { device } = from;
  const request = bearer(from.app, device.accessToken);
  const slot = await request.post("/api/agent/screenshots/presign").send({
    deviceId: device.deviceId,
    timeEntryId,
    capturedAt,
    clientType: "desktop",
    clientVersion: "0.1.0",
  });
  if (slot.status !== 200) throw new Error(`presign failed: ${slot.status} ${JSON.stringify(slot.body)}`);
  const put = await request.put(slot.body.uploadURL).set("Content-Type", "image/png").send(image);
  if (put.status !== 200) throw new Error(`upload failed: ${put.status} ${JSON.stringify(put.body)}`);
  const confirmed = await request
    .post("/api/agent/screenshots/confirm")
    .send({ screenshotId: slot.body.screenshotId, deviceId: device.deviceId });
  if (confirmed.status !== 200) throw new Error(`confirm failed: ${confirmed.status}`);
  return slot.body.screenshotId as string;
}

export async function captureRow(id: string) {
  const [row] = await ownerDb.select().from(timeEntryScreenshots).where(eq(timeEntryScreenshots.id, id));
  return row;
}

/** Where the fake bucket holds the object a row's `/objects/…` key names. */
export function bucketPathOf(storageKey: string): string {
  if (!storageKey.startsWith("/objects/")) throw new Error(`not an object key: ${storageKey}`);
  return `${process.env.PRIVATE_OBJECT_DIR!.slice(1)}/${storageKey.slice("/objects/".length)}`;
}

/** Moves a capture in time: the suites cannot wait months for an image to expire. */
export async function setCaptureTimes(
  id: string,
  times: { capturedAt?: Date; deletedAt?: Date | null }
): Promise<void> {
  await ownerDb.update(timeEntryScreenshots).set(times).where(eq(timeEntryScreenshots.id, id));
}

export interface PurgeQueueRow {
  storage_key: string;
  workspace_id: string;
  screenshot_id: string;
  reason: string;
  attempts: number;
  last_error: string | null;
  created_at: Date;
}

export async function purgeQueue(): Promise<PurgeQueueRow[]> {
  const { rows } = await getOwnerPool().query<PurgeQueueRow>(
    `SELECT storage_key, workspace_id, screenshot_id, reason, attempts, last_error, created_at
       FROM capture_image_purges ORDER BY created_at, storage_key`
  );
  return rows;
}

export interface JournalRow {
  id: string;
  resource_workspace_id: string | null;
  resource_type: string;
  resource_id: string | null;
  storage_key: string;
  reason: string;
  erased_at: Date;
  copied_at: Date | null;
}

export async function erasureJournalRows(): Promise<JournalRow[]> {
  const { rows } = await getOwnerPool().query<JournalRow>(
    `SELECT id, resource_workspace_id, resource_type, resource_id, storage_key, reason, erased_at, copied_at
       FROM erasure_journal ORDER BY erased_at, storage_key`
  );
  return rows;
}
