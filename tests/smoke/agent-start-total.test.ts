import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { userData } = vi.hoisted(() => ({ userData: { dir: "" } }));
vi.mock("electron", () => ({ app: { getPath: () => userData.dir } }));
vi.mock("../../desktop-agent/node_modules/electron/index.js", () => ({ app: { getPath: () => userData.dir } }));

import { AgentStore } from "../../desktop-agent/src/lib/AgentStore";

/** The clock shows the Task's total today: it must not pass by 0 at the start. */
describe("The Task's total today at the moment a Timer starts", () => {
  let store: AgentStore;
  const start = (entryId: string, taskId = "task-1", taskAccumulatedToday?: number, mode?: "add" | "switch") =>
    store.startTimer({ entryId, projectName: "Project", taskId, taskName: taskId, taskAccumulatedToday, mode });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 22, 13, 54, 44));
    userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-store-"));
    store = new AgentStore();
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(userData.dir, { recursive: true, force: true });
  });

  it("shows the total the list gave from the very first instant", () => {
    start("entry-1", "task-1", 5123);
    expect(store.getTimerState().elapsedToday).toBe(5123);
    expect(store.getTimerState().timers[0].elapsedToday).toBe(5123);
    vi.advanceTimersByTime(3000);
    expect(store.getTimerState().elapsedToday).toBe(5126);
  });

  it("starts a Task never tracked today at 0", () => {
    start("entry-1");
    expect(store.getTimerState().elapsedToday).toBe(0);
  });

  it("starts again from the total after a stop, when the screen gives none", () => {
    start("entry-1", "task-1", 100);
    vi.advanceTimersByTime(60_000);
    store.stopTimer("entry-1");
    vi.advanceTimersByTime(600_000);
    start("entry-2");
    expect(store.getTimerState().elapsedToday).toBe(160);
  });

  it("prefers the remembered total to a list read before the stop", () => {
    start("entry-1", "task-1", 100);
    vi.advanceTimersByTime(60_000);
    store.stopTimer("entry-1");
    start("entry-2", "task-1", 100);
    expect(store.getTimerState().elapsedToday).toBe(160);
  });

  it("keeps a larger total from the list, tracked on another device", () => {
    start("entry-1");
    vi.advanceTimersByTime(60_000);
    store.stopTimer("entry-1");
    start("entry-2", "task-1", 900);
    expect(store.getTimerState().elapsedToday).toBe(900);
  });

  it("remembers the Task a switch left", () => {
    start("entry-1", "task-1", 100);
    vi.advanceTimersByTime(60_000);
    start("entry-2", "task-2");
    expect(store.getTimerState().elapsedToday).toBe(0);
    vi.advanceTimersByTime(30_000);
    start("entry-3", "task-1");
    expect(store.getTimerState().elapsedToday).toBe(160);
  });

  it("does not carry yesterday's total over midnight", () => {
    start("entry-1", "task-1", 100);
    vi.advanceTimersByTime(60_000);
    store.stopTimer("entry-1");
    vi.setSystemTime(new Date(2026, 11, 23, 9, 0, 0));
    start("entry-2");
    expect(store.getTimerState().elapsedToday).toBe(0);
  });

  it("forgets the totals on sign-out", () => {
    start("entry-1", "task-1", 100);
    vi.advanceTimersByTime(60_000);
    store.stopTimer("entry-1");
    store.clearSession();
    start("entry-2");
    expect(store.getTimerState().elapsedToday).toBe(0);
  });

  it("does not remember seconds the server never recorded (stopped before the start synced)", () => {
    start("local-1", "task-1", 100);
    vi.advanceTimersByTime(600_000);
    store.stopTimer("local-1");
    start("local-2");
    expect(store.getTimerState().elapsedToday).toBe(100);
  });

  it("does not remember a refused start stopped before the refusal", () => {
    start("local-1");
    vi.advanceTimersByTime(600_000);
    store.stopTimer("local-1");
    store.discardTimer("local-1");
    start("local-2");
    expect(store.getTimerState().elapsedToday).toBe(0);
  });

  it("does not count the time until it learns of a stop made elsewhere", () => {
    start("entry-1", "task-1", 100);
    vi.advanceTimersByTime(2 * 3600_000);
    store.applyServerTimers([]);
    start("entry-2", "task-1", 160);
    expect(store.getTimerState().elapsedToday).toBe(160);
  });

  it("keeps the total remembered here when a Timer of the same Task ran elsewhere", () => {
    start("entry-1", "task-1", 100);
    vi.advanceTimersByTime(60_000);
    store.stopTimer("entry-1");
    store.applyServerTimers([{ entryId: "web-1", status: "running", duration: 5, taskId: "task-1", startTime: new Date().toISOString() }]);
    store.applyServerTimers([]);
    start("entry-2");
    expect(store.getTimerState().elapsedToday).toBe(160);
  });

  it("does not carry yesterday's share of a Timer that crossed midnight", () => {
    vi.setSystemTime(new Date(2026, 11, 22, 23, 30, 0));
    start("entry-1", "task-1", 7200);
    vi.setSystemTime(new Date(2026, 11, 23, 0, 30, 0));
    store.stopTimer("entry-1");
    start("entry-2", "task-1", 1800);
    expect(store.getTimerState().elapsedToday).toBe(1800);
  });
});
