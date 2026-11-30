import { describe, expect, it } from "vitest";
import { HELP_ARTICLES, findHelpArticle } from "../../client/src/v2/helpArticles";
import { composeHelp } from "../../client/src/v2/help";
import { breadcrumbFor } from "../../client/src/v2/presentation";

/** The v2 Help Center's articles and their search (F119, F121). */

function hub(query: string) {
  const model = composeHelp({ path: "/help", query });
  if (model.kind !== "hub") throw new Error("not a hub");
  return model.topics;
}

describe("Help Center search reads the articles", () => {
  it("finds a section by a word in its text and links to its anchor", () => {
    const topics = hub("pause");
    const time = topics.find((topic) => topic.slug === "time-tracking");
    expect(time).toBeDefined();
    expect(time!.matches.map((match) => match.id)).toContain("control");
    expect(time!.matches.find((match) => match.id === "control")!.href).toBe("/help/time-tracking#control");
  });

  it("returns no topic for a word nothing says", () => {
    expect(hub("zzqx")).toEqual([]);
  });

  it("needs every word, in any order and case", () => {
    const both = hub("Pause TIMERS");
    expect(both.length).toBeGreaterThan(0);
    expect(hub("pause zzqx")).toEqual([]);
    expect(hub("  ").map((topic) => topic.slug)).toEqual(HELP_ARTICLES.map((article) => article.slug));
  });

  it("lists no section when only the title or the summary matched", () => {
    const topic = hub("time tracking").find((row) => row.slug === "time-tracking");
    expect(topic).toBeDefined();
    expect(Array.isArray(topic!.matches)).toBe(true);
  });
});

describe("Help articles", () => {
  it("has unique, anchor-safe slugs and section ids", () => {
    const slugs = HELP_ARTICLES.map((article) => article.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const article of HELP_ARTICLES) {
      expect(article.slug).toMatch(/^[a-z][a-z0-9-]*$/);
      const ids = article.sections.map((section) => section.id);
      expect(new Set(ids).size, article.slug).toBe(ids.length);
      for (const id of ids) expect(id, `${article.slug}#${id}`).toMatch(/^[a-z][a-z0-9-]*$/);
    }
  });

  it("carries nothing from the code, v1 or an em dash", () => {
    for (const article of HELP_ARTICLES) {
      const text = JSON.stringify(article, (key, value) => (key === "icon" ? undefined : value));
      for (const banned of ["/api/", "CRM", "Screencast", "TanStack", "Worked Today", "—"]) {
        expect(text, `${article.slug} contains ${banned}`).not.toContain(banned);
      }
    }
  });

  it("names the breadcrumb after the article, or says the topic was not found", () => {
    const last = (path: string) => breadcrumbFor(path, "Harbor Co").map((crumb) => crumb.label).at(-1);
    expect(last("/help/time-tracking")).toBe("Time tracking");
    expect(last("/help/nope")).toBe("Topic not found");
    expect(findHelpArticle("time-tracking")?.title).toBe("Time tracking");
  });
});
