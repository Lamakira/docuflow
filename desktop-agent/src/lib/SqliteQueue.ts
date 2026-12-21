/**
 * Persistent JSON-file queue for activity event batches and screenshot uploads.
 *
 * Replaces the original better-sqlite3 implementation to eliminate native
 * module packaging issues in Electron Forge + webpack + asar builds.
 *
 * Data is stored as JSON in `agent-queue.json` inside the userData directory.
 * Writes use atomic rename (write → temp file, rename → target) to prevent
 * corruption on crash.
 *
 * Phase 4.2 (revised)
 */

import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { isLocalEntryId } from "./simultaneousTimers";

export interface QueuedEvent {
  id: number;
  batchId: string | null;
  eventType: string;
  timestamp: string;
  data: string; // JSON string
  createdAt: string;
  syncedAt: string | null;
}

export interface PendingScreenshot {
  id: string;
  filePath: string;
  metaJson: string; // { timeEntryId, userId, capturedAt, crmProjectId }
  nextRetryAt: number; // epoch ms
  attemptCount: number;
  createdAt: number; // epoch ms
  /** Server errors (5xx) in an unbroken run, and when the run began (#426). Absent on entries queued by an older build. */
  serverErrorCount?: number;
  firstServerErrorAt?: number; // epoch ms
  /** Times the server said "not yet" (a pause, a clock ahead): the wait grows with it (#426). */
  waitCount?: number;
  /** The slot the server gave this capture, kept so a retry re-uploads into it
   *  rather than asking for another one (#239). Absent until the first
   *  successful presign, and on entries queued by an older build. */
  screenshotId?: string;
  uploadURL?: string;
}

export interface PendingTimerCommand {
  clientCommandId: string;  // UUID — idempotency key sent to server
  type: "start" | "pause" | "resume" | "stop";
  /** Local placeholder "local-{uuid}" for starts; real server entry ID for pause/resume/stop.
   *  Updated to the real server ID by markTimerCommandSynced() once start syncs. */
  entryId: string | null;
  /** When the command took effect (ISO). Pauses and stops are dated when the Member left (#333); absent means at receipt. */
  effectiveAt?: string | null;
  crmProjectId?: string;
  taskId?: string | null;
  description?: string | null;
  /** Starts only (#400): `add` keeps the User's other Timers; absent or `switch` stops them. */
  mode?: "add" | "switch";
  /** Starts only: the server id the placeholder became. Absent until the start syncs, and on queues written by an older build. */
  resolvedEntryId?: string | null;
  createdAt: number;        // epoch ms — sort key for FIFO ordering
  syncedAt: number | null;  // epoch ms — null = not yet synced
  failedAt: number | null;  // epoch ms — null = not failed
  errorMessage: string | null;
}

interface QueueData {
  nextEventId: number;
  events: QueuedEvent[];
  screenshots: PendingScreenshot[];
  timerCommands: PendingTimerCommand[];
}

/** What a capture's Time Entry id stands for: usable now, still to come, or never coming. */
export type EntryIdResolution =
  | { status: "known"; entryId: string }
  | { status: "waiting" }
  | { status: "lost" };

function emptyData(): QueueData {
  return { nextEventId: 1, events: [], screenshots: [], timerCommands: [] };
}

export class SqliteQueue {
  private data: QueueData;
  private filePath: string;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTimerCommandSyncedMonoValue: number | null = null;

  constructor(userDataPath: string) {
    this.filePath = path.join(userDataPath, "agent-queue.json");
    this.data = this.loadFromDisk();
    console.log(`[Queue] Opened at ${this.filePath}`);
  }

  // ─── Disk I/O ───

  private loadFromDisk(): QueueData {
    try {
      if (!fs.existsSync(this.filePath)) return emptyData();
      const raw = fs.readFileSync(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<QueueData>;
      return {
        nextEventId: parsed.nextEventId ?? 1,
        events: parsed.events ?? [],
        screenshots: parsed.screenshots ?? [],
        timerCommands: parsed.timerCommands ?? [],
      };
    } catch (err) {
      console.warn("[Queue] Failed to load, starting fresh:", (err as Error).message);
      return emptyData();
    }
  }

  /** Atomic write: write to temp file then rename */
  private saveToDisk(): void {
    try {
      const tmp = this.filePath + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.data), "utf-8");
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      console.error("[Queue] Save failed:", (err as Error).message);
    }
  }

  /** Debounced save — coalesces rapid writes into a single disk flush */
  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveToDisk();
    }, 100);
  }

  /** Force immediate save (used before close) */
  private flushSave(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveToDisk();
  }

  // ═══════════════════════════════════════
  // Activity Events
  // ═══════════════════════════════════════

  enqueue(eventType: string, timestamp: Date, data: Record<string, unknown> = {}): void {
    const event: QueuedEvent = {
      id: this.data.nextEventId++,
      batchId: null,
      eventType,
      timestamp: timestamp.toISOString(),
      data: JSON.stringify(data),
      createdAt: new Date().toISOString(),
      syncedAt: null,
    };
    this.data.events.push(event);
    this.scheduleSave();
    console.log(`[Queue] Enqueue: ${eventType} (pending: ${this.pendingCount()})`);
  }

  getNextBatch(limit = 50): { batchId: string; events: QueuedEvent[] } {
    const batchId = randomUUID();
    const pending = this.data.events.filter(
      (e) => e.syncedAt === null && e.batchId === null
    );
    const batch = pending.slice(0, limit);

    for (const event of batch) {
      event.batchId = batchId;
    }

    if (batch.length > 0) {
      this.scheduleSave();
    }

    return { batchId, events: batch };
  }

  markBatchSynced(batchId: string): void {
    const now = new Date().toISOString();
    for (const event of this.data.events) {
      if (event.batchId === batchId) {
        event.syncedAt = now;
      }
    }
    // Prune old synced rows (older than 7 days)
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    this.data.events = this.data.events.filter(
      (e) => e.syncedAt === null || e.syncedAt > sevenDaysAgo
    );
    this.scheduleSave();
    console.log(`[Queue] Batch ${batchId.slice(0, 8)} synced`);
  }

  releaseBatch(batchId: string): void {
    for (const event of this.data.events) {
      if (event.batchId === batchId) {
        event.batchId = null;
      }
    }
    this.scheduleSave();
  }

  pendingCount(): number {
    return this.data.events.filter((e) => e.syncedAt === null).length;
  }

  // ═══════════════════════════════════════
  // Pending Screenshots
  // ═══════════════════════════════════════

  enqueueScreenshot(filePath: string, meta: Record<string, unknown>): string {
    const id = randomUUID();
    const entry: PendingScreenshot = {
      id,
      filePath,
      metaJson: JSON.stringify(meta),
      nextRetryAt: 0,
      attemptCount: 0,
      createdAt: Date.now(),
    };
    this.data.screenshots.push(entry);
    this.scheduleSave();
    console.log(`[Queue] Screenshot enqueued: ${id.slice(0, 8)}`);
    return id;
  }

  /**
   * Captures due for a try, newest first: the server only takes captures for a
   * running Timer, so a backlog must not hold up the live Timer's captures.
   */
  getReadyScreenshots(nowMs = Date.now()): PendingScreenshot[] {
    return this.data.screenshots
      .filter((s) => s.nextRetryAt <= nowMs)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Every queued capture, ready or not (a snapshot: removing from it does not touch the queue). */
  getAllScreenshots(): PendingScreenshot[] {
    return this.data.screenshots.slice();
  }

  /**
   * The server id a capture's Time Entry id stands for. A placeholder is
   * waiting while its start is queued, and lost when the start was refused or
   * never recorded (queues from before #421 did not keep the real id).
   */
  resolveEntryId(entryId: string): EntryIdResolution {
    if (!isLocalEntryId(entryId)) return { status: "known", entryId };
    const start = this.data.timerCommands.find((c) => c.type === "start" && c.entryId === entryId);
    if (start && start.syncedAt === null && start.failedAt === null) return { status: "waiting" };
    if (start?.syncedAt != null && start.resolvedEntryId) return { status: "known", entryId: start.resolvedEntryId };
    return { status: "lost" };
  }

  /**
   * Try these captures again later without counting it against them: the failure was not theirs.
   * `answered`: the server answered about the capture (a pause, a refusal), which ends a run of
   * server errors; an outage says nothing about it and leaves the run alone (#426).
   */
  postponeScreenshots(ids: ReadonlySet<string>, delayMs: number, answered: boolean): void {
    if (ids.size === 0) return;
    const at = Date.now() + delayMs;
    for (const s of this.data.screenshots) {
      if (!ids.has(s.id)) continue;
      s.nextRetryAt = at;
      if (answered) {
        delete s.serverErrorCount;
        delete s.firstServerErrorAt;
      }
    }
    this.scheduleSave();
  }

  /** The server said "not yet" about this capture: wait `delayMs`, and count it so the next wait is longer (#426). */
  postponeWaiting(id: string, delayMs: number): void {
    const entry = this.data.screenshots.find((s) => s.id === id);
    if (!entry) return;
    entry.waitCount = (entry.waitCount ?? 0) + 1;
    entry.nextRetryAt = Date.now() + delayMs;
    delete entry.serverErrorCount;
    delete entry.firstServerErrorAt;
    this.scheduleSave();
  }

  /** A server error says nothing about the capture: retry later, without counting an attempt (#426). */
  postponeAfterServerError(id: string, backoffMs: number): void {
    const entry = this.data.screenshots.find((s) => s.id === id);
    if (!entry) return;
    entry.serverErrorCount = (entry.serverErrorCount ?? 0) + 1;
    entry.firstServerErrorAt ??= Date.now();
    entry.nextRetryAt = Date.now() + backoffMs;
    this.scheduleSave();
  }

  /** Drop many captures in one pass and one save. Local files stay: the Screenshots page shows them. */
  removeScreenshots(ids: ReadonlySet<string>): void {
    if (ids.size === 0) return;
    this.data.screenshots = this.data.screenshots.filter((s) => !ids.has(s.id));
    this.scheduleSave();
  }

  /** Remember the slot a presign returned, so retries stop asking for new ones. */
  recordScreenshotSlot(id: string, screenshotId: string, uploadURL: string): void {
    const entry = this.data.screenshots.find((s) => s.id === id);
    if (!entry) return;
    entry.screenshotId = screenshotId;
    entry.uploadURL = uploadURL;
    this.scheduleSave();
  }

  markScreenshotSent(id: string): void {
    this.data.screenshots = this.data.screenshots.filter((s) => s.id !== id);
    this.scheduleSave();
    console.log(`[Queue] Screenshot ${id.slice(0, 8)} sent`);
  }

  failScreenshot(id: string, backoffMs: number): void {
    const entry = this.data.screenshots.find((s) => s.id === id);
    if (entry) {
      entry.attemptCount += 1;
      delete entry.serverErrorCount;
      delete entry.firstServerErrorAt;
      entry.nextRetryAt = Date.now() + backoffMs;
      this.scheduleSave();
    }
  }

  pendingScreenshotCount(): number {
    return this.data.screenshots.length;
  }

  cleanup(): void {
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    this.data.screenshots = this.data.screenshots.filter(
      (s) => s.createdAt >= sevenDaysAgo
    );
    this.scheduleSave();
  }

  // ═══════════════════════════════════════
  // Timer Commands (offline-first)
  // ═══════════════════════════════════════

  /** Enqueue a timer command for background server sync. */
  enqueueTimerCommand(
    cmd: Omit<PendingTimerCommand, "createdAt" | "syncedAt" | "failedAt" | "errorMessage">
  ): void {
    const entry: PendingTimerCommand = {
      ...cmd,
      createdAt: Date.now(),
      syncedAt: null,
      failedAt: null,
      errorMessage: null,
    };
    this.data.timerCommands.push(entry);
    this.scheduleSave();
    console.log(`[Queue] TimerCommand enqueue: ${cmd.type} clientCommandId=${cmd.clientCommandId.slice(0, 8)}`);
  }

  /** All pending (not synced, not failed) timer commands in FIFO order. */
  getPendingTimerCommands(): PendingTimerCommand[] {
    return this.data.timerCommands
      .filter((c) => c.syncedAt === null && c.failedAt === null)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** The next timer command to sync (oldest pending). */
  getNextPendingTimerCommand(): PendingTimerCommand | null {
    return this.getPendingTimerCommands()[0] ?? null;
  }

  /**
   * Mark a command as synced.
   * If `resolvedEntryId` is provided (start command resolved a local placeholder),
   * update the entryId on all subsequent pending commands that reference the old placeholder.
   */
  markTimerCommandSynced(clientCommandId: string, resolvedEntryId?: string): void {
    const cmd = this.data.timerCommands.find((c) => c.clientCommandId === clientCommandId);
    if (!cmd) return;

    const oldEntryId = cmd.entryId;
    cmd.syncedAt = Date.now();
    if (resolvedEntryId) cmd.resolvedEntryId = resolvedEntryId;
    this.lastTimerCommandSyncedMonoValue = performance.now();

    // Propagate real server entry ID to subsequent commands that had the local placeholder
    if (resolvedEntryId && oldEntryId && oldEntryId !== resolvedEntryId) {
      for (const c of this.data.timerCommands) {
        if (c.syncedAt === null && c.failedAt === null && c.entryId === oldEntryId) {
          c.entryId = resolvedEntryId;
        }
      }
    }

    this.scheduleSave();
    console.log(`[Queue] TimerCommand synced: ${clientCommandId.slice(0, 8)}${resolvedEntryId ? ` → ${resolvedEntryId.slice(0, 8)}` : ""}`);
  }

  /** Mark a command as permanently failed. */
  failTimerCommand(clientCommandId: string, errorMessage: string): void {
    const cmd = this.data.timerCommands.find((c) => c.clientCommandId === clientCommandId);
    if (cmd) {
      cmd.failedAt = Date.now();
      cmd.errorMessage = errorMessage;
      this.scheduleSave();
    }
    console.error(`[Queue] TimerCommand failed: ${clientCommandId.slice(0, 8)} — ${errorMessage}`);
  }

  /** Number of pending (not synced, not failed) timer commands. */
  pendingTimerCommandCount(): number {
    return this.data.timerCommands.filter((c) => c.syncedAt === null && c.failedAt === null).length;
  }

  /** performance.now() of the last timer command synced in this process, null before any. Monotonic, not persisted. */
  lastTimerCommandSyncedMono(): number | null {
    return this.lastTimerCommandSyncedMonoValue;
  }

  /**
   * Derive the user's intended timer state from the last unsynced command
   * (for one entry when `entryId` is given).
   * Used to restore timer state on app restart without counting offline gaps.
   */
  getTimerIntent(entryId?: string): "running" | "paused" | "stopped" {
    const pending = this.getPendingTimerCommands().filter((c) => entryId === undefined || c.entryId === entryId);
    if (pending.length === 0) return "stopped";
    const last = pending[pending.length - 1];
    if (last.type === "start" || last.type === "resume") return "running";
    if (last.type === "pause") return "paused";
    return "stopped"; // stop
  }

  /** Remove synced timer commands older than 7 days and all failed commands older than 1 day. */
  pruneTimerCommands(): void {
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
    this.data.timerCommands = this.data.timerCommands.filter((c) => {
      if (c.syncedAt !== null) return c.syncedAt > sevenDaysAgo;
      if (c.failedAt !== null) return c.failedAt > oneDayAgo;
      return true; // pending — always keep
    });
    this.scheduleSave();
  }

  close(): void {
    this.flushSave();
    console.log("[Queue] Closed");
  }
}
