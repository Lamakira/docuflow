import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { userData } = vi.hoisted(() => ({ userData: { dir: "" } }));
vi.mock("electron", () => ({ app: { getPath: () => userData.dir } }));
vi.mock("../../desktop-agent/node_modules/electron/index.js", () => ({ app: { getPath: () => userData.dir } }));

import { AgentStore } from "../../desktop-agent/src/lib/AgentStore";
import { withActiveTimers, type TodayRow } from "../../desktop-agent/src/lib/todayBreakdown";

/** Both Activity screens show stopped + active: a Task's stopped time must count once. */
describe("A Task's total on the Activity screen", () => {
  let store: AgentStore;
  const stopped = (taskId: string, stoppedSeconds: number): TodayRow => ({ projectName: "Project", taskId, taskName: taskId, stoppedSeconds });
  const start = (entryId: string, taskId: string | null, taskAccumulatedToday = 0, mode?: "add") =>
    store.startTimer({ entryId, projectName: "Project", taskId, taskName: taskId, taskAccumulatedToday, mode });
  /** What the screens show, by Task. */
  const totals = (rows: TodayRow[]) =>
    withActiveTimers(rows, store.getActiveTimersToday()).map((r) => [r.taskId, r.stoppedSeconds + (r.activeSeconds ?? 0)]);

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

  it("counts the stopped time once while a Timer runs, then when it is paused", () => {
    start("entry-1", "task-1", 5123);
    vi.advanceTimersByTime(40_000);
    expect(totals([stopped("task-1", 5123)])).toEqual([["task-1", 5163]]);
    store.pauseTimer("entry-1");
    vi.advanceTimersByTime(600_000);
    expect(totals([stopped("task-1", 5123)])).toEqual([["task-1", 5163]]);
  });

  it("gives a Task without a row its own, and leaves the other rows alone", () => {
    start("entry-1", "task-2");
    vi.advanceTimersByTime(40_000);
    expect(totals([stopped("task-1", 100)])).toEqual([["task-1", 100], ["task-2", 40]]);
  });

  it("counts several Timers each on its own row", () => {
    start("entry-1", "task-1", 100);
    vi.advanceTimersByTime(60_000);
    start("entry-2", "task-2", 30, "add");
    vi.advanceTimersByTime(60_000);
    expect(totals([stopped("task-1", 100), stopped("task-2", 30)])).toEqual([["task-1", 220], ["task-2", 90]]);
  });

  it("keeps a Timer without a Task on a row of its own", () => {
    start("entry-1", null);
    vi.advanceTimersByTime(40_000);
    expect(totals([stopped("task-1", 100)])).toEqual([["task-1", 100], [null, 40]]);
  });

  it("counts in full a Timer started on another device", () => {
    const now = new Date();
    store.applyServerTimers([{
      entryId: "web-1", status: "running", duration: 300, taskId: "task-1",
      startTime: new Date(now.getTime() - 300_000).toISOString(), lastActivityAt: now.toISOString(),
    }]);
    vi.advanceTimersByTime(60_000);
    expect(totals([stopped("task-1", 100)])).toEqual([["task-1", 460]]);
  });

  it("counts only today's share of a Timer that crossed midnight, without yesterday's history", () => {
    vi.setSystemTime(new Date(2026, 11, 22, 23, 30, 0));
    start("entry-1", "task-1", 7200);
    vi.setSystemTime(new Date(2026, 11, 23, 0, 30, 0));
    expect(totals([])).toEqual([["task-1", 1800]]);
  });
});
