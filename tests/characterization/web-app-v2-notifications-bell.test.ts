import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { notificationsButtonLabel, unreadBadgeText } from "../../client/src/v2/chrome";

/**
 * The notifications bell and its panel (F137-F143): one shared bell, a pill count,
 * a panel that opens over the page, honest list states, unread that is not only colour.
 */

const here = dirname(fileURLToPath(import.meta.url));
const v2 = join(here, "../../client/src/v2");
const read = (name: string) => readFileSync(join(v2, name), "utf8");
const css = read("tokens.css").replace(/\/\*[\s\S]*?\*\//g, "");
const v2Files = readdirSync(v2)
  .filter((name) => name.endsWith(".tsx"))
  .map((name) => ({ name, source: read(name) }));

/** The declarations of the first rule whose selector is exactly `selector`. */
function rule(selector: string, from = css): string {
  const escaped = selector.replace(/[.>()\[\]:="\-,]/g, "\\$&").replace(/ /g, "\\s+");
  return from.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
}

describe("the bell's label and count", () => {
  it("says the real count in its accessible name", () => {
    expect(notificationsButtonLabel(0)).toBe("Notifications");
    expect(notificationsButtonLabel(1)).toBe("Notifications, 1 unread");
    expect(notificationsButtonLabel(150)).toBe("Notifications, 150 unread");
  });

  it("draws nothing at zero and 99+ above 99", () => {
    expect(unreadBadgeText(0)).toBeNull();
    expect(unreadBadgeText(5)).toBe("5");
    expect(unreadBadgeText(100)).toBe("99+");
  });
});

describe("one shared bell", () => {
  it("refuses a hand-written bell, count query or badge", () => {
    for (const { name, source } of v2Files) {
      if (name === "V2NotificationsButton.tsx") continue;
      expect(source, name).not.toContain("<BellIcon");
      expect(source, name).not.toMatch(/useQuery[^(]*\([\s\S]{0,200}?\/api\/notifications\/unread-count/);
    }
    for (const { name, source } of v2Files) {
      expect(source, name).not.toMatch(/\bdf-badge\b/);
    }
    expect(css).not.toMatch(/\.df-badge\b/);
    const bell = read("V2NotificationsButton.tsx");
    expect(bell).toContain("<BellIcon");
    expect(bell).toContain("/api/notifications/unread-count");
  });

  it("keeps the count fresh and says whether the panel is open", () => {
    const bell = read("V2NotificationsButton.tsx");
    expect(bell).toContain("refetchInterval");
    expect(bell).toContain("refetchOnWindowFocus: true");
    expect(bell).toContain("staleTime: 0");
    expect(bell).toContain("aria-expanded");
  });

  it("both bars use it", () => {
    expect(read("V2CommandBar.tsx")).toContain("<V2NotificationsButton");
    expect(read("V2AppBar.tsx")).toContain("<V2NotificationsButton");
  });
});

describe("the bell's CSS", () => {
  it("draws the count as a pill at least as wide as it is tall", () => {
    const badge = rule(".df-v2 button .df-count-badge");
    expect(badge).toMatch(/border-radius:\s*999px/);
    expect(badge).toMatch(/min-width:\s*18px/);
    expect(badge).toMatch(/height:\s*18px/);
  });

  it("gives the sheet's close a target of at least 24px", () => {
    const close = rule(".df-v2 .df-sheet-close");
    const size = (prop: string) => Number(close.match(new RegExp(`(?:^|[\\s;])${prop}:\\s*(\\d+)px`))?.[1]);
    expect(size("width")).toBeGreaterThanOrEqual(24);
    expect(size("height")).toBeGreaterThanOrEqual(24);
  });

  it("opens the context sheets quickly and only fades under reduced motion", () => {
    const open = rule('.df-v2:is(.df-context-drawer, .df-context-sheet)[data-state="open"]');
    expect(open).toContain("var(--duration-ui)");
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce) {\n  .df-v2.df-context-sheet"));
    const block = reduced.match(/\.df-v2:is\(\.df-context-drawer, \.df-context-sheet\)\[data-state\]\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(block).toMatch(/--tw-enter-translate-x:\s*0/);
    expect(block).toMatch(/--tw-exit-translate-x:\s*0/);
  });
});

describe("the panel opens over the page", () => {
  const shell = read("V2Shell.tsx");

  it("renders the panel only inside the Sheet, from the right on desktop", () => {
    expect(shell).not.toMatch(/surface\.kind === "side-panel" \? \(/);
    expect(shell).toMatch(/side=\{[^}]*"right"[^}]*\}/);
    expect(shell).toContain("df-context-drawer");
    expect(shell.match(/<V2ContextPanel/g)).toHaveLength(1);
  });
});

describe("the panel's list", () => {
  const panel = read("V2ContextPanel.tsx");

  it("refreshes on open, tells loading and failure from empty, marks unread without colour", () => {
    expect(panel).toContain('refetchOnMount: "always"');
    expect(panel).toContain("V2LoadFailed");
    expect(panel).toContain("Loading notifications…");
    expect(panel).toContain("df-notice-dot");
    expect(panel).not.toContain("Inbox\n");
    expect(panel).not.toMatch(/["'>]Inbox["'<]/);
    expect(panel).not.toContain("df-panel-close");
  });
});

describe("Notifications panel focus on open", () => {
  it("focuses the inbox itself, not its first control (an Email toggle while the list loads)", () => {
    const shell = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2/V2Shell.tsx"), "utf8");
    const panelSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2/V2ContextPanel.tsx"), "utf8");
    expect(shell).toMatch(/onOpenAutoFocus=\{\(event\) => \{[\s\S]*?panel !== "notifications"[\s\S]*?event\.preventDefault\(\)[\s\S]*?\.df-context-sheet-body/);
    expect(panelSource).toMatch(/className="df-context-sheet-body"\s+tabIndex=\{-1\}/);
  });
});
