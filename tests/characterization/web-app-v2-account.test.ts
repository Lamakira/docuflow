import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_PAGE,
  accountProfileAppearance,
  accountProfileSyncPath,
  profileSignature,
  profileSyncChangedUser,
} from "../../client/src/v2/account";

const here = dirname(fileURLToPath(import.meta.url));
const css = `\n${readFileSync(join(here, "../../client/src/v2/tokens.css"), "utf8")}`;

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  const body = css.slice(start, css.indexOf("\n}", start));
  const vars: Record<string, string> = {};
  for (const m of body.matchAll(/(--df-[a-z0-9-]+):\s*([^;]+);/g)) vars[m[1]] = m[2].trim();
  return vars;
}

const light = block(".df-v2");
const dark = { ...light, ...block(".dark .df-v2") };

function resolve(vars: Record<string, string>, name: string): string {
  let value = vars[name];
  for (let i = 0; i < 5 && value?.startsWith("var("); i++) value = vars[value.slice(4, -1)];
  return value;
}

describe("account profile (#316)", () => {
  it("syncs through the profile route", () => {
    expect(accountProfileSyncPath()).toBe("/api/account/profile/sync");
    expect(ACCOUNT_PAGE).not.toHaveProperty("kicker");
    expect(ACCOUNT_PAGE.lead).toBe("Your name, photo and email show in every Workspace you belong to.");
  });

  it("signs a Clerk User so a change is visible", () => {
    expect(profileSignature(null)).toBeNull();
    expect(profileSignature(undefined)).toBeNull();
    const base = { firstName: "Ada", lastName: "Lovelace", imageUrl: "https://x/i.png", hasImage: true, primaryEmailAddress: { emailAddress: "a@x.io" } };
    const sig = profileSignature(base);
    expect(sig).toBe(profileSignature({ ...base }));
    expect(profileSignature({ ...base, firstName: "Grace" })).not.toBe(sig);
    expect(profileSignature({ ...base, lastName: "Hopper" })).not.toBe(sig);
    expect(profileSignature({ ...base, imageUrl: "https://x/j.png" })).not.toBe(sig);
    expect(profileSignature({ ...base, primaryEmailAddress: { emailAddress: "b@x.io" } })).not.toBe(sig);
    // The default avatar URL is not a photo the User set.
    expect(profileSignature({ ...base, hasImage: false, imageUrl: "https://x/a" })).toBe(
      profileSignature({ ...base, hasImage: false, imageUrl: "https://x/b" }),
    );
    expect(profileSignature({})).not.toBeNull();
  });

  it.each([
    ["light", light, accountProfileAppearance("light")],
    ["dark", dark, accountProfileAppearance("dark")],
  ] as const)("%s appearance equals the tokens", (_mode, vars, appearance) => {
    const v = appearance.variables as Record<string, string>;
    expect(v.colorBackground).toBe(resolve(vars, "--df-card-white"));
    expect(v.colorForeground).toBe(resolve(vars, "--df-case-ink"));
    expect(v.colorMutedForeground).toBe(resolve(vars, "--df-archive-slate"));
    expect(v.colorPrimary).toBe(resolve(vars, "--df-case-ink"));
    expect(v.colorPrimaryForeground).toBe(resolve(vars, "--df-on-ink"));
    expect(v.colorDanger).toBe(resolve(vars, "--df-destructive"));
    expect(v.colorSuccess).toBe(resolve(vars, "--df-signed-off"));
    expect(v.colorBorder).toBe(resolve(vars, "--df-divider"));
    expect(v.colorInput).toBe(resolve(vars, "--df-card-white"));
    expect(v.colorInputForeground).toBe(resolve(vars, "--df-case-ink"));
    expect(v.colorRing).toBe(resolve(vars, "--df-amber"));
    expect(v.colorNeutral).toBe(resolve(vars, "--df-case-ink"));
    expect(v.colorMuted).toBe(resolve(vars, "--df-cold-stock"));
    expect(v.borderRadius).toBe(resolve(vars, "--df-radius-3"));
    expect(v.fontFamily).toBe("Switzer, system-ui, sans-serif");
    const elements = appearance.elements as Record<string, Record<string, string>>;
    expect(elements.profileSection__danger).toEqual({ display: "none" });
    expect(elements.cardBox.boxShadow).toBe("none");
    // Clerk's fixed card height leaves most of a three-row profile empty.
    expect(elements.cardBox.height).toBe("auto");
    // The provider's own `Account` header is hidden: the page has its own head.
    expect(elements.navbar).toEqual({ "& h1, & h1 + p": { display: "none" } });
    // Badges (`Primary`, `Default`, `This device`) wear slate on the card, 4.5:1 in both modes.
    expect(elements.badge).toEqual({
      color: resolve(vars, "--df-archive-slate"),
      backgroundColor: "transparent",
      border: `1px solid ${resolve(vars, "--df-divider")}`,
    });
    expect(elements.cardBox.border).toContain(resolve(vars, "--df-divider"));
    // Clerk's primary action reads like `.df-btn.bg-primary`: amber fill, ink text.
    expect(elements.formButtonPrimary).toMatchObject({
      backgroundColor: resolve(vars, "--df-amber-500"),
      borderColor: resolve(vars, "--df-amber-600"),
      color: resolve(vars, "--df-fill-ink"),
    });
  });
});

describe("profile sync invalidates only on change", () => {
  const cached = { firstName: "Ada", lastName: "Lovelace", email: "a@x.io", profileImageUrl: null };

  it("keeps the cache when nothing differs, and refreshes when it is empty or differs", () => {
    expect(profileSyncChangedUser(cached, { ...cached, id: "u1" })).toBe(false);
    expect(profileSyncChangedUser(undefined, cached)).toBe(true);
    expect(profileSyncChangedUser(cached, { ...cached, firstName: "Grace" })).toBe(true);
    expect(profileSyncChangedUser(cached, { ...cached, lastName: "Hopper" })).toBe(true);
    expect(profileSyncChangedUser(cached, { ...cached, email: "b@x.io" })).toBe(true);
    expect(profileSyncChangedUser(cached, { ...cached, profileImageUrl: "https://x/i.png" })).toBe(true);
  });
});

describe("the Account page source (settings review F129, F131 to F136)", () => {
  const read = (path: string) => readFileSync(join(here, "../..", path), "utf8");
  const page = read("client/src/v2/V2Account.tsx");

  it("shows only the failed state when the deletion read fails, with no stand-in", () => {
    expect(page).not.toContain("ownedWorkspaces: []");
    expect(page).toContain("isError || !page");
    expect(page).toContain('title="Account deletion could not be loaded"');
    expect(page).toContain('testId="v2-account-load-failed"');
    const failed = page.slice(page.indexOf("isError || !page"), page.indexOf(") : ("));
    expect(failed).not.toContain("v2-account-grace");
    expect(failed).not.toContain("<form");
  });

  it("offers no confirm form while Workspaces block, and validates on press", () => {
    expect(page).toContain('page.action === "blocked"');
    expect(page).toContain("Transfer or delete the Workspaces above first.");
    expect(page).toContain("Type ${page.confirmPhrase} to confirm.");
    expect(page).toContain("Type ${row.workspaceName} exactly as shown to delete it.");
    expect(page).toContain("confirmName.trim() !== row.workspaceName");
    expect(page).toContain("confirmName: confirmName.trim()");
    expect(page).toContain("aria-invalid");
    expect(page).toContain("aria-describedby");
    expect(page).not.toContain("placeholder=");
    expect(page).not.toMatch(/<input\b/);
  });

  it("wears destructive on both deletions and confirms the transfer with no preselected successor", () => {
    expect(page).toMatch(/variant="destructive"[^>]*data-testid="v2-account-start"/);
    expect(page).toMatch(/variant="destructive"[\s\S]{0,120}v2-account-delete-/);
    expect(page).toContain("<DestructiveConfirm");
    expect(page).toContain('tone="neutral"');
    expect(page).toContain("Choose the new Owner first.");
    expect(page).toContain('useState("")');
    expect(page).not.toContain("members[0]");
    expect(page).not.toContain("df-account-workspace-count");
    expect(page).not.toContain("df-account-kicker");
  });

  it("titles the cards under the deletion heading as h3", () => {
    expect(page).not.toMatch(/<h2 className="df-card-title"/);
    expect(page).toContain('<h3 className="df-card-title"');
  });

  it("opens Security from the second-factor screen", () => {
    expect(read("client/src/v2/V2SupportAccess.tsx")).toContain('href="/account#/security"');
  });

  it("keeps the confirm label readable and drops the count and kicker rules", () => {
    expect(css).not.toContain(".df-account-workspace-count");
    expect(css).not.toContain(".df-account-kicker");
    const label = css.slice(css.indexOf("\n.df-account-confirm-label {"));
    expect(label.slice(0, label.indexOf("}"))).toContain("--df-archive-slate");
  });
});
