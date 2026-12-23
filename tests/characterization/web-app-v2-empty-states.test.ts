import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { composeActivity, composeActivityGallery, EVIDENCE_DATE_MODES, widerEvidenceRange } from "../../client/src/v2/activity";
import { composeClientRegister } from "../../client/src/v2/clients";
import { composeDevices } from "../../client/src/v2/devices";
import { composeTeamDailyUpdates, widerDailyUpdateRange } from "../../client/src/v2/dailyUpdate";
import { emptyKindOf, emptyModelOf, filteredEmptyModel } from "../../client/src/v2/emptyState";
import {
  composeOpportunityPipeline,
  composeOpportunityStages,
  FALLBACK_OPEN_STAGES,
} from "../../client/src/v2/opportunities";
import { composePeople } from "../../client/src/v2/people";
import { composeProjectBoard, composeProjectRegister } from "../../client/src/v2/projects";
import { composeProjectTasks } from "../../client/src/v2/tasks";
import { composeTimeStats, composeTimeTracking, widerTimeRange } from "../../client/src/v2/time";

/**
 * Empty states (#325, one component since 2026-11-25). Nothing exists yet,
 * filters hide every row, and a Range that holds nothing are three cases of one
 * look (V2RecordEmpty); a failed load has its own (V2LoadFailed); a section of a
 * card keeps one centred line. Every one of them is drawn in V2EmptyState.tsx.
 */

const v2Dir = join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2");
const v2 = (name: string) => readFileSync(join(v2Dir, name), "utf8");

const NOW = new Date(2026, 8, 10, 15, 0, 0);

describe("the shared empty-state kinds", () => {
  it("turns a narrow Range into none only once nothing was ever recorded", () => {
    expect(emptyKindOf(true, false, true, false)).toBe("none");
    expect(emptyKindOf(true, false, true, true)).toBe("range");
    expect(emptyKindOf(true, false, true, null)).toBe("range");
    expect(emptyKindOf(true, true, true, false)).toBe("filtered");
    expect(emptyKindOf(false, false, true, false)).toBeNull();
  });

  it("is neither when rows exist, filtered when filters hide them, none otherwise", () => {
    expect(emptyKindOf(false, false)).toBeNull();
    expect(emptyKindOf(true, true)).toBe("filtered");
    expect(emptyKindOf(true, false)).toBe("none");
  });

  it("is a range, never none, when an unfiltered list is read over a Range shorter than the widest", () => {
    expect(emptyKindOf(true, false, true)).toBe("range");
    expect(emptyKindOf(true, true, true)).toBe("filtered");
    expect(emptyKindOf(false, false, true)).toBeNull();
  });

  it("bundles the kind, headline and copy as one model, and none for a list that has rows", () => {
    const first = { title: "Add your first Thing", copy: "A Thing is a thing." };
    expect(emptyModelOf(null, "Things", first)).toBeNull();
    expect(emptyModelOf("none", "Things", first)).toEqual({ kind: "none", ...first, icon: null, widenLabel: null, clearLabel: null });
    expect(emptyModelOf("filtered", "Things", first)).toEqual({
      kind: "filtered",
      title: "No Things match these filters",
      copy: "Clear the filters to see the rest.",
      icon: "filters",
      widenLabel: null,
      clearLabel: "Clear filters",
    });
    const range = { window: "today", widenLabel: "Show this week" };
    expect(emptyModelOf("range", "Things", first, range)).toEqual({
      kind: "range",
      title: "No Things today",
      copy: "Only this Range is shown. Widen it to look further back.",
      icon: null,
      widenLabel: "Show this week",
      clearLabel: null,
    });
    // A list read only over a Range has no first-use case.
    expect(emptyModelOf("none", "Things", null, range)?.kind).toBe("range");
  });

  it("falls back to a generic window and no action when the range case has no range argument", () => {
    expect(emptyModelOf("range", "Things", null)).toEqual({
      kind: "range",
      title: "No Things in this Range",
      copy: "Only this Range is shown. Widen it to look further back.",
      icon: null,
      widenLabel: null,
      clearLabel: null,
    });
  });

  it("names the search when it stands alone, and every filter when one is on", () => {
    expect(filteredEmptyModel("Things", { search: " pier ", filters: [] })).toMatchObject({
      title: "No Things match “pier”",
      copy: "Try another word, or clear the search.",
      icon: "search",
      clearLabel: "Clear search",
    });
    expect(filteredEmptyModel("Things", { searchOnly: true }).title).toBe("No Things match your search");
    // A screen that puts its search among its filter labels reads the same way.
    expect(filteredEmptyModel("Things", { filters: ["“pier”"] }).title).toBe("No Things match “pier”");
    expect(filteredEmptyModel("Things", { filters: ["“pier”", "Status: Lead"], window: "today" })).toMatchObject({
      title: "No Things match these filters",
      copy: "Nothing today matches Search: “pier” · Status: Lead. Clear the filters to see the rest.",
      clearLabel: "Clear filters",
    });
    // A search among filters the screen cannot name does not take the blame alone.
    expect(filteredEmptyModel("Things", { search: "pier" }).title).toBe("No Things match these filters");
  });

  it("renders every record list through one V2RecordEmpty", () => {
    for (const file of [
      "V2Clients.tsx", "V2Projects.tsx", "V2Opportunities.tsx", "V2People.tsx", "V2Activity.tsx",
      "V2DailyUpdates.tsx", "V2Time.tsx", "V2Library.tsx", "V2Help.tsx",
    ]) {
      expect(v2(file), file).toContain("<V2RecordEmpty");
    }
  });

  it("gives a failed load its own icon, an alert role and Try again", () => {
    const source = v2("V2EmptyState.tsx");
    expect(source).toMatch(/icon="failed"\s*role="alert"/);
    expect(source).toContain("Try again");
    expect(v2("icons.tsx")).toMatch(/failed: CircleAlert/);
  });

  it("hides the count and the column heads above an empty list", () => {
    expect(v2("V2Activity.tsx")).toContain("{notice || gallery.emptyState ? null : (");
    expect(v2("V2Activity.tsx")).toContain("{layout.stackedRegister || notice || page.emptyState ? null : (");
    expect(v2("V2Time.tsx")).toContain("{layout.stackedRegister || loadFailed || page.emptyState ? null : (");
  });
});

/**
 * The gate: no screen draws an empty or failed region of its own. What it cannot
 * see is a list that renders nothing at all, or words it does not know.
 */
describe("only V2EmptyState.tsx draws an empty or failed region", () => {
  const screens = readdirSync(v2Dir).filter((name) => name.endsWith(".tsx") && name !== "V2EmptyState.tsx");
  const HOST = "(?:p|div|span|td|li|em|strong|h[1-6])";

  it("reads every screen", () => {
    expect(screens.length).toBeGreaterThan(50);
  });

  it("keeps the empty classes in one file", () => {
    for (const file of screens) expect(v2(file), file).not.toMatch(/df-empty/);
    expect(v2("tokens.css")).not.toMatch(/\.df-empty(?:-state)?[\s.,:[{]/);
  });

  it("renders an empty copy only through a shared component", () => {
    for (const file of screens) {
      const bare = v2(file).match(new RegExp(`<${HOST}\\b[^>]*>\\s*\\{[^}<]*(?:[eE]mptyCopy|[eE]mptyTitle|emptyState\\??\\.(?:copy|title))[^}<]*\\}`, "g"));
      expect(bare, file).toBeNull();
    }
  });

  it("writes no empty sentence in a plain element", () => {
    for (const file of screens) {
      const bare = v2(file).match(new RegExp(`<${HOST}\\b[^>]*>\\s*(?:No|Nothing|There (?:is|are) no) [^<{]*<`, "g"));
      expect(bare, file).toBeNull();
    }
  });

  it("writes no failed load in a plain element, nor in the plain empty state", () => {
    for (const file of screens) {
      // A count or a read that failed is a failed load too (#68: the images a shorter period affects).
      expect(v2(file).match(new RegExp(`<${HOST}\\b[^>]*>\\s*[^<{]*could not be (?:loaded|counted|read)`, "g")), file).toBeNull();
      expect(v2(file).match(/<V2EmptyState[^/]*?could not be (?:loaded|counted|read)/g), file).toBeNull();
    }
  });
});

describe("Clients", () => {
  const input = { workspaceName: "Harbor Co", clients: [], filterQuery: "", selectedId: null };

  it("invites the first Client when the Workspace has none", () => {
    const register = composeClientRegister(input);
    expect(register.emptyState?.kind).toBe("none");
    expect(register.filtered).toBe(false);
    expect(register.emptyState?.title).toBe("Add your first Client");
    expect(register.emptyState?.copy).toContain("Client");
  });

  it("says filters hide every row, for a search or a server filter", () => {
    const searched = composeClientRegister({ ...input, filterQuery: "pier" });
    expect(searched.emptyState).toMatchObject({ kind: "filtered", title: "No Clients match “pier”", clearLabel: "Clear search" });
    const narrowed = composeClientRegister({ ...input, activeFilters: ["Status: Lead"] });
    expect(narrowed.emptyState?.kind).toBe("filtered");
    expect(narrowed.filtered).toBe(true);
  });

  it("has no empty kind while there are rows", () => {
    const register = composeClientRegister({
      ...input,
      clients: [{ id: "c1", name: "Acme", company: null, status: "lead", source: null, projectCount: 0, createdAt: null }],
    } as Parameters<typeof composeClientRegister>[0]);
    expect(register.emptyState).toBeNull();
  });

  it("renders the designed state, the filtered line and the same Clear filters reset", () => {
    const page = v2("V2Clients.tsx");
    expect(page).toContain("register.emptyState");
    expect(page).toContain("<V2RecordEmpty");
    expect(page).toContain("clearClientFilters(filters)");
  });
});

describe("Projects", () => {
  const input = {
    workspaceName: "Harbor Co",
    projects: [],
    filterQuery: "",
    statusFilter: "all",
    tagFilter: "all",
    selectedId: null,
  };

  it("invites the first Project when there is none and no filter is on", () => {
    const register = composeProjectRegister(input);
    expect(register.emptyState).toMatchObject({ kind: "none", title: "Add your first Project" });
  });

  it("says filters hide every row, whichever filter did it", () => {
    for (const overrides of [{ statusFilter: "on_hold" }, { tagFilter: "t-1" }, { activeFilters: ["Client: Acme"] }]) {
      const register = composeProjectRegister({ ...input, ...overrides });
      expect(register.emptyState).toMatchObject({ kind: "filtered", title: "No Projects match these filters" });
    }
    expect(composeProjectRegister({ ...input, filterQuery: "x" }).emptyState?.title).toBe("No Projects match “x”");
  });

  it("does the same on the board: columns give way to the designed state only when nothing exists", () => {
    const none = composeProjectBoard({ projects: [], filterQuery: "", changingId: null });
    expect(none.emptyState).toMatchObject({ kind: "none", title: "Add your first Project" });
    const filtered = composeProjectBoard({ projects: [], filterQuery: "x", changingId: null });
    expect(filtered.emptyState?.kind).toBe("filtered");
    const page = v2("V2Projects.tsx");
    // The empty state shows alone, for an empty Workspace and for an emptying filter (F40).
    expect(page).toContain("{board.emptyState ? null : (");
    expect(page).toContain('(boardView ? board.emptyState : register.emptyState)?.kind === "none"');
    expect(page).toContain("clearProjectFilters(filters)");
  });
});

describe("Opportunities", () => {
  const input = {
    workspaceName: "Harbor Co",
    stages: composeOpportunityStages(FALLBACK_OPEN_STAGES),
    rows: [],
    filterQuery: "",
    changingId: null,
  };

  it("shows the designed empty state instead of five empty columns when there is none at all", () => {
    const pipeline = composeOpportunityPipeline(input);
    expect(pipeline.emptyState).toMatchObject({ kind: "none", title: "Add your first Opportunity" });
    const page = v2("V2Opportunities.tsx");
    const none = page.indexOf('pipeline.emptyState?.kind === "none"');
    expect(none).toBeGreaterThan(-1);
    // The pipeline of columns lives in the other arm of that conditional.
    expect(page.indexOf("<DragDropContext", none)).toBeGreaterThan(none);
    expect(page.indexOf("<V2RecordEmpty", 0)).toBeLessThan(none);
  });

  it("keeps the columns and adds Clear filters when a search hides every card", () => {
    const pipeline = composeOpportunityPipeline({ ...input, filterQuery: "zzz" });
    expect(pipeline.emptyState).toMatchObject({ kind: "filtered", title: "No Opportunities match “zzz”", clearLabel: "Clear search" });
    expect(pipeline.columns.length).toBeGreaterThan(0);
  });
});

describe("Time Tracking", () => {
  const input = {
    now: NOW,
    workspaceName: "Harbor Co",
    currentUserId: "me",
    isAdmin: false,
    isRunning: false,
    displayDuration: 0,
    activeEntryId: null,
    entries: [],
    workdaySeconds: 0,
  };

  it("invites the first Time Entry only when the Range is All time and nothing is recorded", () => {
    const page = composeTimeTracking({ ...input, range: "all" });
    expect(page.emptyState).toMatchObject({ kind: "none", title: "Track your first Time Entry" });
    expect(composeTimeTracking(input).emptyState?.kind).toBe("none");
  });

  it("shows the designed Range state that names the window on a short Range, since rows may sit outside it", () => {
    expect(composeTimeTracking({ ...input, range: "today" }).emptyState).toEqual({
      kind: "range",
      title: "No Time Entries today",
      copy: "Only this Range is shown. Widen it to look further back.",
      icon: null,
      widenLabel: "Show this week",
      clearLabel: null,
    });
    expect(composeTimeTracking({ ...input, range: "week" }).emptyState).toMatchObject({
      title: "No Time Entries this week",
      widenLabel: "Show all time",
    });
  });

  it("widens the Range one step, and stops at all time", () => {
    expect(widerTimeRange("today")).toBe("week");
    expect(widerTimeRange("week")).toBe("all");
    expect(widerTimeRange("all")).toBeNull();
  });

  it("says filters hide every row when the Project, Status or Member filter is on, on any Range", () => {
    for (const range of ["all", "today"] as const) {
      const page = composeTimeTracking({ ...input, range, facetsActive: true, facetLabels: ["Status: Stopped"] });
      expect(page.emptyState).toMatchObject({
        kind: "filtered",
        title: "No Time Entries match these filters",
        copy: `Nothing ${range === "today" ? "today" : "here"} matches Status: Stopped. Clear the filters to see the rest.`,
      });
    }
  });

  it("invites the first Time Entry on Today when nothing was ever recorded, and keeps the range line when something exists elsewhere", () => {
    const never = composeTimeTracking({ ...input, range: "today", everRecorded: false });
    expect(never.emptyState).toMatchObject({ kind: "none", title: "Track your first Time Entry" });
    expect(never.emptyState?.copy).toContain("press Start");
    expect(never.emptyAction).toBeNull();
    expect(composeTimeTracking({ ...input, range: "week", everRecorded: false }).emptyState?.kind).toBe("none");
    expect(composeTimeTracking({ ...input, range: "today", everRecorded: true }).emptyState?.kind).toBe("range");
    expect(composeTimeTracking({ ...input, range: "today", everRecorded: null }).emptyState?.kind).toBe("range");
    expect(composeTimeTracking({ ...input, range: "today", everRecorded: false, facetsActive: true }).emptyState?.kind).toBe(
      "filtered",
    );
  });

  it("explains the missing Project, offers New Project only to a reader who may create one", () => {
    const base = { ...input, range: "today" as const, everRecorded: false, hasProjects: false };
    const allowed = composeTimeTracking({ ...base, canCreateProject: true });
    expect(allowed.emptyState?.copy).toContain("a Project has to exist first");
    expect(allowed.emptyAction).toEqual({ label: "New Project", href: "/projects?new=1" });
    expect(allowed.timerHint).toEqual({ copy: "Create a Project to start tracking.", linkLabel: "Create a Project", href: "/projects?new=1" });
    const readOnly = composeTimeTracking({ ...base, canCreateProject: false });
    expect(readOnly.emptyAction).toBeNull();
    expect(readOnly.timerHint).toEqual({ copy: "Create a Project to start tracking.", linkLabel: "Create a Project", href: null });
    expect(composeTimeTracking({ ...input, hasProjects: true }).timerHint).toBeNull();
    expect(composeTimeTracking(input).timerHint).toBeNull();
  });

  it("keeps Time stats sections as compact lines, never the designed state", () => {
    const stats = composeTimeStats({ period: "week", workspaceName: "Harbor Co", canSeeEveryone: true, stats: null });
    expect(stats.byProject.empty).toBe(true);
    expect(stats.byProject.emptyCopy).toMatch(/^No Time Entry on a Project/);
    expect(v2("V2Time.tsx")).toContain("<V2CompactEmpty>{page.byProject.emptyCopy}</V2CompactEmpty>");
  });

  it("shows the timer hint in the card body with a visible link only when the reader may create", () => {
    const source = v2("V2Time.tsx");
    expect(source).toMatch(/<p className="df-note" data-testid="v2-time-timer-hint">[\s\S]*?className="df-cta"/);
  });

  it("replaces the zero figures of Time stats with the designed state only when nothing was ever recorded", () => {
    const base = { period: "week" as const, workspaceName: "Harbor Co", canSeeEveryone: true, stats: null };
    const never = composeTimeStats({ ...base, everRecorded: false });
    expect(never.neverRecorded).toMatchObject({ kind: "none", title: "Track your first Time Entry" });
    expect(never.neverRecorded?.copy).toContain("press Start");
    expect(never.neverRecordedAction).toBeNull();
    const noProject = { ...base, everRecorded: false, hasProjects: false };
    expect(composeTimeStats(noProject).neverRecorded?.copy).toContain("a Project has to exist first");
    expect(composeTimeStats({ ...noProject, canCreateProject: true }).neverRecordedAction).toEqual({
      label: "New Project",
      href: "/projects?new=1",
    });
    expect(composeTimeStats({ ...noProject, canCreateProject: false }).neverRecordedAction).toBeNull();
    expect(composeTimeStats({ ...base, everRecorded: true }).neverRecorded).toBeNull();
    expect(composeTimeStats({ ...base, everRecorded: null }).neverRecorded).toBeNull();
    expect(composeTimeStats({ ...base, everRecorded: true }).figures).toHaveLength(5);
  });

  it("renders one full-width state when the Workspace has no Project, and the panes when a search hides them", () => {
    const base = { workspaceName: "Harbor Co", readOnly: false, selectedProjectId: null, projects: [], tasks: [] };
    const none = composeProjectTasks({ ...base, search: "" });
    expect(none.noProjects).toBe(true);
    expect(none.projectsEmptyState?.kind).toBe("none");
    const hidden = composeProjectTasks({
      ...base,
      search: "zzz",
      projects: [{ id: "prj-1", project: { name: "Harbour rebuild" } }],
    } as Parameters<typeof composeProjectTasks>[0]);
    expect(hidden.noProjects).toBe(false);
    expect(hidden.projectsEmptyState?.kind).toBe("filtered");
    expect(hidden.showChoose).toBe(false);
    const listed = composeProjectTasks({
      ...base,
      search: "",
      projects: [{ id: "prj-1", project: { name: "Harbour rebuild" } }],
    } as Parameters<typeof composeProjectTasks>[0]);
    expect(listed.noProjects).toBe(false);
    expect(listed.showChoose).toBe(true);
    expect(v2("V2Time.tsx")).toContain("page.noProjects && page.projectsEmptyState");
  });

  it("invites the first Project and the first Task in Projects & Tasks", () => {
    const base = { workspaceName: "Harbor Co", readOnly: false, search: "", selectedProjectId: null, projects: [], tasks: [] };
    expect(composeProjectTasks(base).projectsEmptyState).toMatchObject({ kind: "none", title: "Add your first Project" });
    expect(composeProjectTasks({ ...base, search: "zzz" }).projectsEmptyState?.kind).toBe("filtered");
    const withProject = composeProjectTasks({
      ...base,
      selectedProjectId: "prj-1",
      projects: [{ id: "prj-1", project: { name: "Harbour rebuild" } }],
    } as Parameters<typeof composeProjectTasks>[0]);
    expect(withProject.active.empty).toBe(true);
    expect(withProject.active.emptyState?.title).toBe("Add your first Task");
    expect(withProject.active.emptyState?.copy).toContain("Name the first one above");
  });

  it("offers no New Project button and no instruction to a reader who cannot create", () => {
    const base = { workspaceName: "Harbor Co", search: "", selectedProjectId: "prj-1", projects: [], tasks: [] };
    const readOnly = composeProjectTasks({ ...base, readOnly: true } as Parameters<typeof composeProjectTasks>[0]);
    expect(readOnly.canWrite).toBe(false);
    expect(readOnly.projectsEmptyState?.copy).not.toContain("Create a Project");
    expect(readOnly.active.emptyState?.copy).not.toContain("above");
    const source = v2("V2Time.tsx");
    expect(source).toMatch(/page\.canWrite \? \(\s*<Button asChild[\s\S]*?New Project/);
  });
});

describe("Activity", () => {
  const activity = {
    now: NOW,
    workspaceName: "Harbor Co",
    currentUserId: "me",
    canReview: false,
    ownerName: "Sam Lee",
    requestedUserId: null,
    expandedId: null,
    policy: null,
    projects: [],
    entries: [],
    users: [],
    evidence: [],
  };
  const gallery = {
    now: NOW,
    currentUserId: "me",
    canReview: false,
    lowActivityOnly: false,
    similarOnly: false,
    selectedIds: [],
    expandedId: null,
    page: 1,
    pageSize: 50,
    total: 0,
    projects: [],
    entries: [],
    users: [],
    evidence: [],
  };

  it("shows the designed Range state for a date range with no Evidence, widening one step", () => {
    const range = {
      kind: "range",
      title: "No Activity Evidence today",
      copy: "Only this Range is shown. Widen it to look further back.",
      icon: null,
      widenLabel: "Show this week",
      clearLabel: null,
    };
    expect(composeActivity(activity).emptyState).toEqual(range);
    expect(composeActivityGallery(gallery).emptyState).toEqual(range);
    expect(composeActivity({ ...activity, range: "30d" }).emptyState).toMatchObject({
      title: "No Activity Evidence in the last 30 days",
      widenLabel: "Show all time",
    });
    expect(composeActivityGallery({ ...gallery, range: "custom" }).emptyState).toMatchObject({
      title: "No Activity Evidence in these dates",
      widenLabel: "Show all time",
    });
  });

  it("widens the date range one step, and stops at all time", () => {
    const steps: Record<(typeof EVIDENCE_DATE_MODES)[number], string | null> = {
      today: "week",
      week: "month",
      month: "30d",
      "30d": "all",
      day: "all",
      custom: "all",
      all: null,
    };
    for (const mode of EVIDENCE_DATE_MODES) expect(widerEvidenceRange(mode), mode).toBe(steps[mode]);
    const labels = { week: "Show this week", month: "Show this month", "30d": "Show last 30 days", all: "Show all time" };
    for (const [from, label] of [["today", labels.week], ["week", labels.month], ["month", labels["30d"]], ["30d", labels.all]] as const) {
      expect(composeActivity({ ...activity, range: from }).emptyState?.widenLabel, from).toBe(label);
    }
    expect(composeActivity({ ...activity, range: "day" }).emptyState).toMatchObject({
      title: "No Activity Evidence on this day",
      widenLabel: "Show all time",
    });
  });

  it("is none, not a range, on All time with no Evidence and nothing known about earlier", () => {
    expect(composeActivity({ ...activity, range: "all", everRecorded: null }).emptyState?.kind).toBe("none");
    expect(composeActivityGallery({ ...gallery, range: "all", everRecorded: null }).emptyState?.kind).toBe("none");
  });

  it("invites the desktop agent when no Evidence was ever recorded, and keeps the range line when some exists", () => {
    for (const model of [
      composeActivity({ ...activity, everRecorded: false }).emptyState,
      composeActivityGallery({ ...gallery, everRecorded: false }).emptyState,
    ]) {
      expect(model).toMatchObject({ kind: "none", title: "No Activity Evidence yet" });
      expect(model?.copy).toContain("desktop agent");
    }
    expect(composeActivity({ ...activity, everRecorded: true }).emptyState?.kind).toBe("range");
    expect(composeActivityGallery({ ...gallery, everRecorded: true }).emptyState?.kind).toBe("range");
    expect(composeActivity({ ...activity, everRecorded: false, facetsActive: true }).emptyState?.kind).toBe("filtered");
  });

  it("offers Clear filters when a Project, Member or gallery filter hides the Evidence", () => {
    const facetLabels = ["Project: Acme, Site", "Similar"];
    for (const model of [
      composeActivity({ ...activity, range: "30d", facetsActive: true, facetLabels }).emptyState,
      composeActivityGallery({ ...gallery, range: "30d", facetsActive: true, facetLabels }).emptyState,
    ]) {
      expect(model).toMatchObject({
        kind: "filtered",
        title: "No captures match these filters",
        copy: "Nothing in the last 30 days matches Project: Acme, Site · Similar. Clear the filters to see the rest.",
        clearLabel: "Clear filters",
      });
    }
    expect(composeActivityGallery({ ...gallery, lowActivityOnly: true }).emptyState?.kind).toBe("filtered");
  });
});

describe("People, Devices and team Daily Updates", () => {
  it("invites the first Member, or says the search hides every row", () => {
    const input = {
      workspaceName: "Harbor Co",
      currentUserId: "me",
      ownerName: "Sam Lee",
      condition: null,
      includeArchived: false,
      purchasedSeats: null,
      memberships: [],
    };
    expect(composePeople(input).emptyState).toMatchObject({ kind: "none", title: "Invite your first Member" });
    expect(composePeople({ ...input, filterQuery: "zzz" }).emptyState).toMatchObject({
      kind: "filtered",
      title: "No Members match “zzz”",
      clearLabel: "Clear search",
    });
  });

  it("does not tell a reader who cannot invite to use Invite", () => {
    const input = {
      workspaceName: "Harbor Co",
      currentUserId: "me",
      ownerName: "Sam Lee",
      condition: null,
      includeArchived: false,
      purchasedSeats: null,
      memberships: [],
    };
    expect(composePeople(input).emptyState?.copy).toContain("Use Invite above");
    const cannot = composePeople({ ...input, canInvite: false }).emptyState;
    expect(cannot?.kind).toBe("none");
    expect(cannot?.copy).not.toMatch(/Invite/);
    expect(cannot?.title).not.toMatch(/Invite/);
    expect(v2("V2People.tsx")).toContain("canInvite: !readOnly && canManage");
  });

  it("invites the first paired Device", () => {
    const page = composeDevices({
      now: NOW,
      workspaceName: "Harbor Co",
      condition: null,
      pairing: { pending: false, code: null, expiresAt: null },
      devices: [],
    });
    expect(page.empty).toBe(true);
    expect(page.emptyState).toMatchObject({ kind: "none", title: "Pair your first Device" });
    expect(page.pairAllowed).toBe(true);
  });

  it("shows no Pair button on an empty Devices page when the Workspace is Read-only", () => {
    const page = composeDevices({
      now: NOW,
      workspaceName: "Harbor Co",
      condition: "Read-only",
      pairing: { pending: false, code: null, expiresAt: null },
      devices: [],
    });
    expect(page.pairAllowed).toBe(false);
    expect(v2("V2Devices.tsx")).toMatch(/page\.pairAllowed \? \(\s*<Button[\s\S]*?Pair a device/);
  });

  it("widens the Daily Updates Range one step, and stops at 30 days", () => {
    expect(widerDailyUpdateRange("1")).toBe("7");
    expect(widerDailyUpdateRange("7")).toBe("14");
    expect(widerDailyUpdateRange("14")).toBe("30");
    expect(widerDailyUpdateRange("30")).toBeNull();
  });

  it("separates no Daily Updates from filters hiding them", () => {
    const input = {
      now: NOW,
      workspaceName: "Harbor Co",
      ownerName: "Sam Lee",
      canView: true,
      kpis: null,
      submittedToday: [],
      missingToday: [],
      updates: [],
      filterQuery: "",
      statusFilter: "all",
      memberFilter: "all",
    };
    // A short Range shows the Range state: older Daily Updates may exist outside it.
    expect(composeTeamDailyUpdates({ ...input, rangeDays: "7" })).toMatchObject({
      emptyState: {
        kind: "range",
        title: "No Daily Updates in the last 7 days",
        copy: "Only this Range is shown. Widen it to look further back.",
        widenLabel: "Show last 14 days",
      },
    });
    expect(composeTeamDailyUpdates({ ...input, rangeDays: "1" })).toMatchObject({
      emptyState: { kind: "range", title: "No Daily Updates today", widenLabel: "Show last 7 days" },
    });
    expect(composeTeamDailyUpdates({ ...input, rangeDays: "14" }).emptyState?.widenLabel).toBe("Show last 30 days");
    // Last 30 days is the widest Range on offer.
    expect(composeTeamDailyUpdates({ ...input, rangeDays: "30" })).toMatchObject({
      emptyState: { kind: "none", title: "No Daily Updates yet" },
    });
    const filtered = composeTeamDailyUpdates({ ...input, rangeDays: "7", statusFilter: "blocked" });
    expect(filtered.emptyState).toMatchObject({ kind: "filtered", title: "No Daily Updates match these filters" });
  });
});

describe("Gating the primary action", () => {
  it("shows New Client, New Project and New Opportunity on an empty state only to a reader who may create", () => {
    for (const [file, label] of [
      ["V2Clients.tsx", "New Client"],
      ["V2Projects.tsx", "New Project"],
      ["V2Opportunities.tsx", "New Opportunity"],
    ] as const) {
      const source = v2(file);
      expect(source, file).toMatch(new RegExp(`readOnly \\? undefined : \\(\\s*<Button[\\s\\S]*?${label}`));
    }
  });
});

describe("Analytics and Today sections", () => {
  it("keep one compact in-card line (V2CompactEmpty) and never the designed state", () => {
    for (const file of ["V2Analytics.tsx", "V2Today.tsx"]) {
      const source = v2(file);
      expect(source).toContain("<V2CompactEmpty");
      // Analytics draws its refusal with it, and nothing else.
      const designed = source.match(/<V2EmptyState/g) ?? [];
      expect(designed, file).toHaveLength(file === "V2Analytics.tsx" ? 1 : 0);
    }
    expect(v2("V2Analytics.tsx")).toContain('<V2EmptyState icon="access"');
  });
});
