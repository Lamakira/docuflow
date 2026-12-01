import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** The sliding underline of the v2 tab strips: every strip carries it, and it moves by transform alone. */

const v2Dir = join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2");
const css = readFileSync(join(v2Dir, "tokens.css"), "utf8");
const indicator = readFileSync(join(v2Dir, "V2TabIndicator.tsx"), "utf8");

const escape = (selector: string) => selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The declarations of the first rule whose selector is exactly this one ("" when none). */
const rule = (selector: string) =>
  css.match(new RegExp(`(?:^|\\n)${escape(selector)} \\{([^}]*)\\}`))?.[1] ?? "";

const strips = readdirSync(v2Dir)
  .filter((name) => name.endsWith(".tsx"))
  .flatMap((name) => {
    const source = readFileSync(join(v2Dir, name), "utf8");
    return [...source.matchAll(/<(nav|TabsList)\b[^>]*className="df-tabs"/g)].map((open) => {
      const from = open.index ?? 0;
      const end = source.indexOf(`</${open[1]}>`, from);
      return { name, body: source.slice(from, end) };
    });
  });

describe("the tab strips' sliding underline", () => {
  it("finds the five strips", () => {
    expect(strips.map((strip) => strip.name).sort()).toEqual([
      "V2Activity.tsx",
      "V2Administration.tsx",
      "V2Analytics.tsx",
      "V2Dossier.tsx",
      "V2Time.tsx",
    ]);
  });

  it.each(strips)("renders the indicator inside the strip in $name", ({ body }) => {
    expect(body).toContain("<V2TabIndicator");
  });

  it("positions one absolute bar that scales from its left edge", () => {
    expect(rule(".df-tabs")).toMatch(/position:\s*relative/);
    const bar = rule(".df-tab-indicator");
    expect(bar).toMatch(/position:\s*absolute/);
    expect(bar).toMatch(/transform-origin:\s*left/);
    expect(bar).toMatch(/background:\s*var\(--df-amber-500\)/);
  });

  it("slides on transform alone, on the on-screen curve, and stops under reduced motion", () => {
    const slide = rule('.df-tab-indicator[data-motion="slide"]');
    expect(slide).toMatch(/transition:\s*transform var\(--duration-ui\) var\(--ease-in-out\);/);
    expect(slide).not.toMatch(/transition:\s*all/);
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.df-tab-indicator\[data-motion="slide"\] \{\s*transition:\s*none;/,
    );
  });

  it("leaves the amber to the indicator: no active-tab rule underlines in amber", () => {
    for (const selector of ['.df-tab[data-active="true"]', '.df-v2 .df-tab[data-state="active"]']) {
      expect(rule(selector)).not.toMatch(/border-bottom-color:\s*var\(--df-amber-500\)/);
    }
  });

  it("listens to the pointer and the keyboard, measures on resize, and writes data-motion", () => {
    expect(indicator).toContain('"pointerdown"');
    expect(indicator).toContain('"keydown"');
    expect(indicator).toContain("ResizeObserver");
    expect(indicator).toContain("dataset.motion");
  });
});

describe("tab indicator re-measures", () => {
  it("leaves data-motion alone when a re-measure lands where the bar already goes, so a slide is not cut", () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2/V2TabIndicator.tsx"), "utf8");
    expect(src).toMatch(/if \(!moved && indicator\.style\.transform === transform\) \{\s*shownTab = tab;\s*return;/);
  });
});
