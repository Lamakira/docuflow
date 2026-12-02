import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { BACKGROUND_SCAN_MS, IDLE_POOL_OPTIONS, VISIBLE_POLL_MS } from "../../shared/idlePolling";
import { startVisiblePolling } from "../../client/src/lib/visiblePolling";
import { HeartbeatWorker } from "../../desktop-agent/src/workers/HeartbeatWorker";
import type { AgentStore } from "../../desktop-agent/src/lib/AgentStore";
import type { ApiClient } from "../../desktop-agent/src/lib/ApiClient";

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
  function fixture() {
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
    const worker = new HeartbeatWorker({ sendHeartbeat } as unknown as ApiClient, store as unknown as AgentStore);
    return { worker, sendHeartbeat, setStatus: (value: string) => { status = value; } };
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
});
