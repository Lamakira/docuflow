/**
 * The Erasure Journal (ADR-0015, #68): what left storage, when and why.
 * Identifiers, a date and a reason, never the erased content.
 *
 * The journal lives in the database, and a database restore rolls it back with
 * everything else: the rows come back naming objects that are gone. So each
 * entry is also copied to object storage, where a restore does not reach, and
 * `scripts/erasure-journal-replay.ts` reads the copies back after one.
 */

import { randomUUID } from "crypto";
import { asc, inArray, isNull } from "drizzle-orm";
import { erasureJournal } from "@shared/schema";
import { config } from "./config";
import { db } from "./db";
import { parseObjectPath, storagePort } from "./objectStorage";
import type { StoragePort, StoredObjectRef } from "./storagePort";

/** One entry as its copy in storage holds it. */
export interface ErasureJournalCopy {
  id: string;
  workspaceId: string | null;
  resourceType: string;
  resourceId: string | null;
  storageKey: string;
  reason: string;
  erasedAt: string;
}

export interface NewErasure {
  workspaceId: string | null;
  resourceType: string;
  resourceId: string | null;
  storageKey: string;
  reason: string;
  erasedAt: Date;
}

type Inserter = Pick<typeof db, "insert">;

/** Records one erasure. Pass the transaction that also forgets the object's key. */
export async function recordErasure(entry: NewErasure, executor: Inserter = db): Promise<void> {
  await executor.insert(erasureJournal).values(entry);
}

/** Where the copies are kept, under the private directory and outside every Workspace prefix. */
const COPY_DIRECTORY = "system/erasure-journal";
const COPY_BATCH = 1000;

function copyDirectory(): StoredObjectRef {
  const privateDir = config.objectStorage.privateDir.replace(/\/+$/, "");
  return parseObjectPath(`${privateDir}/${COPY_DIRECTORY}/`);
}

/**
 * Writes every entry not yet copied as one object of JSON lines, then marks
 * them copied. The marks commit only once the object is written; a crash in
 * between leaves the same entries in two objects, which readers fold by id.
 */
export async function copyErasureJournalToStorage(
  options: { now?: Date; storage?: StoragePort; database?: Pick<typeof db, "transaction"> } = {}
): Promise<number> {
  const storage = options.storage ?? storagePort;
  const now = options.now ?? new Date();
  const database = options.database ?? db;
  let copied = 0;
  for (;;) {
    const written = await database.transaction(async (tx) => {
      const entries = await tx
        .select()
        .from(erasureJournal)
        .where(isNull(erasureJournal.copiedAt))
        .orderBy(asc(erasureJournal.erasedAt), asc(erasureJournal.id))
        .limit(COPY_BATCH)
        .for("update", { skipLocked: true });
      if (entries.length === 0) return 0;

      const lines = entries.map((entry) =>
        JSON.stringify({
          id: entry.id,
          workspaceId: entry.workspaceId,
          resourceType: entry.resourceType,
          resourceId: entry.resourceId,
          storageKey: entry.storageKey,
          reason: entry.reason,
          erasedAt: entry.erasedAt.toISOString(),
        } satisfies ErasureJournalCopy)
      );
      const directory = copyDirectory();
      const stamp = now.toISOString().replace(/[:.]/g, "-");
      await storage.writeBytes(
        { bucketName: directory.bucketName, objectName: `${directory.objectName}${stamp}-${randomUUID()}.jsonl` },
        Buffer.from(`${lines.join("\n")}\n`, "utf8"),
        { contentType: "application/x-ndjson" }
      );
      await tx
        .update(erasureJournal)
        .set({ copiedAt: now })
        .where(inArray(erasureJournal.id, entries.map((entry) => entry.id)));
      return entries.length;
    });
    copied += written;
    if (written < COPY_BATCH) return copied;
  }
}

/** Every entry the copies in storage hold, once each, oldest first. */
export async function readErasureJournalCopies(
  options: { storage?: StoragePort } = {}
): Promise<ErasureJournalCopy[]> {
  const storage = options.storage ?? storagePort;
  const directory = copyDirectory();
  const objects = await storage.list({ bucketName: directory.bucketName, prefix: directory.objectName });
  const byId = new Map<string, ErasureJournalCopy>();
  for (const { objectName } of objects.sort((a, b) => a.objectName.localeCompare(b.objectName))) {
    if (!objectName.endsWith(".jsonl")) continue;
    const text = (await storage.readBytes({ bucketName: directory.bucketName, objectName })).toString("utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line) as ErasureJournalCopy;
      if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
  }
  return Array.from(byId.values()).sort(
    (a, b) => a.erasedAt.localeCompare(b.erasedAt) || a.id.localeCompare(b.id)
  );
}
