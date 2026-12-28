/**
 * Heartbeat worker — sends periodic heartbeats to the server.
 *
 * One a minute while a Timer runs or someone is at the computer (a web-started Timer
 * and the Device's Online status depend on it), and every 30 minutes otherwise.
 * Includes deviceId, active time entry, and client info.
 *
 * Phase 3 MVP
 */

import type { ApiClient, ServerTimerSummary } from "../lib/ApiClient";
import type { AgentStore } from "../lib/AgentStore";
import { heartbeatTimeEntryId } from "../lib/systemAway";
import { heartbeatTimeEntryIds } from "../lib/simultaneousTimers";
import { PROTOCOL_BELOW_MINIMUM } from "../lib/agentProtocol";
const HEARTBEAT_INTERVAL_MS = 60_000;
const IDLE_HEARTBEAT_INTERVAL_MS = 30 * 60_000;

type TimerSyncCallback = (
  /** Every active Timer, newest first (#400); one entry or none from a server before it. */
  timers: ServerTimerSummary[],
  /** When the heartbeat that carried this snapshot was sent (performance.now()). */
  requestedAtMono: number,
) => void;

/** The raw Tracking Policy from the heartbeat answer; main validates it. */
type PolicySyncCallback = (policy: unknown) => void;
/** The heartbeat failed, or answered without a Tracking Policy. */
type PolicyRefreshFailedCallback = (message: string) => void;

export class HeartbeatWorker {
  private apiClient: ApiClient;
  private store: AgentStore;
  private interval: ReturnType<typeof setInterval> | null = null;
  private initialTimeout: ReturnType<typeof setTimeout> | null = null;
  private onTimerSync: TimerSyncCallback | null;
  private onPolicySync: PolicySyncCallback | null;
  private onPolicyRefreshFailed: PolicyRefreshFailedCallback | null;
  private isAttended: () => boolean;
  private lastAttemptAt: number | null = null;

  constructor(
    apiClient: ApiClient,
    store: AgentStore,
    onTimerSync?: TimerSyncCallback,
    onPolicySync?: PolicySyncCallback,
    onPolicyRefreshFailed?: PolicyRefreshFailedCallback,
    /** Injected so this file needs no Electron; unknown means attended. */
    isAttended: () => boolean = () => true
  ) {
    this.apiClient = apiClient;
    this.store = store;
    this.onTimerSync = onTimerSync ?? null;
    this.onPolicySync = onPolicySync ?? null;
    this.onPolicyRefreshFailed = onPolicyRefreshFailed ?? null;
    this.isAttended = isAttended;
  }

  start(): void {
    if (this.interval) return;

    // Initial heartbeat after short delay
    this.initialTimeout = setTimeout(() => this.sendHeartbeat(), 2000);
    this.interval = setInterval(() => this.sendHeartbeat(), HEARTBEAT_INTERVAL_MS);
    console.log("[HeartbeatWorker] Started (60s interval)");
  }

  stop(): void {
    if (this.initialTimeout) {
      clearTimeout(this.initialTimeout);
      this.initialTimeout = null;
    }
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    console.log("[HeartbeatWorker] Stopped");
  }

  private async sendHeartbeat(): Promise<void> {
    try {
      const deviceId = this.store.getDeviceId();
      if (!deviceId) return;
      // An unattended agent with no Timer must not keep the production DB awake.
      // Running timers still need minute heartbeats for correct time accrual.
      const running = this.store.getTimers().some((timer) => timer.status === "running")
        || this.store.getTimerStatus() === "running";
      const now = Date.now();
      // Presence is read last: on GNOME it spawns a process.
      if (!running && this.lastAttemptAt !== null
        && now - this.lastAttemptAt < IDLE_HEARTBEAT_INTERVAL_MS
        && !this.isAttended()) return;
      // Failed attempts count too; an outage must not create an unattended retry storm.
      this.lastAttemptAt = now;

      const requestedAtMono = performance.now();
      const result = await this.apiClient.sendHeartbeat({
        deviceId,
        // #333: no accrual on the server while the Timer is paused here, whatever order commands and heartbeats arrive in.
        timeEntryId: heartbeatTimeEntryId(this.store.getTimerStatus(), this.store.getActiveEntryId()),
        // #400: every running Timer accrues; `timeEntryId` stays the latest for older servers.
        timeEntryIds: heartbeatTimeEntryIds(this.store.getTimers()),
        timestamp: new Date().toISOString(),
        clientType: "electron",
        clientVersion: this.store.getClientVersion(),
      });

      console.log(`[HeartbeatWorker] OK (server: ${result.serverTime})`);

      // Keep lastActivityAt fresh so orphan reconciliation after a crash is accurate
      this.store.touchActivity();

      // Propagate server's authoritative timer state for immediate resync
      if (this.onTimerSync && ("timers" in result || "timerSync" in result)) {
        const timers = Array.isArray(result.timers)
          ? result.timers
          : result.timerSync
            ? [result.timerSync]
            : [];
        this.onTimerSync(timers, requestedAtMono);
      }

      // Propagate full policy (screenshot + idle) so workers update without restart
      const policy = (result as any).screenshotPolicy;
      if (policy) {
        this.onPolicySync?.(policy);
      } else {
        this.onPolicyRefreshFailed?.("The heartbeat answer carried no Tracking Policy");
      }
    } catch (error: any) {
      console.error("[HeartbeatWorker] Failed:", error.message);
      // Refused for the protocol (#398): the server answered and the Timer keeps
      // running there, so a restart must not close the session at the refusal.
      if (error?.code === PROTOCOL_BELOW_MINIMUM) this.store.touchActivity();
      this.onPolicyRefreshFailed?.(error.message ?? "Heartbeat failed");
    }
  }
}
