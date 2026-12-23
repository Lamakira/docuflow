import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The rules in DESIGN.md that a pattern can catch. Each one is a correction the
 * owner made; DESIGN.md holds the why.
 */

const v2Dir = join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2");
const modelSources = readdirSync(v2Dir)
  .filter((name) => name.endsWith(".ts"))
  .map((name) => ({ name, source: readFileSync(join(v2Dir, name), "utf8") }));
const css = readFileSync(join(v2Dir, "tokens.css"), "utf8");

const repo = join(v2Dir, "../../..");
const files = (dir: string): string[] =>
  readdirSync(join(repo, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(`${dir}/${entry.name}`) : /\.tsx?$/.test(entry.name) ? [`${dir}/${entry.name}`] : [],
  );

/** Everything the v2 app and its emails can show. v1 screens stay as they are; the help articles are v2's too. */
const shownPaths = [
  ...files("client/src").filter(
    (path) =>
      (!path.startsWith("client/src/pages/") || path.startsWith("client/src/pages/help-center/articles/")) &&
      path !== "client/src/lib/featureFlags.ts",
  ),
  "server/email.ts",
];

/** The string literals, template parts, and JSX text of a source: what it can show, its comments left out. */
function shownText(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(join(repo, path), "utf8"), ts.ScriptTarget.Latest, true,
    path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("DESIGN.md › Copy", () => {
  it("builds no subtitle that only says '<Page> in <Workspace>.'", () => {
    const offenders = modelSources.flatMap(({ name, source }) =>
      [...source.matchAll(/subhead:\s*`[^`$]*\bin \$\{input\.workspaceName\}\.`/g)].map((match) => `${name}: ${match[0]}`),
    );
    expect(offenders).toEqual([]);
  });

  it("shows no em dash", () => {
    const offenders = shownPaths.flatMap((path) =>
      shownText(path)
        .filter((text) => /\u2014|&mdash;/.test(text))
        // Thrown to the operator before any email is built.
        .filter((text) => !text.startsWith("RESEND_API_KEY"))
        .map((text) => `${path}: ${text.trim()}`),
    );
    expect(offenders).toEqual([]);
  });
});

describe("DESIGN.md › Surfaces", () => {
  it("never sets scrollbar-width: thin outside the Firefox fallback, which brings the arrow buttons back in Chrome", () => {
    const withoutFallbacks = css.replace(/@supports not selector\(::-webkit-scrollbar\)\s*\{[\s\S]*?\n\}/g, "");
    expect(withoutFallbacks).not.toMatch(/scrollbar-width:\s*thin/);
  });

  it("draws a capture's image only through V2CaptureImage", () => {
    const screens = readdirSync(v2Dir).filter((name) => name.endsWith(".tsx"));
    const offenders = screens.flatMap((name) => {
      const text = readFileSync(join(v2Dir, name), "utf8");
      const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const found = text.includes("Image no longer kept") ? [`${name}: writes the copy by hand`] : [];
      const visit = (node: ts.Node) => {
        if (
          name !== "V2CaptureImage.tsx" &&
          (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
          node.tagName.getText() === "img" &&
          /time-tracking\/screenshots|imageSrc/.test(node.getText())
        ) {
          found.push(`${name}: ${node.getText()}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return found;
    });
    expect(offenders).toEqual([]);
  });
});

describe("DESIGN.md › Spacing & layout", () => {
  const screens = readdirSync(v2Dir)
    .filter((name) => name.endsWith(".tsx") && name !== "V2PageHead.tsx")
    .map((name) => ({ name, source: readFileSync(join(v2Dir, name), "utf8") }));
  /** Not pages: a card on its own, and the File viewer's bar. */
  const ownTitle = new Set(["V2FirstWorkspace.tsx", "V2InvitationAccept.tsx", "V2WorkspaceChooser.tsx", "V2FileViewer.tsx"]);

  it("draws every page's head with V2PageHead", () => {
    const offenders = screens
      .filter(({ name, source }) => !ownTitle.has(name) && /className="df-title|df-page-head|df-head-chip/.test(source))
      .map(({ name }) => name);
    expect(offenders).toEqual([]);
    expect(screens.filter(({ source }) => source.includes("<V2PageHead")).length).toBeGreaterThan(18);
  });

  it("puts the line about a page in its head, never in a note under it", () => {
    for (const { name, source } of screens) {
      expect(source, name).not.toMatch(/^( *)<V2PageHead\b(?:[^\n]*\/>\n|[\s\S]*?\n\1\/>\n)\s*(?:\{[\w.!&| ]+\? \(\s*)?<p className="df-(?:note|subhead)/m);
    }
  });

  it("gives one or two filters no row of their own: they sit in the head", () => {
    // Bars inside a card or under a section's title, not a page's.
    const inSections = new Set(["V2BackOfficeDisputes.tsx", "V2BackOfficeAccess.tsx"]);
    for (const { name, source } of screens.filter((screen) => !inSections.has(screen.name))) {
      for (const [bar] of source.matchAll(/^( *)<div className="df-filter-bar[^"]*">\n[\s\S]*?\n\1<\/div>/gm)) {
        const controls = bar.match(/<(?:V2FilterSelect|V2ProjectPicker|FilterCheck)\b|className="df-filter-input"/g) ?? [];
        expect(controls.length, name).toBeGreaterThan(2);
      }
    }
  });

  it("gives the title's line the height of a button, and the chip no border", () => {
    const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.>]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
    expect(rule(".df-page-head-title")).toMatch(/min-height:\s*var\(--df-control-h\)/);
    expect(rule(".df-page-head-title > .df-title")).toMatch(/line-height:\s*var\(--df-control-h\)/);
    expect(rule(".df-head-chip")).not.toMatch(/border:/);
    expect(rule(".df-head-chip")).toMatch(/color:\s*var\(--df-case-ink\);/);
    expect(rule(".df-page-head .df-subhead")).toMatch(/margin:\s*0/);
  });

  it("starts the top bar's breadcrumb on the page title's edge: the bar keeps the page's inline padding", () => {
    const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.>]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
    const pageInline = rule(".df-page").match(/padding:\s*\S+\s+(var\(--df-space-\d\))/)?.[1];
    const barInline = rule(".df-command").match(/padding:\s*0\s+(var\(--df-space-\d\))/)?.[1];
    expect(pageInline).toBeTruthy();
    expect(barInline).toBe(pageInline);
  });

  it("starts the first tab's label on the page title's edge: tabs carry no inline padding", () => {
    const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.>[\]="]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
    expect(rule(".df-tab")).toMatch(/padding:\s*var\(--df-space-\d\) 0;/);
    expect(rule('.df-v2 .df-tab[role="tab"]')).toMatch(/padding:\s*var\(--df-space-\d\) 0;/);
    expect(rule(".df-tabs")).toMatch(/gap:\s*var\(--df-space-\d\)/);
  });

  it("gives every description, note and hint one reading width", () => {
    expect(css.match(/--df-measure:\s*\d+ch;/g)?.length).toBe(1);
    for (const selector of [".df-subhead", ".df-note", ".df-card-sub", ".df-form-actions > .df-form-note", ".df-billing-lead", ".df-policy-hint", ".df-danger-copy", ".df-refusal"]) {
      const body = css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.>]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
      expect(body, selector).toMatch(/max-width:\s*var\(--df-measure\)/);
    }
  });
});
