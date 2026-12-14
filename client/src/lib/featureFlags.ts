/**
 * Feature Flags — client-side
 *
 * Single source of truth for all feature gates.
 *
 * HOW TO USE
 *   import { flags } from "@/lib/featureFlags";
 *   if (flags.screencasts) { ... }
 *
 * HOW TO CHANGE
 *   - Edit the `dev` / `prod` values below.
 *   - To force a value in all envs, set both to the same value.
 *   - To override locally without committing: set VITE_FLAG_<NAME>=true|false
 *     in your .env.local file (e.g. VITE_FLAG_SCREENCASTS=false).
 *
 * ENVIRONMENT DETECTION
 *   dev  = Vite dev server (import.meta.env.DEV === true)
 *   prod = production build (import.meta.env.PROD === true)
 *
 * FLAGS
 *   screencasts          Show the Screencasts tab and page
 *   desktopWidget        Floating always-on-top timer widget in Electron
 *   screenshotCompression  WebP compression on screenshot upload (server-side)
 *   webAppV2             Parallel v2 authenticated chrome (ADR-0003, #171)
 *   askDocuflow          Ask DocuFlow button, panel and help text in the v2 chrome (temporary)
 */

interface FlagDef {
  dev: boolean;
  prod: boolean;
  description: string;
}

export const FLAG_DEFS = {
  screencasts: {
    dev: true,
    prod: true,
    description: "Screencasts tab and page — screenshot timeline viewer",
  },
  desktopWidget: {
    dev: true,
    prod: true,
    description: "Floating always-on-top timer widget in Electron desktop agent",
  },
  screenshotCompression: {
    dev: true,
    prod: true,
    description: "Server-side WebP compression + 1920px resize on screenshot upload via sharp",
  },
  webAppV2: {
    // On in production too since 2026-10-22: production already ran v2 through
    // VITE_FLAG_WEB_APP_V2, and a build missing that variable would have served
    // every signed-in User the v1 screens without a word. v1 is opt-in now.
    dev: true,
    prod: true,
    description: "Parallel v2 authenticated chrome — Today, rail, command bar",
  },
  askDocuflow: {
    // Off everywhere until Ask answers from every record it names and its panel is finished.
    // Temporary: delete this flag and its reads when the feature is complete.
    dev: false,
    prod: false,
    description: "Ask DocuFlow button, panel and help text in the v2 chrome",
  },
} satisfies Record<string, FlagDef>;

export type FeatureFlag = keyof typeof FLAG_DEFS;

const env = import.meta.env.PROD ? "prod" : "dev";

export function flagEnvKey(name: string): string {
  return `VITE_FLAG_${name.replace(/([A-Z])/g, "_$1").toUpperCase()}`;
}

export function resolveFlagValue(
  def: FlagDef,
  environment: "dev" | "prod",
  override: string | undefined,
): boolean {
  if (override === "true") return true;
  if (override === "false") return false;
  return def[environment];
}

function resolveFlag(name: FeatureFlag): boolean {
  const override = import.meta.env[flagEnvKey(name)];
  return resolveFlagValue(FLAG_DEFS[name], env, typeof override === "string" ? override : undefined);
}

/** Resolved flag values for the current environment. */
export const flags = Object.fromEntries(
  (Object.keys(FLAG_DEFS) as FeatureFlag[]).map((k) => [k, resolveFlag(k)])
) as Record<FeatureFlag, boolean>;

/** Type-safe check for a single flag. */
export function isEnabled(flag: FeatureFlag): boolean {
  return flags[flag];
}
