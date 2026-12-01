import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** The top bar review (F151-F155): the Timer's Start panel, names, breadcrumb, one height, type on the scale. */

const v2Dir = join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2");
const chip = readFileSync(join(v2Dir, "V2TimerChip.tsx"), "utf8");
const bar = readFileSync(join(v2Dir, "V2CommandBar.tsx"), "utf8");
const css = readFileSync(join(v2Dir, "tokens.css"), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`missing rule ${selector}`);
  return match[1];
}

describe("the Timer chip's Start panel (F151)", () => {
  it("opens a Popover to choose the Project and Task instead of toasting", () => {
    expect(chip).toMatch(/<Popover open=\{startOpen\}/);
    expect(chip).toContain('data-testid="v2-timer-start-panel"');
    expect(chip).toContain("<V2ProjectPicker");
    expect(chip).toContain("timerProjectOptions(projects)");
    for (const text of ["Start a Timer", "Choose a Project.", "Choose a Task.", "Add a Task", "Loading Tasks…", "Starting…"]) {
      expect(chip).toContain(text);
    }
    expect(chip).not.toContain("Choose a Project before starting the Timer.");
    expect(chip).not.toContain("Choose a Task before starting the Timer.");
  });
});

describe("the Timer buttons say what they run (F152)", () => {
  it("names the Task or Project on pause, resume and stop", () => {
    for (const text of ["Pause Timer on", "Resume Timer on", "Stop Timer on"]) expect(chip).toContain(text);
    expect(chip).toContain('timerLabel("stop", runningOn)');
  });
});

describe("the breadcrumb (F153)", () => {
  it("is named, marks the current page and hides its separators", () => {
    expect(bar).toContain('aria-label="Breadcrumb"');
    expect(bar).toContain('aria-current="page"');
    expect(bar).toMatch(/<span aria-hidden="true"[^>]*>\s*\/\s*<\/span>/);
  });
});

describe("one height and type on the scale (F154, F155)", () => {
  it("makes the control height 34px and gives the search and the chip that height", () => {
    expect(css).toMatch(/--df-control-h:\s*34px;/);
    expect(rule(".df-search")).toMatch(/height:\s*var\(--df-control-h\)/);
    expect(rule(".df-chip")).toMatch(/height:\s*var\(--df-control-h\)/);
    expect(rule(".df-chip .df-chip-main")).toMatch(/height:\s*100%/);
  });

  it("keeps the narrow bar's icon buttons square", () => {
    const narrow = css.slice(css.indexOf("@container (max-width: 760px)"));
    expect(narrow).toMatch(/\.df-command \.df-search \{[^}]*width:\s*var\(--df-control-h\)/);
    expect(narrow).toMatch(/\[data-testid="v2-ask"\] \{[^}]*width:\s*var\(--df-control-h\)/);
  });

  it("sets the bar's text on the type scale", () => {
    expect(rule(".df-search-label")).toMatch(/font-size:\s*var\(--df-text-2\)/);
    expect(chip).not.toMatch(/fontSize:\s*(11\.5|9\.5)/);
    expect(chip).toContain('"var(--df-text-2)"');
    expect(chip).toContain('"var(--df-text-1)"');
  });
});

describe("search label box", () => {
  it("sizes the one-line box at the label's size, so the label sits centred", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2/tokens.css"), "utf8");
    expect(css).toMatch(/\.df-search-fit \{[^}]*font-size: var\(--df-text-2\)[^}]*height: 1\.4em/);
  });
});
