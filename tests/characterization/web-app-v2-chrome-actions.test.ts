import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  chromeRefusal,
  composeAsk,
  composeNotifications,
  composeRefusalPlacement,
  composeSearch,
  selectCommandPanel,
  timerChipCommands,
} from "../../client/src/v2/chrome";
import { folderTrail } from "../../client/src/v2/library";
import { motionForSurface } from "../../client/src/v2/motion";
import { timerChipModel } from "../../client/src/v2/presentation";

/**
 * v2 chrome actions: search, Timer, Ask, Notifications, toasts (#184).
 * Seam: chrome presentation helpers + motionForSurface + tokens.css.
 * HTTP `/api/*` stays characterized elsewhere. Do not assert cubic-beziers,
 * millisecond durations, or hex.
 */

const SAMPLE_NAMES = ["Keystone", "Northwind", "Amina", "Kofi", "Elena", "Jules", "Meridian", "Kaleido"];

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2/tokens.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

describe("v2 chrome actions (#184)", () => {
  it("opens search with / instantly and does not animate keystrokes or result filtering", () => {
    const search = motionForSurface("search-overlay");
    expect(search.enterExit).toBe("instant");
    expect(search.movement).toBe("none");
    expect(rule(".df-v2.df-command-palette")).toMatch(/transition:\s*none/);
    expect(rule(".df-v2.df-command-palette")).toMatch(/animation:\s*none/);
    expect(rule(".df-search-hits")).toMatch(/transition:\s*none/);
    expect(rule(".df-search-hits")).toMatch(/animation:\s*none/);
  });

  it("groups what the search route sent in a fixed kind order, every hit linking where the server said (F125)", () => {
    const hit = (id: string, title: string, href: string, meta: string | null = null) => ({ id, title, meta, href });
    const model = composeSearch({
      query: " ledger ",
      response: {
        groups: [
          { kind: "folder", hits: [hit("fld-1", "Ledger folder", "/documents?in=fld-1")] },
          { kind: "client", hits: [hit("cli-1", "Ledger Co", "/clients/cli-1", "Ledger Co Ltd")] },
          { kind: "project", hits: [hit("prj-1", "Ledger migration", "/projects/prj-1", "Caldera")] },
          { kind: "workspace-document", hits: [hit("doc-open", "Ledger policy", "/documents/doc-open", "Policies")] },
          { kind: "task", hits: [hit("tsk-1", "Ledger import", "/projects/prj-1/tasks", "Ledger migration")] },
          { kind: "opportunity", hits: [hit("opp-1", "Ledger renewal", "/opportunities/opp-1", "")] },
          { kind: "document", hits: [hit("pd-1", "Ledger runbook", "/document/pd-1", "Ledger migration")] },
          { kind: "task", hits: [] },
        ],
      },
    });

    expect(model.groups.map((group) => group.heading)).toEqual([
      "Projects",
      "Opportunities",
      "Clients",
      "Tasks",
      "Project Documentation",
      "Workspace Documents",
      "Folders",
    ]);
    expect(model.groups.flatMap((group) => group.rows.map((row) => row.href))).toEqual([
      "/projects/prj-1",
      "/opportunities/opp-1",
      "/clients/cli-1",
      "/projects/prj-1/tasks",
      "/document/pd-1",
      "/documents/doc-open",
      "/documents?in=fld-1",
    ]);
    expect(model.groups[0].rows[0]).toEqual({
      id: "project-prj-1",
      title: "Ledger migration",
      meta: "Caldera",
      href: "/projects/prj-1",
    });
    // An empty meta is no meta.
    expect(model.groups[1].rows[0].meta).toBeNull();
    expect(model.count).toBe(7);
    expect(model.announcement).toBe("7 results");
    expect(model.noHits).toBeNull();
  });

  it("says nothing for an empty query, and names the query that found nothing", () => {
    const empty = composeSearch({ query: "  ", response: { groups: [] } });
    expect(empty).toEqual({ groups: [], count: 0, announcement: "", noHits: null });
    expect(composeSearch({ query: "ledger", response: undefined }).noHits).toBeNull();

    const none = composeSearch({ query: "caldera ", response: { groups: [] } });
    expect(none.groups).toEqual([]);
    expect(none.noHits).toBe("Nothing matches “caldera”");
    expect(none.announcement).toBe("Nothing matches “caldera”");

    const one = composeSearch({
      query: "caldera",
      response: { groups: [{ kind: "client", hits: [{ id: "c", title: "Caldera", meta: null, href: "/clients/c" }] }] },
    });
    expect(one.announcement).toBe("1 result");
  });

  it("maps Timer chip start / pause / resume / stop and keeps one amber while running", () => {
    expect(timerChipCommands("idle")).toEqual({ primary: "start", stop: null });
    expect(timerChipCommands("running")).toEqual({ primary: "pause", stop: "stop" });
    expect(timerChipCommands("paused")).toEqual({ primary: "resume", stop: "stop" });

    const running = timerChipModel({
      isRunning: true,
      isPaused: false,
      hasActiveEntry: true,
      displayDuration: 12,
      projectLabel: "Harbour Rebuild",
      taskLabel: "Import",
    });
    expect(running.holdsAmber).toBe(true);
    expect(running.appearance).toBe("running");
  });

  it("opens Ask or Notifications by replacing the other panel", () => {
    expect(selectCommandPanel(null, "ask")).toBe("ask");
    expect(selectCommandPanel("ask", "notifications")).toBe("notifications");
    expect(selectCommandPanel("notifications", "ask")).toBe("ask");
    expect(selectCommandPanel("ask", "ask")).toBeNull();
    expect(selectCommandPanel("notifications", "notifications")).toBeNull();
  });

  it("loads Notifications as a global inbox that names origin, or an honest empty", () => {
    const empty = composeNotifications({ notifications: [], now: new Date(2026, 8, 8, 12, 0, 0) });
    expect(empty.rows).toEqual([]);
    expect(empty.emptyCopy.toLowerCase()).toContain("notification");
    for (const name of SAMPLE_NAMES) {
      expect(empty.emptyCopy).not.toContain(name);
    }

    const live = composeNotifications({
      now: new Date(2026, 8, 8, 12, 52, 0),
      notifications: [
        {
          id: "n1",
          type: "mention",
          message: "Sam mentioned you on Harbour Rebuild",
          isRead: 0,
          createdAt: new Date(2026, 8, 8, 12, 41, 0),
          crmProjectId: "prj-live",
          workspace: { id: "ws-a", name: "Harbour View" },
        },
      ],
    });
    expect(live.rows).toHaveLength(1);
    expect(live.rows[0]).toMatchObject({
      kind: "Mention",
      title: "Sam mentioned you on Harbour Rebuild",
      origin: "Harbour View",
      href: "/projects/prj-live",
    });
    expect(live.rows[0].when).toBe("12:41");
  });

  it("names a submitted Daily Update and opens Team Daily Updates on that Member and day (#341)", () => {
    const live = composeNotifications({
      now: new Date(2026, 8, 8, 18, 30, 0),
      notifications: [
        {
          id: "n1",
          type: "daily_update_submitted",
          message: "Ada submitted a Daily Update for Atlas",
          isRead: 0,
          createdAt: new Date(2026, 8, 8, 17, 41, 0),
          crmProjectId: "prj-atlas",
          fromUserId: "user-ada",
        },
      ],
    });
    expect(live.rows[0]).toMatchObject({
      kind: "Daily Update",
      title: "Ada submitted a Daily Update for Atlas",
      href: "/daily-updates?member=user-ada&day=2026-09-08",
    });
  });

  it("loads Ask as live answers with a source line, or an honest empty that honors Document Access", () => {
    const empty = composeAsk({ messages: [] });
    expect(empty.messages).toEqual([]);
    expect(empty.emptyCopy.toLowerCase()).toContain("workspace");
    expect(empty.emptyCopy.toLowerCase()).toContain("document access");
    for (const name of SAMPLE_NAMES) {
      expect(empty.emptyCopy).not.toContain(name);
    }

    const answered = composeAsk({
      messages: [
        { role: "user", content: "Where is budget?" },
        { role: "assistant", content: "62% consumed.", relevantDocs: 2 },
      ],
    });
    expect(answered.messages[1]?.source).toMatch(/workspace/i);
    expect(answered.messages[1]?.source?.toLowerCase()).not.toContain("restricted");
    expect(answered.footnote.toLowerCase()).toContain("restricted");
  });

  it("names Capability, Workspace condition, or seat capacity and never a generic permission denied", () => {
    expect(
      chromeRefusal({ kind: "capability", capability: "Billing", ownerName: "Sam Lee" }),
    ).toBe("You do not have the Billing Capability. Sam Lee (Owner) can grant it.");
    expect(
      chromeRefusal({
        kind: "workspace-condition",
        workspaceName: "Harbour View",
        condition: "Read-only",
      }),
    ).toBe("Harbour View is read-only. Viewing, export, and recovery stay available.");
    // The refusal names the way out, not only the wall (#245, F3).
    expect(chromeRefusal({ kind: "seat", purchased: 4 })).toBe(
      "All 4 purchased seats are consumed. Add seats in Administration → Billing.",
    );
    expect(chromeRefusal({ kind: "generic", message: "permission denied" }).toLowerCase()).not.toContain(
      "permission denied",
    );
  });

  it("opens a Capability refusal from the control that failed, not from a distant ancestor (#249)", () => {
    const invite = composeRefusalPlacement({ failedControlId: "invite", controlId: "invite" });
    expect(invite).toEqual({ open: true, align: "end", side: "bottom" });
    expect(composeRefusalPlacement({ failedControlId: "invite", controlId: "row-archive" }).open).toBe(false);
    expect(composeRefusalPlacement({ failedControlId: null, controlId: "invite" }).open).toBe(false);
  });

  it("signs off Timer Commands in the one top-center v2 toast, not a bottom-edge host", () => {
    const timerSource = source("V2TimerChip.tsx");
    expect(timerSource).toContain('notify.success("Timer paused")');
    expect(timerSource).toContain('notify.success("Timer started")');
    // The choice that raised that toast moved into the Start panel (F151).
    expect(timerSource).not.toContain("Choose a Project before starting the Timer.");
    expect(timerSource).not.toContain("onToast");
    expect(source("V2Shell.tsx")).not.toMatch(/V2ToastHost|showToast/);
    expect(css).not.toMatch(/\.df-toast\[data-state/);
    expect(css).not.toMatch(/@keyframes[^{]*toast/);
  });
});

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`missing rule ${selector}`);
  return match[1];
}

function source(file: string): string {
  return readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2", file), "utf8");
}

describe("the command bar search shrinks with the window", () => {
  const commandBar = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2/V2CommandBar.tsx"),
    "utf8",
  );

  // The label gives way first; under 760px of bar (200% zoom) it hides and the
  // search becomes its icon, keeping its accessible name (#370, F23).
  it("keeps its label on one line, cut with an ellipsis, instead of wrapping", () => {
    expect(rule(".df-search")).toMatch(/min-width:\s*0/);
    expect(rule(".df-search-label")).toMatch(/white-space:\s*nowrap/);
    expect(rule(".df-search-label")).toMatch(/text-overflow:\s*ellipsis/);
    expect(rule(".df-search-label")).toMatch(/overflow:\s*hidden/);
    expect(commandBar).toContain('<span className="df-search-label">Search {workspaceName}</span>');
    // A cut label still leaves the button its whole name.
    expect(commandBar).toContain("aria-label={`Search ${workspaceName}`}");
  });

  // F128: a label that cannot keep a readable length goes, rather than reading `S…`.
  it("drops a label too short to read, keeping the icon and the keycap", () => {
    expect(commandBar).toContain('<span className="df-search-fit">');
    expect(rule(".df-search-fit")).toMatch(/flex-wrap:\s*wrap/);
    expect(rule(".df-search-fit")).toMatch(/overflow:\s*hidden/);
    expect(rule(".df-search-fit::before")).toMatch(/width:\s*0/);
    expect(rule(".df-search-fit::before")).toMatch(/height:\s*100%/);
    expect(rule(".df-search-label")).toMatch(/min-width:\s*6em/);
  });
});

describe("the search overlay (F126-F128)", () => {
  const commandBar = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2/V2CommandBar.tsx"),
    "utf8",
  );

  it("sends one request, after a pause, and reports a failed one as an error", () => {
    expect(commandBar.match(/\bfetch\(/g)).toHaveLength(1);
    expect(commandBar).toContain("/api/workspace-search?q=");
    expect(commandBar).not.toContain("/api/crm/projects");
    expect(commandBar).not.toContain("/api/company-documents/search");
    expect(commandBar).toContain('if (!res.ok) throw new Error("Search failed")');
    expect(commandBar).toMatch(/SEARCH_PAUSE_MS = 200/);
    expect(commandBar).toContain("useSettled(trimmed, SEARCH_PAUSE_MS)");
    expect(commandBar).toContain("placeholderData: keepPreviousData");
  });

  it("tells waiting, failed and empty apart, and announces the count", () => {
    expect(commandBar).toMatch(/SEARCHING_DELAY_MS = 250/);
    expect(commandBar).toContain("Searching…");
    expect(commandBar).toContain('<V2LoadFailed title="Search failed" onRetry={() => void refetch()} />');
    expect(commandBar).toContain("<V2EmptyLine>{model.noHits}</V2EmptyLine>");
    expect(commandBar).toContain("<V2EmptyLine>{SEARCH_HINT}</V2EmptyLine>");
    expect(commandBar).not.toContain("No results");
    expect(commandBar).toMatch(/aria-live="polite"[^>]*>\s*\{announcement\}/);
    expect(commandBar).toContain("<CommandGroup key={group.kind} heading={group.heading}>");
    // The kind is the group's heading now, not a monospace column.
    expect(commandBar).not.toContain("df-mono");
  });

  it("hands focus back to where search was opened", () => {
    expect(commandBar).toContain("onCloseAutoFocus={(event) => {");
    expect(commandBar).toContain("opener.focus()");
    expect(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../client/src/components/ui/command.tsx"), "utf8")).toContain(
      "onCloseAutoFocus={onCloseAutoFocus}",
    );
  });

  it("opens a Folder hit on the Folder, its ancestors expanded", () => {
    const folders = [
      { id: "root", parentId: null },
      { id: "mid", parentId: "root" },
      { id: "leaf", parentId: "mid" },
      { id: "loop-a", parentId: "loop-b" },
      { id: "loop-b", parentId: "loop-a" },
    ];
    expect(folderTrail(folders, "leaf")).toEqual(["root", "mid", "leaf"]);
    expect(folderTrail(folders, "root")).toEqual(["root"]);
    expect(folderTrail(folders, "gone")).toEqual([]);
    expect(folderTrail(folders, "loop-a")).toEqual(["loop-b", "loop-a"]);
    const documents = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2/V2Documents.tsx"), "utf8");
    expect(documents).toContain('new URLSearchParams(search).get("in")');
    expect(documents).toContain("folderTrail(registerFolders, openFolderId)");
  });
});
