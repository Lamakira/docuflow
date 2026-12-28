import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeSchema } from "../../scripts/lib/schemaSnapshot";
import { loadMigrations, migrate } from "../../scripts/migrate";
import { urlForDatabase, withClient } from "../helpers/db";
import { resolveTestDatabaseUrl } from "../test-db-url";
import { requireMigrateDatabaseUrl, resolveDatabaseUrl } from "../../shared/databaseUrl";

/**
 * The journal is the only way a database gets its schema (#24), which puts two
 * things at risk that nothing else in the harness would catch:
 *
 *  - the journal drifting from `shared/schema.ts`, the source every Drizzle
 *    query is typed against. A migration someone forgot to generate makes the
 *    server query a column the database does not have.
 *  - the runner itself. Every other suite runs against a database it already
 *    built, so a runner that skipped a migration, or applied one twice, would
 *    look like a passing run.
 *
 * So: build one database from the journal, build another with `drizzle-kit
 * push` — the schema file, applied directly — and diff the two.
 *
 * What this cannot catch, by construction: DDL that reached a real database
 * without passing through this repository. Both sides here are built from the
 * repository, so a column that exists only in production is in neither. That is
 * `npm run db:verify` (`scripts/verify-schema.ts`), which diffs the journal
 * against a live database instead.
 */

const TEST_DB_URL = resolveTestDatabaseUrl();

describe("migrate credential", () => {
  it("uses DATABASE_MIGRATE_URL when set and DATABASE_URL otherwise", () => {
    expect(
      requireMigrateDatabaseUrl((name) =>
        name === "DATABASE_MIGRATE_URL"
          ? "postgresql://migrate@localhost/docuflow"
          : name === "DATABASE_URL"
            ? "postgresql://app@localhost/docuflow"
            : undefined
      )
    ).toBe("postgresql://migrate@localhost/docuflow");

    expect(
      requireMigrateDatabaseUrl((name) =>
        name === "DATABASE_URL" ? "postgresql://app@localhost/docuflow" : undefined
      )
    ).toBe("postgresql://app@localhost/docuflow");
  });

  it("ignores DATABASE_APP_URL: the application role cannot change schema", () => {
    const env: Record<string, string> = {
      DATABASE_APP_URL: "postgresql://docuflow_app@localhost/docuflow",
      DATABASE_URL: "postgresql://owner@localhost/docuflow",
    };
    expect(requireMigrateDatabaseUrl((name) => env[name])).toBe("postgresql://owner@localhost/docuflow");
    expect(
      requireMigrateDatabaseUrl((name) =>
        name === "DATABASE_MIGRATE_URL" ? "postgresql://migrate@localhost/docuflow" : env[name]
      )
    ).toBe("postgresql://migrate@localhost/docuflow");
  });
});

describe("runtime credential", () => {
  it("prefers DATABASE_APP_URL over DATABASE_URL, and leaves DATABASE_URL alone when it is unset", () => {
    const env: Record<string, string> = {
      DATABASE_APP_URL: "postgresql://docuflow_app@localhost/docuflow",
      DATABASE_URL: "postgresql://owner@localhost/docuflow",
    };
    expect(resolveDatabaseUrl((name) => env[name])).toEqual({
      url: "postgresql://docuflow_app@localhost/docuflow",
      source: "DATABASE_APP_URL",
      missing: [],
    });
    expect(resolveDatabaseUrl((name) => (name === "DATABASE_URL" ? env[name] : undefined)).source).toBe(
      "DATABASE_URL"
    );
  });
});

/** A throwaway database on the same server, created and dropped per run. */
const SCRATCH_DB = "docuflow_schema_diff";

/** The same introspection `npm run db:verify` runs, so the two cannot disagree. */
async function describeDatabase(url: string) {
  return withClient(url, describeSchema);
}

describe("migration journal", () => {
  beforeAll(async () => {
    await withClient(urlForDatabase("postgres"), async (client) => {
      await client.query(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
      await client.query(`CREATE DATABASE ${SCRATCH_DB}`);
    });

    // `drizzle-kit push` emits the columns but never the extension they need —
    // it has no notion of one. That gap is precisely why the vector DDL was
    // applied out of band for so long, and why migration 0003 carries a
    // hand-written `CREATE EXTENSION` line.
    await withClient(urlForDatabase(SCRATCH_DB), (client) =>
      client.query("CREATE EXTENSION IF NOT EXISTS vector")
    );

    // The harness sets DATABASE_APP_URL (the server runs as docuflow_app, #323),
    // and it outranks DATABASE_URL: push needs the owner, so it is blanked here.
    // Empty rather than deleted: drizzle-kit loads `.env` itself, and dotenv
    // fills a variable that is absent but never one that is set, so a
    // developer's DATABASE_APP_URL would otherwise come back.
    execFileSync("npx", ["drizzle-kit", "push", "--force"], {
      env: { ...process.env, DATABASE_APP_URL: "", DATABASE_URL: urlForDatabase(SCRATCH_DB) },
      stdio: "pipe",
    });
  }, 120_000);

  afterAll(async () => {
    await withClient(urlForDatabase("postgres"), (client) =>
      client.query(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`)
    );
  });

  it("builds the same schema shared/schema.ts declares", async () => {
    // The journal database is the one the whole suite runs against, built by
    // tests/global-setup.ts through the same runner a deploy uses.
    const fromJournal = await describeDatabase(TEST_DB_URL);
    const fromSchemaFile = await describeDatabase(urlForDatabase(SCRATCH_DB));

    expect(fromJournal.columns).toEqual(fromSchemaFile.columns);
    expect(fromJournal.indexes).toEqual(fromSchemaFile.indexes);
    expect(fromJournal.constraints).toEqual(fromSchemaFile.constraints);
  });

  it("records every migration it applied, once", async () => {
    const applied = await withClient(TEST_DB_URL, (client) =>
      client.query<{ version: string }>(
        `SELECT version FROM schema_migrations ORDER BY version`
      )
    );

    expect(applied.rows.map((row) => row.version)).toEqual(
      loadMigrations().map((migration) => migration.version)
    );
  });

  it("is a no-op once applied", async () => {
    const ran = await migrate(TEST_DB_URL);
    expect(ran).toEqual([]);
  });

  it("baselines a database that predates the journal", async () => {
    // The production cutover: a schema built by `drizzle-kit push`, with no
    // migration record at all. Baselining through 0002 records the history it
    // already has without running it, and leaves everything after it to apply
    // normally — as no-ops here, since `push` already built what they add.
    //
    // #98 dropped Teams from current schema, so push no longer creates those
    // tables. 0008/0009 still ALTER them. Restore the 0000 shape so the
    // apply path can reach 0011, which drops them, then 0012 and 0013.
    //
    // #161 dropped `users.password` and `users.last_generated_password`, so
    // push no longer creates them. 0026 still ALTERs `password`. Restore the
    // columns so the apply path can reach 0027, which drops them.
    //
    // #162 dropped `sessions`, so push no longer creates it. Restore the
    // table so the apply path can reach 0028, which drops it.
    const scratch = urlForDatabase(SCRATCH_DB);
    await withClient(scratch, (client) =>
      client.query(`
        CREATE TABLE IF NOT EXISTS "teams" (
          "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
          "name" varchar(255) NOT NULL,
          "description" text,
          "owner_id" varchar NOT NULL,
          "created_at" timestamp DEFAULT now(),
          "updated_at" timestamp DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS "team_members" (
          "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
          "team_id" varchar NOT NULL,
          "user_id" varchar NOT NULL,
          "role" varchar(20) DEFAULT 'member' NOT NULL,
          "joined_at" timestamp DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS "team_invites" (
          "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
          "team_id" varchar NOT NULL,
          "code" varchar(64) NOT NULL,
          "created_by_id" varchar NOT NULL,
          "expires_at" timestamp,
          "max_uses" integer,
          "use_count" integer DEFAULT 0 NOT NULL,
          "is_active" varchar(5) DEFAULT 'true' NOT NULL,
          "created_at" timestamp DEFAULT now(),
          CONSTRAINT "team_invites_code_unique" UNIQUE("code")
        );
        ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "password" varchar(255);
        ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_generated_password" varchar(255);
        CREATE TABLE IF NOT EXISTS "sessions" (
          "sid" varchar PRIMARY KEY NOT NULL,
          "sess" jsonb NOT NULL,
          "expire" timestamp NOT NULL
        );
      `)
    );

    const ran = await migrate(scratch, { baselineThrough: "0002_slimy_whirlwind" });

    expect(ran).toEqual([
      "0003_vector_embeddings",
      "0004_time_entries_task_id_index",
      "0005_jobs",
      "0006_square_wild_child",
      "0007_dark_sasquatch",
      "0008_giant_quasar",
      "0009_flaky_vermin",
      "0010_workspace_rls",
      "0011_drop_teams",
      "0012_colossal_nuke",
      "0013_old_butterfly",
      "0014_cooing_goblin_queen",
      "0015_loving_colonel_america",
      "0016_service_accounts",
      "0017_busy_warhawk",
      "0018_public_api_capabilities",
      "0019_skinny_firebird",
      "0020_useful_impossible_man",
      "0021_tiny_scrambler",
      "0022_mysterious_robin_chapel",
      "0023_steep_marvel_zombies",
      "0024_spotty_gideon",
      "0025_thankful_silver_sable",
      "0026_young_morg",
      "0027_confused_captain_stacy",
      "0028_volatile_thunderbolt_ross",
      "0029_pale_roland_deschain",
      "0030_solid_thundra",
      "0031_typical_rage",
      "0032_concerned_ultimates",
      "0033_yummy_crusher_hogan",
      "0034_kind_fat_cobra",
      "0035_perpetual_tattoo",
      "0036_flashy_mattie_franklin",
      "0037_flowery_spirit",
      "0038_boring_gamma_corps",
      "0039_platform_staff_access",
      "0040_back_office",
      "0041_workspace_locators",
      "0042_workspace_time_zone",
      "0043_screenshot_fingerprint",
      "0044_daily_updates_grants",
      "0045_simultaneous_timers",
      "0046_capture_image_purge",
      "0047_work_schedule",
    ]);
    const ledger = await withClient(scratch, (client) =>
      client.query<{ version: string; baselined: boolean }>(
        `SELECT version, baselined FROM schema_migrations ORDER BY version`
      )
    );
    expect(ledger.rows).toEqual([
      { version: "0000_fair_amazoness", baselined: true },
      { version: "0001_dashing_rick_jones", baselined: true },
      { version: "0002_slimy_whirlwind", baselined: true },
      { version: "0003_vector_embeddings", baselined: false },
      { version: "0004_time_entries_task_id_index", baselined: false },
      { version: "0005_jobs", baselined: false },
      { version: "0006_square_wild_child", baselined: false },
      { version: "0007_dark_sasquatch", baselined: false },
      { version: "0008_giant_quasar", baselined: false },
      { version: "0009_flaky_vermin", baselined: false },
      { version: "0010_workspace_rls", baselined: false },
      { version: "0011_drop_teams", baselined: false },
      { version: "0012_colossal_nuke", baselined: false },
      { version: "0013_old_butterfly", baselined: false },
      { version: "0014_cooing_goblin_queen", baselined: false },
      { version: "0015_loving_colonel_america", baselined: false },
      { version: "0016_service_accounts", baselined: false },
      { version: "0017_busy_warhawk", baselined: false },
      { version: "0018_public_api_capabilities", baselined: false },
      { version: "0019_skinny_firebird", baselined: false },
      { version: "0020_useful_impossible_man", baselined: false },
      { version: "0021_tiny_scrambler", baselined: false },
      { version: "0022_mysterious_robin_chapel", baselined: false },
      { version: "0023_steep_marvel_zombies", baselined: false },
      { version: "0024_spotty_gideon", baselined: false },
      { version: "0025_thankful_silver_sable", baselined: false },
      { version: "0026_young_morg", baselined: false },
      { version: "0027_confused_captain_stacy", baselined: false },
      { version: "0028_volatile_thunderbolt_ross", baselined: false },
      { version: "0029_pale_roland_deschain", baselined: false },
      { version: "0030_solid_thundra", baselined: false },
      { version: "0031_typical_rage", baselined: false },
      { version: "0032_concerned_ultimates", baselined: false },
      { version: "0033_yummy_crusher_hogan", baselined: false },
      { version: "0034_kind_fat_cobra", baselined: false },
      { version: "0035_perpetual_tattoo", baselined: false },
      { version: "0036_flashy_mattie_franklin", baselined: false },
      { version: "0037_flowery_spirit", baselined: false },
      { version: "0038_boring_gamma_corps", baselined: false },
      { version: "0039_platform_staff_access", baselined: false },
      { version: "0040_back_office", baselined: false },
      { version: "0041_workspace_locators", baselined: false },
      { version: "0042_workspace_time_zone", baselined: false },
      { version: "0043_screenshot_fingerprint", baselined: false },
      { version: "0044_daily_updates_grants", baselined: false },
      { version: "0045_simultaneous_timers", baselined: false },
      { version: "0046_capture_image_purge", baselined: false },
      { version: "0047_work_schedule", baselined: false },
    ]);
  });

  it("creates nothing under --status or --dry-run", async () => {
    // Both modes promise to change nothing, and the ledger table is part of
    // "nothing": pointed at a database you are only asking about, neither may
    // leave a `schema_migrations` behind. An empty database is where that shows.
    const probe = "docuflow_readonly_probe";
    await withClient(urlForDatabase("postgres"), async (client) => {
      await client.query(`DROP DATABASE IF EXISTS ${probe}`);
      await client.query(`CREATE DATABASE ${probe}`);
    });
    const probeUrl = urlForDatabase(probe);

    try {
      const reported: string[] = [];
      const say = (message: string) => reported.push(message);

      await migrate(probeUrl, { status: true }, say);
      await migrate(probeUrl, { dryRun: true }, say);
      await migrate(probeUrl, { baselineThrough: "0002_slimy_whirlwind", dryRun: true }, say);

      // It still describes the database correctly: everything is pending, and
      // the baseline is reported as something a real run would do.
      expect(reported).toContain("pending  0000_fair_amazoness");
      expect(reported).toContain("would baseline 0000_fair_amazoness (record, not run)");
      expect(reported).toContain("would apply 0003_vector_embeddings (3 statements)");

      const ledger = await withClient(probeUrl, (client) =>
        client.query<{ present: boolean }>(
          `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present`
        )
      );
      expect(ledger.rows[0].present).toBe(false);
    } finally {
      await withClient(urlForDatabase("postgres"), (client) =>
        client.query(`DROP DATABASE IF EXISTS ${probe}`)
      );
    }
  }, 30_000);

  it("refuses to run when an applied migration's file has changed", async () => {
    const [first] = loadMigrations();
    await withClient(TEST_DB_URL, (client) =>
      client.query(`UPDATE schema_migrations SET checksum = 'tampered' WHERE version = $1`, [
        first.version,
      ])
    );

    try {
      await expect(migrate(TEST_DB_URL)).rejects.toThrow(/no longer match their files/);
    } finally {
      await withClient(TEST_DB_URL, (client) =>
        client.query(`UPDATE schema_migrations SET checksum = $2 WHERE version = $1`, [
          first.version,
          first.checksum,
        ])
      );
    }
  });
});
