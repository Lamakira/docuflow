/**
 * The desktop agent's search, when a Project is opened from the results.
 *
 * The same field filters Projects, then the open Project's Tasks. Kept as typed,
 * a search that had found the Project by its name went on to hide its Tasks.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { searchAfterOpening } from "../../desktop-agent/src/lib/searchAfterOpening";

describe("the search left after opening a Project", () => {
  it("is cleared when the Project's name matched, so every Task shows", () => {
    expect(searchAfterOpening("doc", "Docuflow SaaS Project")).toBe("");
    expect(searchAfterOpening("  SAAS ", "Docuflow SaaS Project")).toBe("");
  });

  it("is kept when only a Task matched, so that Task is in view", () => {
    expect(searchAfterOpening("invoice", "Docuflow SaaS Project")).toBe("invoice");
  });

  it("stays empty without a search", () => {
    expect(searchAfterOpening("", "Docuflow SaaS Project")).toBe("");
  });

  it("is applied where the panel opens a Project from its list", () => {
    const panel = readFileSync(join(__dirname, "../../desktop-agent/src/renderer/app-v2/panels/TimerPanel.tsx"), "utf8");
    expect(panel).toMatch(/setSearch\(searchAfterOpening\(search, project\.name\)\);\s*setOpenProjectId\(project\.id\);/);
  });
});
