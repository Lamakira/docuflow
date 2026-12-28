import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { BACKGROUND_SCAN_MS, IDLE_POOL_OPTIONS, VISIBLE_POLL_MS } from "../../shared/idlePolling";
import { startVisiblePolling } from "../../client/src/lib/visiblePolling";
import { HeartbeatWorker } from "../../desktop-agent/src/workers/HeartbeatWorker";
import type { AgentStore } from "../../desktop-agent/src/lib/AgentStore";
import type { ApiClient, ServerTimerSummary } from "../../desktop-agent/src/lib/ApiClient";
import { isAttended } from "../../desktop-agent/src/lib/presence";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("database idle query policy", () => {
  it("leaves more than five minutes between fallback reads and 30 between scans", () => {
    expect(VISIBLE_POLL_MS).toBeGreaterThan(5 * 60_000);
    expect(BACKGROUND_SCAN_MS).toBeGreaterThanOrEqual(30 * 60_000);
    expect(IDLE_POOL_OPTIONS).toEqual({ min: 0, idleTimeoutMillis: 10_000, keepAlive: false });
  });

  it("does not poll audio transcripts while hidden, but resumes when visible", () => {
    vi.useFakeTimers();
    const document = { visibilityState: "hidden" };
    vi.stubGlobal("document", document);
    const check = vi.fn();
    const stop = startVisiblePolling(check, true);
    vi.advanceTimersByTime(VISIBLE_POLL_MS * 2);
    expect(check).not.toHaveBeenCalled();
    document.visibilityState = "visible";
    vi.advanceTimersByTime(VISIBLE_POLL_MS);
    expect(check).toHaveBeenCalledTimes(1);
    stop();
    vi.advanceTimersByTime(VISIBLE_POLL_MS);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("keeps health checks static and before authentication", () => {
    const app = readFileSync("server/app.ts", "utf8");
    const health = app.slice(app.indexOf('app.get("/health"'), app.indexOf('app.get("/health"') + 400);
    expect(health).toContain('status: "ok"');
    expect(health).not.toMatch(/await |storage\.|db\.|pool\.|isAuthenticated/);
  });

  it("applies idle pool options to both drivers and the slow cadence to both runtimes", () => {
    const db = readFileSync("server/db.ts", "utf8");
    expect(db.match(/\.\.\.IDLE_POOL_OPTIONS/g)).toHaveLength(2);
    const worker = readFileSync("server/worker.ts", "utf8");
    expect(worker).toContain("const POLL_MS = BACKGROUND_SCAN_MS");
    expect(worker).toContain("const TICK_EVERY_MS = BACKGROUND_SCAN_MS");
    expect(readFileSync("server/routes.ts", "utf8")).toContain("Math.max(intervalMs, BACKGROUND_SCAN_MS)");
    expect(readFileSync("client/src/lib/queryClient.ts", "utf8")).toContain("refetchIntervalInBackground: false");
  });
});

describe("desktop idle heartbeats", () => {
  function fixture({ onTimerSync }: { onTimerSync?: (timers: ServerTimerSummary[]) => void } = {}) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
    let status = "stopped";
    const sendHeartbeat = vi.fn().mockResolvedValue({ serverTime: "now", screenshotPolicy: {} });
    const store = {
      getDeviceId: () => "device",
      getTimers: () => [],
      getTimerStatus: () => status,
      getActiveEntryId: () => status === "running" ? "entry" : null,
      getClientVersion: () => "test",
      touchActivity: vi.fn(),
    };
    let attended = false;
    const api = { sendHeartbeat } as unknown as ApiClient;
    const agentStore = store as unknown as AgentStore;
    const worker = new HeartbeatWorker(api, agentStore, onTimerSync, undefined, undefined, () => attended);
    return {
      worker,
      sendHeartbeat,
      api,
      agentStore,
      setStatus: (value: string) => { status = value; },
      setAttended: (value: boolean) => { attended = value; },
    };
  }

  it("sends nothing for 30 minutes after an idle heartbeat", async () => {
    const { worker, sendHeartbeat } = fixture();
    worker.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(2);
    worker.stop();
  });

  it("continues minute heartbeats while tracking and backs off again after stop", async () => {
    const { worker, sendHeartbeat, setStatus } = fixture();
    worker.start();
    await vi.advanceTimersByTimeAsync(2_000);
    setStatus("running");
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(4);
    setStatus("stopped");
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(4);
    worker.stop();
  });

  it("does not send a delayed startup heartbeat after stopping", async () => {
    const { worker, sendHeartbeat } = fixture();
    worker.start();
    worker.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendHeartbeat).not.toHaveBeenCalled();
  });

  it("backs off failed idle heartbeats instead of retrying every minute", async () => {
    const { worker, sendHeartbeat } = fixture();
    sendHeartbeat.mockRejectedValue(new Error("offline"));
    worker.start();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(1);
    worker.stop();
  });

  it("sends a heartbeat each minute while someone is at the computer with no Timer", async () => {
    const { worker, sendHeartbeat, setAttended } = fixture();
    setAttended(true);
    worker.start();
    await vi.advanceTimersByTimeAsync(2_000 + 3 * 60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(4);
    worker.stop();
  });

  it("sends within a minute once someone comes back", async () => {
    const { worker, sendHeartbeat, setAttended } = fixture();
    worker.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(1);
    setAttended(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(2);
    worker.stop();
  });

  it("backs off again once someone leaves", async () => {
    const { worker, sendHeartbeat, setAttended } = fixture();
    setAttended(true);
    worker.start();
    await vi.advanceTimersByTimeAsync(2_000 + 3 * 60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(4);
    setAttended(false);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(4);
    worker.stop();
  });

  it("sees a Timer started from the web within a minute while someone is at the computer", async () => {
    const onTimerSync = vi.fn();
    const { worker, sendHeartbeat, setAttended } = fixture({ onTimerSync });
    const timer: ServerTimerSummary = { entryId: "web-entry", status: "running", duration: 0 };
    sendHeartbeat.mockResolvedValueOnce({ serverTime: "now", screenshotPolicy: {}, timers: [] });
    sendHeartbeat.mockResolvedValue({ serverTime: "now", screenshotPolicy: {}, timers: [timer] });
    setAttended(true);
    worker.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onTimerSync).toHaveBeenLastCalledWith([], expect.any(Number));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onTimerSync).toHaveBeenLastCalledWith([timer], expect.any(Number));
    worker.stop();
  });

  it("retries failed heartbeats each minute while someone is at the computer", async () => {
    const { worker, sendHeartbeat, setAttended } = fixture();
    sendHeartbeat.mockRejectedValue(new Error("offline"));
    setAttended(true);
    worker.start();
    await vi.advanceTimersByTimeAsync(2_000 + 3 * 60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(4);
    worker.stop();
  });

  it("sends each minute when no presence reading is given", async () => {
    const { sendHeartbeat, api, agentStore } = fixture();
    const worker = new HeartbeatWorker(api, agentStore);
    worker.start();
    await vi.advanceTimersByTimeAsync(2_000 + 3 * 60_000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(4);
    worker.stop();
  });
});

describe("desktop presence", () => {
  it("counts someone as attending under three minutes of idle, or when idle cannot be read", () => {
    expect(isAttended({ seconds: 0, reliable: true })).toBe(true);
    expect(isAttended({ seconds: 179, reliable: true })).toBe(true);
    expect(isAttended({ seconds: 180, reliable: true })).toBe(false);
    expect(isAttended({ seconds: 3600, reliable: true })).toBe(false);
    expect(isAttended({ seconds: 3600, reliable: false })).toBe(true);
  });

  it("gives the heartbeat the presence reading and no longer polls the Timer on its own", () => {
    const main = readFileSync("desktop-agent/src/main/index.ts", "utf8");
    const start = main.indexOf("new HeartbeatWorker(");
    expect(main.slice(start, main.indexOf(");\n", start))).toContain("isAttended(readIdleNow())");
    expect(main).not.toMatch(/setInterval\([^\n]*syncTimerFromServer/);
  });
});
