/**
 * API client for communicating with the DocuFlow server.
 *
 * All requests target API_BASE (config.ts). No server URL is stored locally
 * or passed by the user — the API endpoint is baked in at build time and
 * can be overridden via DOCUFLOW_API_URL at runtime.
 *
 * Handles access token refresh, request retry with exponential backoff,
 * and proper error classification (network vs auth vs server).
 */

import { AgentStore } from "./AgentStore";
import { API_BASE } from "./config";
import { NETWORK_UNAVAILABLE } from "./timerCommandFailure";
import { captureContentType } from "./captureImage";
import {
  AGENT_PROTOCOL_HEADERS,
  PROTOCOL_BELOW_MINIMUM,
  protocolRefusal,
  type ProtocolListener,
} from "./agentProtocol";

/** The server's refusal code for an area the Workspace's Plan leaves out. */
export const PLAN_UPGRADE_REQUIRED = "plan_upgrade_required";

interface LoginResult {
  deviceId: string;
  deviceToken: string;
  accessToken: string;
  expiresAt: string;
  user: { id: string; email: string; firstName: string | null; lastName: string | null };
}

interface DeviceMeta {
  deviceName: string;
  os?: string;
  clientVersion?: string;
}

export interface TimeEntry {
  id: string;
  userId: string;
  crmProjectId: string;
  taskId?: string | null;
  description: string | null;
  startTime: string;
  endTime: string | null;
  status: "running" | "paused" | "stopped";
  duration: number;
  idleTime: number;
  lastActivityAt: string | null;
  // Enriched by /api/agent/timer/active
  projectName?: string | null;
  taskName?: string | null;
  // Returned by /api/agent/timer/start: total stopped duration for this task today (seconds).
  // Used to seed the elapsed display so Task A shows 30:00 when restarted, not 0:00.
  taskAccumulatedToday?: number;
}

/** One active Timer as the server lists it (heartbeat `timers`, GET /api/agent/timers). */
export interface ServerTimerSummary {
  entryId: string;
  status: string;
  duration: number;
  crmProjectId?: string | null;
  taskId?: string | null;
  lastActivityAt?: string | null;
  projectName?: string | null;
  taskName?: string | null;
  startTime?: string | null;
}

export interface CrmProjectSummary {
  id: string;
  name: string;
  status: string;
}

export interface TaskSummary {
  id: string;
  name: string;
  status: string;
  crmProjectId?: string;
  durationToday?: number;
}

/**
 * `{ temporary: true }` when the host, not the app, answered: it is overloaded
 * (429, 502-504), or asleep or deploying, which answers from an HTML page (404 or 5xx).
 */
function temporaryTag(status: number, jsonBody: boolean): { temporary?: true } {
  const host = status === 429 || status === 502 || status === 503 || status === 504;
  return host || (!jsonBody && (status === 404 || status >= 500)) ? { temporary: true } : {};
}

export class ApiClient {
  private store: AgentStore;
  private accessToken: string | null = null;
  private tokenExpiresAt: number = 0;
  /** Called when the server signals the device is revoked or permanently invalid. */
  private onRevoke: (() => void) | null;

  /** Told when the server refuses (or, on a heartbeat, accepts) this agent's protocol version (#398). */
  private protocol: ProtocolListener | null;

  constructor(
    store: AgentStore,
    onRevoke?: () => void,
    protocol?: ProtocolListener,
  ) {
    this.store = store;
    this.onRevoke = onRevoke ?? null;
    this.protocol = protocol ?? null;
  }

  // ─── Authentication ───

  /**
   * Poll the backend until it returns JSON, or until maxWaitMs elapses.
   * Handles Replit cold-start (sleeping server → 200 HTML wake page).
   *
   * Probe order:
   *   1. GET /api/auth/user — confirmed JSON on all deployed versions
   *      (returns null for unauthenticated requests, but is valid JSON)
   *   2. GET /api/ping  — dedicated readiness endpoint (new deployments)
   *
   * 4xx on BOTH probes = URL is wrong → fail immediately (no retry).
   * 200 HTML = server waking up → keep retrying.
   */
  async waitForBackend(
    onProgress?: (msg: string) => void,
    maxWaitMs = 60_000
  ): Promise<void> {
    const deadline = Date.now() + maxWaitMs;

    while (true) {
      const elapsed = Math.round((maxWaitMs - (deadline - Date.now())) / 1000);

      const probeResult = await this.probeBackend();
      console.log(`[ApiClient] probe: ${JSON.stringify(probeResult)}`);

      if (probeResult.ready) return; // ✅ server is up

      if (probeResult.permanentError) {
        throw new Error(probeResult.permanentError);
      }

      // Server not ready yet (cold-start HTML page or 5xx) — wait and retry
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          "Server did not respond after 60 seconds. " +
          "Please check your network connection and try again."
        );
      }
      onProgress?.(
        elapsed < 4 ? "Connecting to server…" : `Server is starting… (${elapsed}s)`
      );
      await new Promise(r => setTimeout(r, Math.min(3_000, remaining)));
    }
  }

  /** Single probe attempt against /api/auth/user then /api/ping. */
  private async probeBackend(): Promise<{
    ready: boolean;
    permanentError?: string;
  }> {
    const endpoints = [
      "/api/auth/user", // confirmed JSON on all deployed versions (returns null for unauthed)
      "/api/ping",      // dedicated readiness endpoint (new deployments only)
    ];

    let anyNon4xx = false; // tracks whether any probe got a server response (not dead URL)

    for (const path of endpoints) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8_000);
        try {
          const res = await fetch(`${API_BASE}${path}`, {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: controller.signal,
          });
          const ct = res.headers.get("content-type") ?? "";
          console.log(`[ApiClient] probe ${path}: status=${res.status} ct=${ct.split(";")[0]}`);

          if (res.ok && ct.includes("application/json")) {
            return { ready: true }; // ✅ server is up and this endpoint returns JSON
          }

          if (res.status < 400 || res.status >= 500) {
            // 200 HTML (cold-start wake page) or 5xx → server is reachable but not ready
            anyNon4xx = true;
          }
          // In all non-JSON cases: try the next endpoint
          continue;
        } finally {
          clearTimeout(timeoutId);
        }
      } catch {
        // Network error or timeout on this probe → try next
        continue;
      }
    }

    // All probes exhausted without a JSON response.
    if (!anyNon4xx) {
      // Every probe returned 4xx → URL is wrong (dead deployment, changed URL)
      return {
        ready: false,
        permanentError:
          "Server not found (URL may have changed). " +
          "Check your Replit project URL or create ~/.docuflow-url with the correct URL.",
      };
    }

    // Server is reachable but returning HTML — still starting up
    return { ready: false };
  }

  async completePairing(pairingCode: string, meta: DeviceMeta): Promise<LoginResult> {
    const res = await this.rawFetch(`${API_BASE}/api/agent/pairing/complete`, {
      method: "POST",
      body: JSON.stringify({ pairingCode, deviceMeta: meta }),
    });

    if (!res.ok) {
      const ct = res.headers.get("content-type") ?? "";
      if (!ct.includes("application/json")) {
        throw new Error(`Server error (HTTP ${res.status}). Check your network connection.`);
      }
      const data = await res.json().catch(() => ({ message: res.statusText }));
      throw new Error(data.message || "Pairing failed");
    }

    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("application/json")) {
      throw new Error(
        "Pairing API not available on this server. " +
        "Please pull the latest code and redeploy the DocuFlow server."
      );
    }
    const result: LoginResult = await res.json();
    this.accessToken = result.accessToken;
    this.tokenExpiresAt = new Date(result.expiresAt).getTime();
    return result;
  }

  // ─── Timer control ───

  async getActiveEntry(): Promise<TimeEntry | null> {
    return this.authenticatedRequest("/api/agent/timer/active", { method: "GET" });
  }

  async getProjects(): Promise<CrmProjectSummary[]> {
    const res = await this.authenticatedRequest("/api/agent/projects", { method: "GET" });
    return res?.data ?? [];
  }

  /** Captures deleted on the web since `since`. A server without the route (404) has none. */
  async getDeletedScreenshots(since: Date): Promise<{ id: string; capturedAt: string }[]> {
    try {
      const res = await this.authenticatedRequest(
        `/api/agent/screenshots/deleted?since=${encodeURIComponent(since.toISOString())}`,
        { method: "GET" }
      );
      return res?.data ?? [];
    } catch (err: any) {
      if (err?.status === 404) return [];
      throw err;
    }
  }

  async createProject(name: string): Promise<CrmProjectSummary> {
    return this.authenticatedRequest("/api/agent/projects", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
  }

  async getTasks(crmProjectId: string): Promise<TaskSummary[]> {
    const res = await this.authenticatedRequest(
      `/api/agent/tasks?crmProjectId=${encodeURIComponent(crmProjectId)}`,
      { method: "GET" }
    );
    return res?.data ?? [];
  }

  async createTask(crmProjectId: string, name: string): Promise<TaskSummary> {
    // Agent-authenticated endpoint (Bearer). The web `/api/tasks` route uses
    // cookie/session auth and returns 401 for the desktop agent.
    return this.authenticatedRequest("/api/agent/tasks", {
      method: "POST",
      body: JSON.stringify({ crmProjectId, name }),
    });
  }

  /** Mirrors web `GET /api/time-tracking/capabilities` — whether `taskId` is mandatory on timer start. */
  async getAgentCapabilities(): Promise<{ requiresTask: boolean }> {
    return this.authenticatedRequest("/api/agent/capabilities", { method: "GET" });
  }

  /** Every active Timer of the User, newest first (#400, ADR-0031). */
  async getTimers(): Promise<ServerTimerSummary[]> {
    const res = await this.authenticatedRequest("/api/agent/timers", { method: "GET" });
    return res?.data ?? [];
  }

  /**
   * `mode: "add"` keeps the User's other Timers; absent (or "switch") stops them.
   * A refused start (409 `{ code, message }`, or a 400, 403 or 404) is not recorded (#400).
   */
  async startTimer(
    crmProjectId: string,
    taskId?: string,
    description?: string,
    clientCommandId?: string,
    mode?: "add" | "switch",
  ): Promise<TimeEntry> {
    return this.authenticatedRequest("/api/agent/timer/start", {
      method: "POST",
      body: JSON.stringify({
        crmProjectId,
        taskId: taskId || null,
        description: description || null,
        deviceId: this.store.getDeviceId(),
        clientType: "desktop",
        clientVersion: this.store.getClientVersion(),
        ...(clientCommandId ? { clientCommandId } : {}),
        ...(mode ? { mode } : {}),
      }),
    });
  }

  async pauseTimer(entryId: string, effectiveAt?: string | null): Promise<TimeEntry> {
    return this.authenticatedRequest(`/api/agent/timer/${entryId}/pause`, {
      method: "POST",
      body: JSON.stringify({
        deviceId: this.store.getDeviceId(),
        clientType: "desktop",
        clientVersion: this.store.getClientVersion(),
        ...(effectiveAt ? { effectiveAt } : {}),
      }),
    });
  }

  async resumeTimer(entryId: string): Promise<TimeEntry> {
    return this.authenticatedRequest(`/api/agent/timer/${entryId}/resume`, {
      method: "POST",
      body: JSON.stringify({
        deviceId: this.store.getDeviceId(),
        clientType: "desktop",
        clientVersion: this.store.getClientVersion(),
      }),
    });
  }

  async stopTimer(entryId: string, effectiveAt?: string | null): Promise<TimeEntry> {
    return this.authenticatedRequest(`/api/agent/timer/${entryId}/stop`, {
      method: "POST",
      body: JSON.stringify({
        deviceId: this.store.getDeviceId(),
        clientType: "desktop",
        clientVersion: this.store.getClientVersion(),
        ...(effectiveAt ? { effectiveAt } : {}),
      }),
    });
  }

  /**
   * Worked Time today, running Timers included and counted once, with the
   * Simultaneous Time inside it (#400, ADR-0031).
   */
  async getWorkedToday(): Promise<{ total: number; simultaneous: number }> {
    // Use local midnight so "today" matches the user's clock, not the server's UTC timezone
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    const data = await this.authenticatedRequest(
      `/api/agent/worked-today?start=${encodeURIComponent(startOfDay.toISOString())}&end=${encodeURIComponent(endOfDay.toISOString())}&includeActive=1`,
      { method: "GET" }
    );
    return { total: data?.total ?? 0, simultaneous: data?.simultaneous ?? 0 };
  }

  async getWorkedPeriod(start: Date, end: Date): Promise<number> {
    const data = await this.authenticatedRequest(
      `/api/agent/worked-today?start=${encodeURIComponent(start.toISOString())}&end=${encodeURIComponent(end.toISOString())}`,
      { method: "GET" }
    );
    return data?.total ?? 0;
  }

  async getTodayBreakdown(): Promise<Array<{
    projectName: string;
    taskId: string | null;
    taskName: string | null;
    stoppedSeconds: number;
  }>> {
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    const data = await this.authenticatedRequest(
      `/api/agent/today-breakdown?start=${encodeURIComponent(startOfDay.toISOString())}&end=${encodeURIComponent(endOfDay.toISOString())}`,
      { method: "GET" }
    );
    return data?.rows ?? [];
  }

  // ─── Screenshots ───

  async presignScreenshot(data: {
    deviceId: string;
    timeEntryId: string;
    capturedAt: string;
    clientType: string;
    clientVersion: string;
    keyboardActivityPercent?: number | null;
    mouseActivityPercent?: number | null;
    keyboardCount?: number | null;
    mouseCount?: number | null;
  }): Promise<{ screenshotId: string; uploadURL: string; expiresAt: string }> {
    return this.authenticatedRequest("/api/agent/screenshots/presign", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /** Upload raw image binary to the upload endpoint (PUT, with auth for server-side uploads). */
  async uploadScreenshot(uploadURL: string, imageBuffer: Buffer): Promise<void> {
    // If the URL is relative (server-side upload endpoint), make it absolute
    const fullURL = uploadURL.startsWith("http") ? uploadURL : `${API_BASE}${uploadURL}`;

    // Server-side upload endpoint requires Bearer token
    const isServerUpload = !uploadURL.startsWith("http") || uploadURL.startsWith(API_BASE);
    const headers: Record<string, string> = { "Content-Type": captureContentType(imageBuffer) };
    if (isServerUpload) {
      // Never sent to a third-party presigned URL.
      Object.assign(headers, AGENT_PROTOCOL_HEADERS);
      await this.ensureAccessToken();
      headers["Authorization"] = `Bearer ${this.accessToken}`;
    }

    let res: Response;
    try {
      res = await fetch(fullURL, { method: "PUT", headers, body: imageBuffer as unknown as BodyInit });
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { code: NETWORK_UNAVAILABLE });
    }
    if (!res.ok) {
      const isJson = (res.headers.get("content-type") ?? "").includes("application/json");
      const body = await res.json().catch(() => ({ message: res.statusText }));
      throw Object.assign(new Error(`Screenshot upload failed: ${res.status} — ${body.message ?? res.statusText}`), {
        status: res.status,
        ...temporaryTag(res.status, isJson),
      });
    }
  }

  async confirmScreenshot(data: {
    screenshotId: string;
    deviceId: string;
  }): Promise<{ ok: boolean }> {
    return this.authenticatedRequest("/api/agent/screenshots/confirm", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  // ─── Heartbeat & Events ───

  async sendHeartbeat(data: Record<string, unknown>): Promise<{
    ok: boolean;
    serverTime: string;
    timerSync?: {
      entryId: string;
      status: string;
      duration: number;
      taskId?: string | null;
      lastActivityAt?: string | null;
      projectName?: string | null;
      taskName?: string | null;
      startTime?: string | null;
    } | null;
    /** Every active Timer, newest first (#400); absent from servers before it. */
    timers?: ServerTimerSummary[];
    screenshotPolicy?: unknown;
  }> {
    const res = await this.authenticatedRequest("/api/agent/heartbeat", {
      method: "POST",
      body: JSON.stringify(data),
    });
    // The heartbeat is a non-drain path: its success proves the server accepts this version (#398).
    this.protocol?.accepted();
    return res;
  }

  async sendEventsBatch(data: Record<string, unknown>): Promise<{ ok: boolean; accepted: number; duplicate?: boolean }> {
    return this.authenticatedRequest("/api/agent/events/batch", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  // ─── Internal ───

  private async authenticatedRequest(path: string, init: RequestInit): Promise<any> {
    await this.ensureAccessToken();

    const res = await this.rawFetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        ...((init.headers as Record<string, string>) ?? {}),
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.accessToken}`,
      },
    });

    if (res.status === 401) {
      // Token expired — refresh and retry once.
      this.accessToken = null;
      await this.ensureAccessToken();

      const retry = await this.rawFetch(`${API_BASE}${path}`, {
        ...init,
        headers: {
          ...((init.headers as Record<string, string>) ?? {}),
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.accessToken}`,
        },
      });

      if (retry.status === 403) await this.throwForbidden(retry, path, init);
      if (!retry.ok) {
        const retryIsJson = (retry.headers.get("content-type") ?? "").includes("application/json");
        const data = await retry.json().catch(() => ({ message: retry.statusText }));
        throw Object.assign(new Error(data.message || `Request failed: ${retry.status}`), {
          status: retry.status,
          entryStatus: data.entryStatus,
          reason: data.reason,
          ...temporaryTag(retry.status, retryIsJson),
        });
      }
      return retry.json().catch(() => null);
    }

    if (res.status === 403) await this.throwForbidden(res, path, init);

    if (!res.ok) {
      const ct = res.headers.get("content-type") ?? "";
      if (!ct.includes("application/json")) {
        throw Object.assign(new Error(`Server error (HTTP ${res.status}). Please try again.`), {
          status: res.status,
          ...temporaryTag(res.status, false),
        });
      }
      const data = await res.json().catch(() => ({ message: res.statusText }));
      throw Object.assign(new Error(data.message || `Request failed: ${res.status}`), {
        status: res.status,
        entryStatus: data.entryStatus,
        reason: data.reason,
        ...temporaryTag(res.status, true),
      });
    }

    return res.json().catch(() => null);
  }

  /** Inspect a 403 (first response or 401 retry) and throw; never returns. */
  private async throwForbidden(res: Response, path: string, init: RequestInit): Promise<never> {
    const data = await res.json().catch(() => ({ message: res.statusText }));
    const msg = data.message || `Request failed: ${res.status}`;
    // The server refused this agent's protocol version; capture stops, the queue keeps draining (#398).
    const refusal = protocolRefusal(data);
    if (refusal) {
      console.log(`[ApiClient] Update required (403 protocol_below_minimum): ${init.method ?? 'GET'} ${path}`);
      this.protocol?.refused(refusal);
      throw Object.assign(new Error(msg), { code: PROTOCOL_BELOW_MINIMUM, status: 403 });
    }
    // 403 does not mean revocation by itself, and treating it that way signed
    // the user out on an ordinary refusal — one GET /api/agent/tasks against a
    // project they were not a member of was enough, before #31 removed that
    // gate. Timer pause, resume and stop still answer 403 "Not authorized" on
    // another user's entry, and a server older than #31 still refuses tasks,
    // so the distinction is load-bearing. Revocation responses carry
    // `code: "device_revoked"`; the message check keeps older servers working.
    if (data.code === 'device_revoked' || /device has been revoked/i.test(msg)) {
      console.log(`[ApiClient] Device revoked (403): ${msg}`);
      this.onRevoke?.();
    } else {
      // The path is the whole diagnosis: a refusal message alone says only
      // that one happened somewhere. Query included — it names the project.
      console.log(`[ApiClient] Forbidden (403, not a revocation): ${init.method ?? 'GET'} ${path} — ${msg}`);
    }
    // The Workspace's Plan leaves this area out; retrying cannot succeed (#299).
    if (data.code === PLAN_UPGRADE_REQUIRED) {
      throw Object.assign(new Error(msg), { code: PLAN_UPGRADE_REQUIRED });
    }
    throw new Error(msg);
  }

  private async ensureAccessToken(): Promise<void> {
    if (this.accessToken && Date.now() < this.tokenExpiresAt - 60_000) {
      return;
    }

    const deviceId = this.store.getDeviceId();
    const deviceToken = this.store.getDeviceToken();

    if (!deviceId || !deviceToken) {
      throw new Error("Not signed in — cannot refresh access token");
    }

    const res = await this.rawFetch(`${API_BASE}/api/agent/auth/refresh`, {
      method: "POST",
      body: JSON.stringify({ deviceId, deviceToken }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({ message: "Token refresh failed" }));
      const msg = data.message || "Token refresh failed";
      console.log(`[ApiClient] auth.refresh.failed: ${msg} (status ${res.status})`);
      if (res.status === 401 || res.status === 403) {
        this.onRevoke?.();
      }
      // A 5xx is the server's, not a refusal of this device. Not added for 4xx: callers read a 404 as "old server".
      throw Object.assign(new Error(msg), res.status >= 500 ? { status: res.status } : {}, temporaryTag(res.status, (res.headers.get("content-type") ?? "").includes("application/json")));
    }

    // A sleeping host can answer 200 with a page, so there is no token to read.
    const { accessToken, expiresAt } = await res.json().catch(() => {
      throw Object.assign(new Error("Token refresh answered without a token"), { temporary: true });
    });
    this.accessToken = accessToken;
    this.tokenExpiresAt = new Date(expiresAt).getTime();
    console.log("[ApiClient] auth.refresh.success");
  }

  private async rawFetch(url: string, init: RequestInit, retries = 3): Promise<Response> {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fetch(url, {
          ...init,
          headers: {
            "Content-Type": "application/json",
            ...((init.headers as Record<string, string>) ?? {}),
            ...AGENT_PROTOCOL_HEADERS,
          },
        });
      } catch (error) {
        if (attempt === retries) {
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), { code: NETWORK_UNAVAILABLE });
        }
        const delay = Math.pow(2, attempt) * 1000;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    throw new Error("Unreachable");
  }
}
