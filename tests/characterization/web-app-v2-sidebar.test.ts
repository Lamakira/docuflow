import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NAV_ICONS } from "../../client/src/v2/icons";
import { V2_NAV, memberCountLabel } from "../../client/src/v2/presentation";

/**
 * The Workspace sidebar review (F144-F150): the rail is the shadcn Sidebar,
 * dressed as the hand-made one was.
 */

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const rail = read("client/src/v2/V2Rail.tsx");
const shell = read("client/src/v2/V2Shell.tsx");
const sidebar = read("client/src/components/ui/sidebar.tsx");
// Comments out, so a comment above a rule is not read as part of its selector.
const css = read("client/src/v2/tokens.css").replace(/\/\*[\s\S]*?\*\//g, "");

type Rule = { selectors: string[]; body: string };

function rules(source: string): Rule[] {
  return [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1].split(",").map((selector) => selector.trim()),
    body: match[2],
  }));
}

function rule(selector: string): string {
  const found = rules(css).filter((entry) => entry.selectors.includes(selector));
  if (found.length === 0) throw new Error(`missing rule ${selector}`);
  return found.map((entry) => entry.body).join("\n");
}

/** The bodies of every `@media (prefers-reduced-motion: reduce)` block. */
function reducedMotion(): string {
  const parts: string[] = [];
  let at = css.indexOf("@media (prefers-reduced-motion: reduce)");
  while (at !== -1) {
    let depth = 0;
    let end = css.indexOf("{", at);
    for (let i = end; i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      if (css[i] === "}") depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
    parts.push(css.slice(at, end + 1));
    at = css.indexOf("@media (prefers-reduced-motion: reduce)", end);
  }
  return parts.join("\n");
}

describe("the Workspace rail is the shadcn Sidebar (F150)", () => {
  it("builds the rail from the Sidebar, with tooltips and the current page marked", () => {
    expect(rail).toContain('from "@/components/ui/sidebar"');
    expect(rail).toContain('collapsible="icon"');
    expect(rail).toContain("<SidebarMenuButton");
    expect(rail).toContain('aria-current={active ? "page" : undefined}');
    expect(rail).toContain("tooltip=");
    expect(rail).not.toContain("title={gate");
    expect(rail).not.toContain("title={item.label}");
    expect(rail).not.toContain("<aside");
  });

  it("lets the Sidebar draw the phone drawer, and offers a skip link (F144, F146)", () => {
    expect(shell).not.toContain("df-nav-scrim");
    expect(shell).toContain("mobile=");
    expect(shell).toContain("openMobile=");
    expect(shell).toContain("onOpenMobileChange=");
    expect(shell).toContain("Skip to content");
    expect(shell).toContain('id="df-main"');
    expect(shell).toMatch(/useReturnFocus\(navOpen\)/);
    expect(rail).toContain('mobileTitle="Navigation"');
  });

  it("opens the Workspace menu from the collapsed tile, with no orphan separator (F145, F149)", () => {
    expect(rail).toMatch(
      /<DropdownMenuTrigger asChild>\s*<button[^>]*aria-label=\{`\$\{name\}, switch Workspace`\}/,
    );
    expect(rail).toMatch(
      /switcher\.others\.length > 0 \? <DropdownMenuSeparator className="df-menu-separator" \/> : null/,
    );
  });

  it("tells Clients from People by their icon (F145)", () => {
    expect(NAV_ICONS.clients).not.toBe(NAV_ICONS.people);
  });

  it("writes the copy plainly (F149)", () => {
    const labels = V2_NAV.map((section) => section.label).filter(Boolean);
    expect(labels).toContain("Time and activity");
    for (const label of labels) expect(label).not.toContain("&");
    expect(memberCountLabel(1)).toBe("1 member");
    expect(memberCountLabel(3)).toBe("3 members");
  });

  it("dresses the rail: readable labels, a real collapse target, a skip link, still motion when asked", () => {
    expect(rule(".df-group-label")).toMatch(/color:\s*var\(--df-archive-slate\)/);
    const collapse = rule(".df-rail-collapse");
    expect(collapse).toMatch(/min-width:\s*28px/);
    expect(collapse).toMatch(/min-height:\s*28px/);
    expect(rule(".df-skip-link")).toMatch(/position:\s*fixed/);
    expect(rule(".df-v2 .df-skip-link:focus-visible")).toMatch(/outline:\s*2px solid var\(--df-amber\)/);
    // The Sidebar shows itself from 768px; v2's desktop layout starts at 640px.
    expect(rule('.df-shell[data-chrome="desktop"] > [data-slot="sidebar"]')).toMatch(/display:\s*block/);
    expect(rule('.df-v2.df-rail[data-slot="sidebar-container"]')).toMatch(/transition-duration:\s*var\(--duration-press\)/);
    expect(reducedMotion()).toMatch(
      /\.df-shell > \[data-slot="sidebar"\] > \[data-slot="sidebar-gap"\],\s*\.df-v2\.df-rail\[data-slot="sidebar-container"\]\s*\{\s*transition:\s*none;/,
    );
  });

  it("lets the app own the phone breakpoint and the drawer's focus", () => {
    expect(sidebar).toMatch(/\bmobile\?: boolean/);
    expect(sidebar).toMatch(/\bopenMobile\?: boolean/);
    expect(sidebar).toMatch(/\bonOpenMobileChange\?: \(open: boolean\) => void/);
    expect(sidebar).toContain("const isMobile = mobile ?? viewportMobile");
    expect(sidebar).toContain("onCloseAutoFocus={onCloseAutoFocus}");
    expect(sidebar).toContain("<SheetTitle>{mobileTitle}</SheetTitle>");
  });
});

describe("sidebar tooltips and help copy", () => {
  it("delays the first tooltip instead of opening every one at once", () => {
    expect(read("client/src/components/ui/sidebar.tsx")).not.toContain("<TooltipProvider delayDuration={0}>");
  });

  it("names the section the same way in the help article", () => {
    expect(read("client/src/v2/helpArticles.ts")).not.toContain("Time & activity");
  });
});

describe("collapsed sidebar names", () => {
  it("keeps each destination's name for screen readers when collapsed, instead of dropping it", () => {
    expect(rail).not.toMatch(/\{!collapsed \? \(?\s*<span[^>]*>\s*\{item\.label\}/);
    expect(rail.match(/className=\{collapsed \? "df-sr-only" : undefined\}/g)?.length).toBe(2);
  });

  it("keeps the collapsed Workspace tile's initials light on the ink tile", () => {
    // The initials sit in a span: v2's button reset (`color: inherit`) outranks `.df-tile` on a button.
    expect(rail).toMatch(/className="df-rail-ws-tile"[\s\S]{0,400}<span className="df-tile" aria-hidden="true"/);
  });
});
