/**
 * What the desktop agent shows in the system bar: the live time beside the icon
 * (Linux, macOS), the hover text (Windows), and the tracked tasks in the menu.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import {
  formatClock,
  trayMenuRows,
  trayTitle,
  trayTooltip,
  type TrayState,
  type TrayTimer,
} from "../../desktop-agent/src/lib/trayPresenter";
import { barShowsText } from "../../desktop-agent/src/lib/linuxTrayIndicator";
import { changedLabels, menuLayout, sameStructure } from "../../desktop-agent/src/lib/dbusMenuModel";

const timer = (over: Partial<TrayTimer> = {}): TrayTimer => ({
  entryId: "e1",
  status: "running",
  taskName: "V2 Docuflow",
  projectName: "Docuflow SaaS Project",
  elapsedToday: 5776,
  ...over,
});
const state = (over: Partial<TrayState> = {}): TrayState => ({
  isPaired: true,
  status: "running",
  entryId: "e1",
  timers: [timer()],
  ...over,
});
const stopped = state({ status: "stopped", entryId: null, timers: [] });
const labels = (s: TrayState) => trayMenuRows(s).map((r) => (r.kind === "separator" ? "---" : r.label));

describe("the time in the bar", () => {
  it("always carries the hours, so it never reads as a time of day", () => {
    expect(formatClock(5776)).toBe("1:36:16");
    expect(formatClock(59.9)).toBe("0:00:59");
    expect(formatClock(36_000)).toBe("10:00:00");
    expect(formatClock(-3)).toBe("0:00:00");
  });

  it("shows while running and stays, frozen, while paused", () => {
    expect(trayTitle(state())).toBe("1:36:16");
    expect(trayTitle(state({ status: "paused", timers: [timer({ status: "paused" })] }))).toBe("1:36:16");
  });

  it("is empty when nothing is tracked or nobody is signed in", () => {
    expect(trayTitle(stopped)).toBe("");
    expect(trayTitle(state({ isPaired: false }))).toBe("");
  });

  it("follows the Timer the widget shows when several are active", () => {
    const timers = [timer({ entryId: "old", elapsedToday: 60 }), timer({ elapsedToday: 120 })];
    expect(trayTitle(state({ timers }))).toBe("0:02:00");
  });
});

describe("the hover text", () => {
  it("names the task and its time, and says when it is paused", () => {
    expect(trayTooltip(state())).toBe("V2 Docuflow, 1:36:16");
    expect(trayTooltip(state({ status: "paused", timers: [timer({ status: "paused" })] }))).toBe("V2 Docuflow, 1:36:16 (paused)");
  });

  it("counts the Timers when several are active", () => {
    expect(trayTooltip(state({ timers: [timer({ entryId: "old" }), timer()] }))).toBe("2 timers, V2 Docuflow 1:36:16");
  });

  it("says so when nothing is tracked or nobody is signed in", () => {
    expect(trayTooltip(stopped)).toBe("DocuFlow, not tracking");
    expect(trayTooltip(state({ isPaired: false }))).toBe("DocuFlow, not signed in");
  });

  it("stays within the 127 characters Windows shows", () => {
    const long = timer({ taskName: "x".repeat(120) });
    expect(trayTooltip(state({ timers: [timer({ entryId: "old" }), long] })).length).toBeLessThanOrEqual(127);
  });
});

describe("the menu", () => {
  it("opens on the task, its time and its Project, above the usual actions", () => {
    expect(labels(state())).toEqual([
      "V2 Docuflow · 1:36:16", "Docuflow SaaS Project", "---",
      "Show Agent", "Status: Connected", "---", "Pause timer", "---", "Quit",
    ]);
  });

  it("lists every Timer, the widget's first, and marks the paused ones", () => {
    const other = timer({ entryId: "e0", status: "paused", taskName: "Statement import", projectName: "Documentation", elapsedToday: 1284 });
    expect(labels(state({ timers: [other, timer()] })).slice(0, 5)).toEqual([
      "V2 Docuflow · 1:36:16", "Docuflow SaaS Project",
      "Statement import · 0:21:24 (paused)", "Documentation", "---",
    ]);
  });

  it("offers Pause all only when several Timers run", () => {
    expect(labels(state({ timers: [timer({ entryId: "e0" }), timer()] }))).toContain("Pause all timers");
    expect(labels(state({ timers: [timer({ entryId: "e0", status: "paused" }), timer()] }))).toContain("Pause timer");
  });

  it("offers Resume when paused and Start when stopped", () => {
    expect(labels(state({ status: "paused", timers: [timer({ status: "paused" })] }))).toContain("Resume timer");
    expect(labels(stopped)).toEqual(["Show Agent", "Status: Connected", "---", "Start timer…", "---", "Quit"]);
  });

  it("has no timer action when signed out", () => {
    expect(labels(state({ isPaired: false }))).toEqual(["Show Agent", "Status: Not paired", "---", "Quit"]);
  });

  it("shows a Project tracked directly once, and shortens a long task name", () => {
    expect(labels(state({ timers: [timer({ taskName: null })] })).slice(0, 2)).toEqual(["Docuflow SaaS Project · 1:36:16", "---"]);
    expect(labels(state({ timers: [timer({ taskName: "y".repeat(120) })] }))[0]).toBe(`${"y".repeat(39)}… · 1:36:16`);
  });

  it("leaves the time out where the menu cannot be refreshed on opening", () => {
    expect(trayMenuRows(state(), { withTime: false })[0]).toMatchObject({ label: "V2 Docuflow" });
  });
});

describe("the Linux menu on D-Bus", () => {
  const ids = (key: string) => key.length;

  it("describes rows and separators, and keeps underscores literal", () => {
    const layout = menuLayout([
      { kind: "item", key: "a", label: "snake_case", enabled: false },
      { kind: "separator", key: "bb" },
    ], ids);
    expect(layout).toEqual([0, [["children-display", ["s", "submenu"]]], [
      ["(ia{sv}av)", [1, [["label", ["s", "snake__case"]], ["enabled", ["b", false]]], []]],
      ["(ia{sv}av)", [2, [["type", ["s", "separator"]]], []]],
    ]]);
  });

  it("tells a ticking time from a changed menu", () => {
    const before = trayMenuRows(state());
    const ticked = trayMenuRows(state({ timers: [timer({ elapsedToday: 5777 })] }));
    expect(sameStructure(before, ticked)).toBe(true);
    expect(changedLabels(before, ticked).map((r) => r.label)).toEqual(["V2 Docuflow · 1:36:17"]);
    expect(sameStructure(before, trayMenuRows(stopped))).toBe(false);
  });

  it("never gives Pause and Resume the same key, so a late click cannot do the other", () => {
    const keys = (s: TrayState) => trayMenuRows(s).map((r) => r.key);
    expect(keys(state())).toContain("pause");
    expect(keys(state({ status: "paused", timers: [timer({ status: "paused" })] }))).not.toContain("pause");
    expect(new Set(keys(state())).size).toBe(keys(state()).length);
  });
});

describe("which Linux bars get the text", () => {
  it("is GNOME's, Ubuntu's included; the others keep the plain icon", () => {
    // As Electron hands them over on Ubuntu, measured.
    expect(barShowsText({ XDG_CURRENT_DESKTOP: "Unity", ORIGINAL_XDG_CURRENT_DESKTOP: "ubuntu:GNOME" })).toBe(true);
    expect(barShowsText({ XDG_CURRENT_DESKTOP: "GNOME" })).toBe(true);
    expect(barShowsText({ XDG_CURRENT_DESKTOP: "KDE", ORIGINAL_XDG_CURRENT_DESKTOP: "KDE" })).toBe(false);
    expect(barShowsText({ XDG_CURRENT_DESKTOP: "XFCE" })).toBe(false);
    expect(barShowsText({})).toBe(false);
  });
});

describe("wiring (source)", () => {
  const main = readFileSync(join(__dirname, "../../desktop-agent/src/main/index.ts"), "utf8");

  it("handles every row the menu can offer", () => {
    const handled = Array.from(main.slice(main.indexOf("function selectTrayRow")).matchAll(/case "(\w+)":/g), (m) => m[1]);
    expect(handled).toEqual(expect.arrayContaining(["pause", "resume", "quit"]));
  });

  it("removes Electron's icon when the bar takes the indicator, never showing two", () => {
    expect(main).toMatch(/if \(available\) \{\s*tray\?\.destroy\(\);\s*tray = null;/);
  });
});
