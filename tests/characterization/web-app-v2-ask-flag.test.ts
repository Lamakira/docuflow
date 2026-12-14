// 2026-12-14: Ask DocuFlow is hidden behind VITE_FLAG_ASK_DOCUFLOW until it is
// complete. Delete this file with the flag.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { FLAG_DEFS, flagEnvKey, resolveFlagValue } from "../../client/src/lib/featureFlags";
import { HELP_ARTICLES } from "../../client/src/v2/helpArticles";

const v2Dir = join(dirname(fileURLToPath(import.meta.url)), "../../client/src/v2");
const source = (name: string) => readFileSync(join(v2Dir, name), "utf8");

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

type Section = { id: string; title: string; blocks: Array<{ kind: string; text?: string; items?: string[] }> };
function sectionsOf(articles: readonly unknown[]): Section[] {
  return (articles as Array<{ sections: Section[] }>).flatMap((article) => article.sections);
}

describe("Ask DocuFlow behind the client flag", () => {
  it("is off in development and production and read from VITE_FLAG_ASK_DOCUFLOW", () => {
    expect(FLAG_DEFS.askDocuflow.dev).toBe(false);
    expect(FLAG_DEFS.askDocuflow.prod).toBe(false);
    expect(flagEnvKey("askDocuflow")).toBe("VITE_FLAG_ASK_DOCUFLOW");
    expect(resolveFlagValue(FLAG_DEFS.askDocuflow, "prod", undefined)).toBe(false);
    expect(resolveFlagValue(FLAG_DEFS.askDocuflow, "prod", "true")).toBe(true);
  });

  it("leaves the help articles without Ask DocuFlow by default", () => {
    const sections = sectionsOf(HELP_ARTICLES);
    for (const section of sections) {
      expect(section.title).not.toContain("Ask DocuFlow");
      for (const block of section.blocks) {
        expect(block.text ?? "").not.toContain("Ask DocuFlow");
        for (const item of block.items ?? []) expect(item).not.toContain("Ask DocuFlow");
      }
    }
    expect(sections.find((section) => section.id === "search")?.title).toBe("Search");
  });

  it("brings the help text back with the flag on", async () => {
    vi.stubEnv("VITE_FLAG_ASK_DOCUFLOW", "true");
    vi.resetModules();
    try {
      const { HELP_ARTICLES: on } = await import("../../client/src/v2/helpArticles");
      const search = sectionsOf(on).find((section) => section.id === "search");
      expect(search?.title).toBe("Search and Ask DocuFlow");
      expect(search?.blocks.some((block) => (block.text ?? "").includes("Ask DocuFlow"))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("gates every way in at the source", () => {
    for (const name of ["V2CommandBar.tsx", "V2AppBar.tsx"]) {
      const text = source(name);
      const gate = text.indexOf("flags.askDocuflow ?");
      expect(gate, name).toBeGreaterThan(-1);
      expect(gate, name).toBeLessThan(text.indexOf('data-testid="v2-ask"'));
    }
    expect(source("V2Today.tsx")).toContain("layout.actionBar && flags.askDocuflow");
    for (const name of ["V2Shell.tsx", "library.ts", "V2ManageAccessDialog.tsx"]) {
      expect(source(name), name).toContain("flags.askDocuflow");
    }
  });

  it("gates every other user-facing mention of Ask DocuFlow", () => {
    const allowed = ["V2ContextPanel.tsx", "chrome.ts"];
    for (const file of listFiles(v2Dir)) {
      const name = file.slice(v2Dir.length + 1);
      if (allowed.includes(name)) continue;
      const text = readFileSync(file, "utf8");
      if (!text.includes("Ask DocuFlow")) continue;
      const lines = text.split("\n").filter((line) => line.includes("Ask DocuFlow"));
      const onlyComments = lines.every((line) => /^(\/\/|\*|\/\*)/.test(line.trim()));
      if (onlyComments) continue;
      expect(text, name).toContain("flags.askDocuflow");
    }
  });
});
