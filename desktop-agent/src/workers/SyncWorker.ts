/**
 * Sync worker — drains activity events and screenshot uploads to the server.
 *
 * Two drain loops running in the same cycle:
 *  1. Activity events  → POST /api/agent/events/batch
 *  2. Screenshots      → presign → PUT upload → confirm
 *
 * Exponential backoff: 5s → 10s → 20s → ... → 5 min max.
 * Offline-first: SQLite queue survives restarts (Phase 4.2).
 *
 * Phase 4.2
 */

import { ApiClient, PLAN_UPGRADE_REQUIRED } from "../lib/ApiClient";
import { SqliteQueue, type PendingScreenshot, type PendingTimerCommand } from "../lib/SqliteQueue";
import { AgentStore } from "../lib/AgentStore";
import { captureFailure } from "../lib/captureFailure";
import { timerCommandFailure } from "../lib/timerCommandFailure";
import fs from "fs";

const SYNC_INTERVAL_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const BASE_BACKOFF_MS = 5_000;
const BATCH_SIZE = 50;
const MAX_SCREENSHOT_ATTEMPTS = 5;
/** How long a capture waits after an outage or a pause. Longer than a cycle on purpose:
 *  one capture the host keeps failing on must leave every other cycle to the others. */
const UNAVAILABLE_RETRY_MS = 60_000;
/** The server allows 10 requests a minute per address under /api/agent/screenshots/; presign,
 *  upload and confirm each count, and a pass runs every 30 s. Four requests a pass is at most
 *  eight a minute, whatever fails (#426). A sent capture costs three, a slotted one two. */
const MAX_REQUESTS_PER_PASS = 4;
/** At most two captures ask for a slot in a pass, so a backlog of refused ones cannot use the whole budget. */
const MAX_PRESIGNS_PER_CYCLE = 2;
/** Longest wait for a capture the server said "not yet" about (a pause, a clock ahead). */
const MAX_WAIT_MS = 15 * 60_000;
/** A capture is removed after failing with server errors, unbroken, for this long. Counting
 *  tries gave up in minutes on a server that was only down for a night (#426). */
const SERVER_ERROR_WINDOW_MS = 72 * 60 * 60_000;

export class SyncWorker {
  private apiClient: ApiClient;
  private queue: SqliteQueue;
  private store: AgentStore;
  private timeout: ReturnType<typeof setTimeout> | null = null;
  /** One drain at a time: a second one would send the same pending command twice (#333). */
  private syncing = false;
  private syncAgain = false;
  private eventFailures = 0;
  private totalEventsSynced = 0;
  private totalScreenshotsSynced = 0;
  private lastWaitingLogged = 0;
  private onTimerCommandSynced: ((type: PendingTimerCommand["type"]) => void) | null = null;
  private onTimerStartRefused: ((message: string) => void) | null = null;

  constructor(apiClient: ApiClient, queue: SqliteQueue, store: AgentStore) {
    this.apiClient = apiClient;
    this.queue = queue;
    this.store = store;
  }

  /** Called after each timer command reaches the server (conflicts count as synced). */
  setOnTimerCommandSynced(cb: (type: PendingTimerCommand["type"]) => void): void {
    this.onTimerCommandSynced = cb;
  }

  /** Called when the server refuses a start, whatever the status (#400); the local Timer is already gone. */
  setOnTimerStartRefused(cb: (message: string) => void): void {
    this.onTimerStartRefused = cb;
  }

  private markSynced(cmd: PendingTimerCommand, resolvedEntryId?: string): void {
    this.queue.markTimerCommandSynced(cmd.clientCommandId, resolvedEntryId);
    this.onTimerCommandSynced?.(cmd.type);
  }

  start(): void {
    this.scheduleNext(5_000);
    console.log("[SyncWorker] Started (30s interval, SQLite-backed)");
  }

  stop(): void {
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = null;
    }
    console.log(
      `[SyncWorker] Stopped (events: ${this.totalEventsSynced}, screenshots: ${this.totalScreenshotsSynced})`
    );
  }

  private scheduleNext(delayMs: number): void {
    this.timeout = setTimeout(() => this.syncOnce(), delayMs);
  }

  /** Trigger an immediate sync cycle (e.g. right after a timer command is enqueued). */
  triggerSync(): void {
    if (this.syncing) {
      this.syncAgain = true;
      return;
    }
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = null;
    }
    this.scheduleNext(50);
  }

  private async syncOnce(): Promise<void> {
    this.syncing = true;
    try {
      await this.drainTimerCommands();
      await this.drainEvents();
      await this.drainScreenshots();
    } finally {
      this.syncing = false;
    }
    // A command enqueued during this cycle goes out now, not in 30 s.
    const again = this.syncAgain;
    this.syncAgain = false;
    this.scheduleNext(again ? 50 : SYNC_INTERVAL_MS);
  }

  // ─── Timer commands ───

  /**
   * FIFO drain of pending timer commands.
   * Breaks on any failure but a refused start (FIFO invariant — pause/stop cannot reach server before start).
   * Treats semantic conflicts (already paused, etc.) as success, except for a
   * start: any refused start is dropped with its local Timer and the drain goes on.
   * A command that never reached the server (network down, 502-504, a host
   * answering in the app's stead, token refresh included) stays queued for the
   * next cycle; a refused pause, resume or stop is marked failed (#333, #426).
   */
  private async drainTimerCommands(): Promise<void> {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const cmd = this.queue.getNextPendingTimerCommand();
      if (!cmd) break;

      // A non-start command with a local placeholder entryId means its preceding
      // start command failed. Cascade the failure and continue to the next command.
      if (cmd.type !== "start" && cmd.entryId?.startsWith("local-")) {
        this.queue.failTimerCommand(cmd.clientCommandId, "Preceding start command failed");
        continue;
      }

      try {
        if (cmd.type === "start") {
          const entry = await this.apiClient.startTimer(
            cmd.crmProjectId!,
            cmd.taskId ?? undefined,
            cmd.description ?? undefined,
            cmd.clientCommandId,
            cmd.mode,
          );
          // A sleeping host can answer 200 with a page; the clientCommandId makes the retry safe.
          if (!entry?.id) throw hostAnsweredNothing("timer start");
          if (cmd.entryId) this.store.startTaken(cmd.entryId);
          // Propagate real server ID to store + subsequent pending commands
          if (cmd.entryId && cmd.entryId !== entry.id) {
            this.store.updateActiveEntryId(cmd.entryId, entry.id);
          }
          // Seed elapsed from server's accumulated task history today so the UI
          // shows e.g. 30:00 instead of 0:00 when the user restarts a task mid-day.
          if (entry.taskAccumulatedToday) {
            this.store.applyTaskAccumulatedToday(entry.taskAccumulatedToday, entry.id);
          }
          this.markSynced(cmd, entry.id);
          console.log(`[SyncWorker] timer.start synced → serverEntryId=${entry.id} taskAccumulatedToday=${entry.taskAccumulatedToday ?? 0}s`);

        } else if (cmd.type === "pause") {
          await this.apiClient.pauseTimer(cmd.entryId!, cmd.effectiveAt);
          this.markSynced(cmd);
          console.log(`[SyncWorker] timer.pause synced — entry=${cmd.entryId}`);

        } else if (cmd.type === "resume") {
          await this.apiClient.resumeTimer(cmd.entryId!);
          this.markSynced(cmd);
          console.log(`[SyncWorker] timer.resume synced — entry=${cmd.entryId}`);

        } else if (cmd.type === "stop") {
          await this.apiClient.stopTimer(cmd.entryId!, cmd.effectiveAt);
          this.markSynced(cmd);
          console.log(`[SyncWorker] timer.stop synced — entry=${cmd.entryId}`);
        }
      } catch (error: any) {
        const msg: string = error.message ?? "";
        const failure = timerCommandFailure(error);
        // A refused start, "not found" included, is not recorded on the server (#400):
        // drop it and its local Timer, never retry. Commands queued behind it on its
        // placeholder fail in turn above.
        if (cmd.type === "start" && failure !== "retry") {
          if (cmd.entryId) this.store.discardTimer(cmd.entryId);
          this.queue.failTimerCommand(cmd.clientCommandId, msg);
          this.onTimerStartRefused?.(msg);
          console.warn(`[SyncWorker] timer.start refused: ${msg}`);
          continue;
        }
        // Semantic conflicts (entry already in desired state) → treat as success
        if (failure === "conflict") {
          this.markSynced(cmd);
          console.log(`[SyncWorker] timer.${cmd.type} conflict treated as success: ${msg}`);
          continue;
        }
        // Never reached the server — keep it queued and stop draining (FIFO invariant)
        if (failure === "retry") {
          console.log(`[SyncWorker] timer.${cmd.type} not sent, kept for retry (${this.queue.pendingTimerCommandCount()} queued): ${msg}`);
          break;
        }
        // Refused — mark failed and stop draining (FIFO invariant)
        this.queue.failTimerCommand(cmd.clientCommandId, msg);
        console.error(`[SyncWorker] timer.${cmd.type} sync failed: ${msg}`);
        break;
      }
    }
    this.queue.pruneTimerCommands();
  }

  // ─── Activity events ───

  private async drainEvents(): Promise<void> {
    const pending = this.queue.pendingCount();
    if (pending === 0) return;

    const { batchId, events } = this.queue.getNextBatch(BATCH_SIZE);
    if (events.length === 0) return;

    const deviceId = this.store.getDeviceId();
    if (!deviceId) {
      this.queue.releaseBatch(batchId);
      return;
    }

    try {
      const result = await this.apiClient.sendEventsBatch({
        deviceId,
        batchId,
        clientType: "electron",
        clientVersion: this.store.getClientVersion(),
        events: events.map((e) => ({
          type: e.eventType,
          timestamp: e.timestamp,
          data: JSON.parse(e.data || "{}"),
        })),
      });

      if (result.ok) {
        this.queue.markBatchSynced(batchId);
        this.eventFailures = 0;
        this.totalEventsSynced += result.accepted || events.length;
        console.log(
          `[SyncWorker] Events: ${events.length} synced (total: ${this.totalEventsSynced})`
        );
      } else {
        this.queue.releaseBatch(batchId);
      }
    } catch (error: any) {
      if (error?.code === PLAN_UPGRADE_REQUIRED) {
        // The Plan leaves activity capture out: the batch can never be accepted.
        this.queue.markBatchSynced(batchId);
        console.warn(`[SyncWorker] Events: ${events.length} dropped — ${error.message}`);
        return;
      }
      this.queue.releaseBatch(batchId);
      this.eventFailures++;
      console.error(`[SyncWorker] Event sync failed: ${error.message}`);
    }
  }

  // ─── Screenshots ───

  /**
   * One pass over the ready captures, newest first (the server only takes
   * captures for a running Timer, so a backlog must not hold up the live one).
   * A capture that can never be sent is removed and the pass goes on; one send
   * ends the pass, as does an outage or a failure to retry later. A server error
   * keeps its capture for a later pass and moves on; the pass ends when MAX_REQUESTS_PER_PASS is spent (#426).
   */
  private async drainScreenshots(): Promise<void> {
    const ready = this.queue.getReadyScreenshots();
    if (ready.length === 0) {
      this.lastWaitingLogged = 0;
      return;
    }
    const pass: ScreenshotPass = { removed: new Set(), skipped: new Set(), reasons: new Map(), metas: new Map(), presigns: 0, requests: 0, serverErrors: 0, lastServerError: "" };
    try {
      for (const capture of ready) {
        if (pass.removed.has(capture.id) || pass.skipped.has(capture.id)) continue;
        const outcome = await this.drainCapture(capture, pass);
        if (outcome === "stop") break;
      }
    } finally {
      if (pass.serverErrors > 0) {
        console.log(`[SyncWorker] Captures kept for retry after a server error: ${pass.serverErrors} (${pass.lastServerError})`);
      }
      // Removed here, by id on the live queue: captures enqueued while a send was awaited stay.
      this.queue.removeScreenshots(pass.removed);
      for (const [reason, count] of pass.reasons) {
        console.log(`[SyncWorker] Captures removed from the queue: ${count} (${reason})`);
      }
      this.logWaitingCaptures(ready, pass);
    }
  }

  /** "next": this capture is dealt with, look at the next one. "stop": end the pass. */
  private async drainCapture(capture: PendingScreenshot, pass: ScreenshotPass): Promise<"next" | "stop"> {
    const meta = this.captureMeta(capture, pass);
    if (!meta) {
      this.dropCapture(pass, capture.id, "unreadable");
      return "next";
    }

    const entry = this.queue.resolveEntryId(meta.timeEntryId);
    if (entry.status === "waiting") return "next";
    if (entry.status === "lost") {
      this.dropCapture(pass, capture.id, "its Timer's real id is unknown");
      return "next";
    }
    if (capture.attemptCount >= MAX_SCREENSHOT_ATTEMPTS) {
      this.dropCapture(pass, capture.id, "too many failed attempts"); // the local file stays for display
      return "next";
    }
    // Checked before presigning, so the server gets no row for a capture that cannot be uploaded.
    if (await this.localFileGone(capture.filePath)) {
      this.dropCapture(pass, capture.id, "local file gone");
      return "next";
    }

    const deviceId = meta.deviceId ?? this.store.getDeviceId();
    if (!deviceId) {
      console.warn("[SyncWorker] Captures not sent: this device has no id yet");
      return "stop";
    }

    const hasSlot = Boolean(capture.screenshotId && capture.uploadURL);
    if (!hasSlot && pass.presigns >= MAX_PRESIGNS_PER_CYCLE) return "stop";
    if (pass.requests + (hasSlot ? 2 : 3) > MAX_REQUESTS_PER_PASS) return "stop";

    let stage: "presign" | "upload" = "upload";
    try {
      // Presign once per capture, not once per attempt (#239). The server also
      // refuses a second slot for the same capture; both sides matter, because
      // an older agent talks to a newer server and the reverse.
      let slot: { screenshotId: string; uploadURL: string };
      if (hasSlot) {
        slot = { screenshotId: capture.screenshotId!, uploadURL: capture.uploadURL! };
      } else {
        stage = "presign";
        pass.presigns++;
        pass.requests++;
        slot = await this.apiClient.presignScreenshot({
          deviceId,
          timeEntryId: entry.entryId,
          capturedAt: meta.capturedAt,
          clientType: "electron",
          clientVersion: meta.clientVersion ?? this.store.getClientVersion(),
          keyboardActivityPercent: meta.keyboardActivityPercent ?? null,
          mouseActivityPercent: meta.mouseActivityPercent ?? null,
          keyboardCount: meta.keyboardCount ?? null,
          mouseCount: meta.mouseCount ?? null,
        });
        // A sleeping host can answer 200 with a page, which the client reads as nothing.
        if (!slot?.screenshotId || !slot?.uploadURL) throw hostAnsweredNothing("presign");
        stage = "upload";
      }
      this.queue.recordScreenshotSlot(capture.id, slot.screenshotId, slot.uploadURL);

      // Upload binary (async to avoid blocking event loop)
      const imageBuffer = await fs.promises.readFile(capture.filePath);
      pass.requests++;
      await this.apiClient.uploadScreenshot(slot.uploadURL, imageBuffer);

      pass.requests++;
      const confirmed = await this.apiClient.confirmScreenshot({ screenshotId: slot.screenshotId, deviceId });
      if (confirmed?.ok !== true) throw hostAnsweredNothing("confirm");

      this.queue.markScreenshotSent(capture.id);
      // Keep local file so the Screenshots page can display it.
      // Old files (>30 days) are pruned by ScreenCaptureWorker.pruneOldScreenshots().
      this.totalScreenshotsSynced++;
      console.log(
        `[SyncWorker] Screenshot ${capture.id.slice(0, 8)} uploaded (total: ${this.totalScreenshotsSynced})`
      );
      return "stop";
    } catch (error: any) {
      if (error?.code === PLAN_UPGRADE_REQUIRED) {
        this.dropCapture(pass, capture.id, `not in the Plan: ${error.message}`);
        return "next";
      }
      const failure = captureFailure(error, stage === "presign");
      if (failure.kind === "refused") {
        this.dropCapturesOfEntry(pass, capture, entry.entryId, failure.reason);
        return "next";
      }
      if (failure.kind === "outside") {
        // Only this capture was taken outside the running time: its siblings are judged on their own (#426).
        if (failure.entryStatus !== "paused") {
          this.dropCapture(pass, capture.id, "taken outside its Time Entry's running time");
        } else {
          this.waitForCapture(pass, capture);
        }
        return "next";
      }
      if (failure.kind === "early") {
        // Dated ahead of the server's clock: later it will be accepted (#426).
        this.waitForCapture(pass, capture);
        return "next";
      }
      if (failure.kind === "paused") {
        // Its Timer runs again some day: wait, and let the other Timers' captures go on.
        const waiting = new Set([capture.id, ...this.slotlessCapturesOfEntry(pass, entry.entryId).map((c) => c.id)]);
        this.queue.postponeScreenshots(waiting, UNAVAILABLE_RETRY_MS, true);
        for (const id of waiting) pass.skipped.add(id);
        console.log(`[SyncWorker] ${waiting.size} capture(s) kept for retry: their Time Entry is paused`);
        return "next";
      }
      if (failure.kind === "unavailable") {
        this.queue.postponeScreenshots(new Set([capture.id]), UNAVAILABLE_RETRY_MS, false);
        console.log(`[SyncWorker] Capture not sent, kept for retry: ${error.message}`);
        return "stop";
      }
      if (failure.kind === "serverError") {
        // Judged on a fresh 5xx only: a capture whose server answers again after a long silence is sent (#426).
        if (capture.firstServerErrorAt !== undefined && Date.now() - capture.firstServerErrorAt > SERVER_ERROR_WINDOW_MS) {
          this.dropCapture(pass, capture.id, `failing with server errors for over ${SERVER_ERROR_WINDOW_MS / 3_600_000} hours`);
          return "next";
        }
        const backoff = Math.min(BASE_BACKOFF_MS * Math.pow(2, capture.serverErrorCount ?? 0), MAX_BACKOFF_MS);
        this.queue.postponeAfterServerError(capture.id, backoff);
        pass.skipped.add(capture.id);
        pass.serverErrors++;
        pass.lastServerError = error.message;
        return "next";
      }
      const backoff = Math.min(
        BASE_BACKOFF_MS * Math.pow(2, capture.attemptCount),
        MAX_BACKOFF_MS
      );
      this.queue.failScreenshot(capture.id, backoff);
      console.error(`[SyncWorker] Screenshot upload failed (attempt ${capture.attemptCount + 1}): ${error.message}`);
      return "stop";
    }
  }

  /** The server said "not yet": wait longer each time, so a few such captures do not use every pass's presigns (#426). */
  private waitForCapture(pass: ScreenshotPass, capture: PendingScreenshot): void {
    const delay = Math.min(UNAVAILABLE_RETRY_MS * Math.pow(2, capture.waitCount ?? 0), MAX_WAIT_MS);
    this.queue.postponeWaiting(capture.id, delay);
    pass.skipped.add(capture.id);
  }

  private captureMeta(capture: PendingScreenshot, pass: ScreenshotPass): CaptureMeta | null {
    if (pass.metas.has(capture.id)) return pass.metas.get(capture.id)!;
    let meta: CaptureMeta | null = null;
    try {
      const parsed = JSON.parse(capture.metaJson);
      if (typeof parsed?.timeEntryId === "string") meta = parsed as CaptureMeta;
    } catch {
      meta = null;
    }
    pass.metas.set(capture.id, meta);
    return meta;
  }

  /** Only a file that is not there: a locked or unreadable one may be read later. */
  private async localFileGone(filePath: string): Promise<boolean> {
    try {
      await fs.promises.access(filePath);
      return false;
    } catch (error: any) {
      return error?.code === "ENOENT";
    }
  }

  private dropCapture(pass: ScreenshotPass, id: string, reason: string): void {
    pass.removed.add(id);
    pass.reasons.set(reason, (pass.reasons.get(reason) ?? 0) + 1);
  }

  /**
   * The server refused the Time Entry for good: a stopped one never runs again,
   * so none of its captures can be taken. Those that already hold a slot stay,
   * because the upload route does not check the Time Entry.
   */
  private dropCapturesOfEntry(pass: ScreenshotPass, refused: PendingScreenshot, entryId: string, reason: string): void {
    this.dropCapture(pass, refused.id, reason);
    for (const other of this.slotlessCapturesOfEntry(pass, entryId)) this.dropCapture(pass, other.id, reason);
  }

  /** Queued captures of this Time Entry that hold no slot yet, ready or not (a slot holder can still upload). */
  private slotlessCapturesOfEntry(pass: ScreenshotPass, entryId: string): PendingScreenshot[] {
    return this.queue.getAllScreenshots().filter((other) => {
      if (pass.removed.has(other.id) || (other.screenshotId && other.uploadURL)) return false;
      const meta = this.captureMeta(other, pass);
      if (!meta) return false;
      const entry = this.queue.resolveEntryId(meta.timeEntryId);
      return entry.status === "known" && entry.entryId === entryId;
    });
  }

  /** Logged when the count changes, so an outage does not write a line every cycle. */
  private logWaitingCaptures(ready: PendingScreenshot[], pass: ScreenshotPass): void {
    let waiting = 0;
    if (this.queue.pendingTimerCommandCount() > 0) {
      for (const capture of ready) {
        if (pass.removed.has(capture.id)) continue;
        const meta = this.captureMeta(capture, pass);
        if (meta && this.queue.resolveEntryId(meta.timeEntryId).status === "waiting") waiting++;
      }
    }
    if (waiting > 0 && waiting !== this.lastWaitingLogged) {
      console.log(`[SyncWorker] ${waiting} capture(s) waiting for their Timer to reach the server`);
    }
    this.lastWaitingLogged = waiting;
  }
}

interface CaptureMeta {
  timeEntryId: string;
  capturedAt: string;
  deviceId?: string;
  clientVersion?: string;
  keyboardActivityPercent?: number | null;
  mouseActivityPercent?: number | null;
  keyboardCount?: number | null;
  mouseCount?: number | null;
}

/** What one drain of the screenshot queue has seen and decided so far. */
interface ScreenshotPass {
  removed: Set<string>;
  /** Postponed during this pass: the ready list still holds them. */
  skipped: Set<string>;
  reasons: Map<string, number>;
  metas: Map<string, CaptureMeta | null>;
  presigns: number;
  /** Requests sent to /api/agent/screenshots/ so far (presign, upload, confirm). */
  requests: number;
  /** Server-error outcomes so far, and the last one's message (#426). */
  serverErrors: number;
  lastServerError: string;
}

/** The host answered 200 without the answer: it is not the app that replied, so the capture or command may be tried again. */
function hostAnsweredNothing(step: string): Error {
  return Object.assign(new Error(`The server did not answer the ${step}`), { temporary: true });
}
