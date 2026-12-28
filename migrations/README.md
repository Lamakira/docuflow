# Migration journal

Every schema change DocuFlow has, in one ordered list, applied by one command.
Nothing else changes the schema: the server does no DDL at boot, and no
environment is built by pushing `shared/schema.ts` at a database. `drizzle-kit
push` survives in exactly one place — `tests/smoke/migrations.test.ts`, which
pushes into a throwaway database purely to diff the result against this journal.

## The journal

`meta/_journal.json` is the order. It is drizzle-kit's own index, and the runner
reads it rather than listing the directory — a `.sql` file that is not in the
journal is not part of it and is never applied.

| # | Migration | What it does |
| - | --------- | ------------ |
| 0000 | `0000_fair_amazoness.sql` | The whole schema as it stood when the journal was created: 36 tables with their indexes and foreign keys. |
| 0001 | `0001_dashing_rick_jones.sql` | `project_daily_updates`: next steps, blockage type, waiting-on-client. |
| 0002 | `0002_slimy_whirlwind.sql` | `users.can_view_daily_updates`. |
| 0003 | `0003_vector_embeddings.sql` | The `vector` extension and the two `embedding vector(1536)` columns the retrieval paths write. |
| 0004 | `0004_time_entries_task_id_index.sql` | `idx_time_entries_task_id` — created by boot on every start, by no migration until now. |
| 0005 | `0005_jobs.sql` | `jobs` and `dead_letters` — the Postgres jobs port (#82). Workspace id is nullable; no Workspace is seeded. `IF NOT EXISTS`, so a database already pushed from `shared/schema.ts` is a no-op. |
| 0006 | `0006_square_wild_child.sql` | `jobs.occurrence_key` (unique) and `scheduler_leases` — due-reminder Jobs on the Worker (#83). |
| 0007 | `0007_dark_sasquatch.sql` | Workspace, Membership, Workspace Role, and Capability tables, then one named Workspace and a Membership per user (#93). `org_settings` is copied onto Workspace Tracking Policy and left in place. |
| 0008 | `0008_giant_quasar.sql` | Nullable `workspace_id` on Workspace-owned tables, journaled SQL backfill onto the seeded Workspace, and Device Enrollment for existing Devices (#94). Does not apply `NOT NULL`. |
| 0009 | `0009_flaky_vermin.sql` | `workspace_id` `NOT NULL` on Workspace-owned tables, composite uniques that include it, and composite FKs so relationships cannot cross Workspaces (#96). Leaves `org_settings` and user authority columns in place. |
| 0010 | `0010_workspace_rls.sql` | Row-level security on Workspace-owned tables and the `docuflow_app` role that cannot bypass it (#97). Migrations keep a separate credential (`DATABASE_MIGRATE_URL`). |
| 0011 | `0011_drop_teams.sql` | Drops `teams`, `team_members`, and `team_invites` after snapshotting identities into `docs/migration/` (#98). Does not convert Teams into Project Assignments. |
| 0012 | `0012_colossal_nuke.sql` | Splits Opportunity from Project (#114). Adds `opportunities` and `crm_projects.project_status`, backfills sales rows, leaves Internal and documented-only Projects without an Opportunity, and keeps legacy Project ids. Combined `status` stays for HTTP. |
| 0013 | `0013_old_butterfly.sql` | Splits Document from File (#115). Adds `files` and `company_documents.access`, copies uploaded binaries onto File rows with the same ids and object keys, defaults Document Access to everyone in the Workspace, and drops embeddings for the Index Artifact rebuild. Combined `company_documents` stays for HTTP. |
| 0014 | `0014_cooing_goblin_queen.sql` | Knowledge object-storage port and Index Artifacts (#116). Adds two-phase upload slots, File scan status and hold, and derived `index_artifacts`. Existing Files stay available on their current object keys. |
| 0020 | `0020_useful_impossible_man.sql` | Plan Registry billing pin, Entitlement overrides, and Audit Events (#139). Pins the seeded Workspace to Plan `legacy` at registry version 1, Active, with no Stripe objects. |
| 0021 | `0021_tiny_scrambler.sql` | Billing state machine columns on `workspace_billing` (#140): trial end, period end, and cancel-at-period-end. |
| 0022 | `0022_mysterious_robin_chapel.sql` | Stripe webhook inbox, Outbox Events, and a unique Subscription lookup (#143). |
| 0023 | `0023_steep_marvel_zombies.sql` | Pending seat-decrease quantity on `workspace_billing` (#144). |
| 0024 | `0024_spotty_gideon.sql` | Pending Checkout Session id on `workspace_billing` (#144). |
| 0025 | `0025_thankful_silver_sable.sql` | IdentityProvider subject id on `users` (#108). Nullable and unique; the link a Clerk import writes back. `users.password` stays. |
| 0026 | `0026_young_morg.sql` | `users.password` nullable (#160). New Users need no placeholder hash. Existing hashes stay until #161 drops the column. |
| 0027 | `0027_confused_captain_stacy.sql` | Drops `users.password` and `users.last_generated_password` (#161). Credentials live at the IdentityProvider. No down migration. |
| 0028 | `0028_volatile_thunderbolt_ross.sql` | Drops `sessions` (#162). Cookie `express-session` is gone; Clerk is the only web session. No down migration. |
| 0029 | `0029_pale_roland_deschain.sql` | Nullable `users.active_workspace_id` (#183). Persisted Active Workspace preference; not tenancy. ON DELETE SET NULL. |
| 0030 | `0030_solid_thundra.sql` | Delivery Preference jsonb on `memberships` (#210). |
| 0031 | `0031_typical_rage.sql` | Workspace `invitations` (#211). Pending consumes no seat; acceptance creates a Membership. |
| 0035 | `0035_perpetual_tattoo.sql` | Document Access levels (#278): `company_document_folders.access`, `document_access_members` for Restricted items, and `files.project_id` for Project Files. Maps `everyone` to `workspace` and any unknown level to `administrators`. |
| 0036 | `0036_flashy_mattie_franklin.sql` | Opportunity fields on `crm_projects` (#276): `opportunity_owner_id` (the Opportunity Owner, apart from the Project Manager in `assignee_id`), `source`, the Estimated value as `estimated_value_minor` (money in minor units) with `estimated_value_currency`, and `lost_reason` with `lost_reason_detail`. Fills an unset Owner from the assignee on rows that have an Opportunity; the hours budget is untouched. |
| 0037 | `0037_flowery_spirit.sql` | Plans and Entitlements (#299): `workspace_billing.billing_interval` (`monthly` or `annual`, from the Stripe Price) and `workspace_entitlement_overrides.features` for sales-led feature grants. Moves no Workspace to registry version 2; `scripts/assign-plan.ts` does that, audited. |
| 0038 | `0038_boring_gamma_corps.sql` | The Plan chosen on the marketing site (#299): `workspace_billing.intended_plan_key` and `intended_billing_interval`, written when the first Workspace is created from `/signup?plan=`. Billing offers that Plan first; it grants nothing. |
| 0040 | `0040_back_office.sql` | The back office (#314): `workspace_billing.unit_amount_minor` and `currency` (the Subscription's per-seat price as Stripe last reported it), and the Workspace-scoped tables `billing_payments`, `payment_disputes`, `support_requests` and `support_request_entries`, each with row-level security. |
| 0041 | `0041_workspace_locators.sql` | Nine `SECURITY DEFINER` locator functions (`app_memberships_for_user`, `app_enrollment_for_device`, `app_workspace_for_pairing_code`, `app_workspace_for_api_key`, `app_invitations_for_email`, `app_invitation_for_token`, `app_active_time_entry_for_user`, `app_time_entry_workspace_for_user`, `app_notification_workspace_for_user`) that resolve a Workspace before a WorkspaceContext exists, executable by `docuflow_app` only (#323). Refuses to run unless the migrating role owns `memberships`, is a superuser or BYPASSRLS, or is a member of the owner. Also takes `jobs` and `dead_letters`, the cross-Workspace queue, out of RLS. |
| 0042 | `0042_workspace_time_zone.sql` | `org_settings.time_zone` (#341): the Workspace time zone the Daily Update Workday is counted in. Every existing row takes `America/Toronto`, the zone the nudge was hard-coded to. |
| 0043 | `0043_screenshot_fingerprint.sql` | `time_entry_screenshots.perceptual_hash` (#341), a 64-bit difference hash as 16 hex digits, null until computed, and `idx_screenshots_user_captured` for the previous capture of the same Member. `scripts/backfill-screenshot-fingerprints.ts` fills existing captures. |
| 0044 | `0044_daily_updates_grants.sql` | Data only (F86): a `membership_capabilities` row for every Membership, archived included, of an account with `users.can_view_daily_updates`, unless its Workspace Role already carries the Capability. Access reads the grant; the column stays for the platform console. |
| 0045 | `0045_simultaneous_timers.sql` | Simultaneous Timers (#400, ADR-0031): replaces `idx_time_entries_one_active_timer_per_user` with one active Timer per User per Task (`idx_time_entries_one_active_timer_per_task`) and per Project for a task-less Timer (`idx_time_entries_one_taskless_timer_per_project`); adds `time_entry_screenshot_timers` (RLS) for a capture taken under several Timers, `devices.agent_protocol_version`, and the locator `app_active_time_entries_for_user`. Must run as the owner of `memberships`, like 0041. |
| 0046 | `0046_capture_image_purge.sql` | Capture image purge (#68): `capture_image_purges` (the queue of object keys to remove) and `erasure_journal`, both without row-level security and without a foreign key to `workspaces`, so they outlive a deleted Workspace; `time_entry_screenshots.image_purged_at`, `org_settings.capture_retention_shortened_at` / `capture_retention_previous_months`, `workspaces.legal_hold_at`; the trigger `capture_image_purge_on_delete`, which queues the key of every capture row as it is deleted, whatever deleted it; the trigger `workspace_legal_hold_refuses_delete`; and the function `app_storage_key_in_use`, which looks for a key across every Workspace. `docuflow_app` cannot delete from `erasure_journal`. Must run as the owner of `time_entry_screenshots`. |
| 0047 | `0047_work_schedule.sql` | `org_settings.working_days` and `reminder_hour` (#439): the days the Daily Update reminder goes out and the hour it goes out from, in the Workspace time zone. Every existing row takes Monday to Friday from 18:00. |

`0000` is a squash, not the beginning of history. The schema it captures was
built up by the hand-numbered files now in `legacy/` and by DDL that ran on
every server boot; `drizzle-kit generate` produced `0000` from
`shared/schema.ts` after all of it had been applied.

`0003` and `0004` are the two pieces that squash missed, both for the same
reason: `drizzle-kit generate` writes down what `shared/schema.ts` declares, and
neither had ever been declared there. `0003` is the pgvector columns
`server/embeddings.ts` has always required, applied to production out of band.
`0004` is an index the boot-time DDL created that no migration did — found by
`tests/smoke/boot-ddl-parity.test.ts`, which is now what keeps the journal and
the deleted boot DDL comparable.

`legacy/` holds the superseded hand-numbered files, `002_s2_tasks.sql` through
`011_help_center_screenshots.sql`, along with the one down migration that was
ever written, `002_s2_tasks.down.sql`. They are kept as the audit trail of what
was applied to production before the journal existed. Every one of their effects
is already inside `0000` — running any of them is never correct, and the down
file is not a rollback path (see *Adding a migration* below).

## Commands

```bash
npm run db:migrate                   # apply everything pending
npm run db:migrate:status            # list applied and pending, change nothing
npm run db:migrate -- --dry-run      # print what would run, change nothing
npm run db:verify                    # does a real database match the journal?
npm run db:verify:workspace-backfill # remaining null workspace_id per table (#94)
npm run db:generate                  # write a new migration from shared/schema.ts
```

`scripts/migrate.ts` applies each migration in its own transaction and records
it in `schema_migrations` with a checksum, when it ran, and how long it took. A
migration whose file changes after it has been applied stops the next run: the
database can no longer be made to match the file, so the fix is a new migration,
never an edit to a shipped one.

`--status` and `--dry-run` change nothing at all, and that includes the ledger:
against a database with no `schema_migrations` they report everything as pending
rather than creating the table to discover it is empty. Either is safe to point
at a database you are only asking about.

The runner is a command, never a server import. ADR-0016 runs it as a gated
pre-deploy step; nothing about it belongs on the request path or on boot.

### The same journal, from the image

A host that deploys the container has no checkout to run `npm run db:migrate`
from, and no `tsx` to run it with. So `scripts/migrate.ts` is built into the
image as a second entry point (#35), reading the `migrations/` directory copied
in beside it: `node dist/migrate.mjs` is every command above, same file, same
journal, same flags — one runner built two ways, not two runners. Wherever this
document says `npm run db:migrate --`, that is the other half of the sentence.

`docs/CONTAINER.md` has the `docker run` recipe and is the one place it is
written out; `tests/smoke/migrate-bundle.test.ts` is what keeps the built form
honest.

## Auditing a real database

```bash
npm run db:verify                              # the database you are configured for
npm run db:verify -- --against "$PROD_URL"     # another one
```

The journal is only the whole truth if nothing else ever wrote DDL. Twice now
something did — the pgvector columns in `0003` and the index in `0004` both
reached a database without passing through a migration, and both went unnoticed
because everything anyone compared was built from this repository.
`tests/smoke/migrations.test.ts` cannot catch that: it diffs the journal against
`shared/schema.ts`, and a column that exists only in production is in neither.

`npm run db:verify` closes that gap. It builds a throwaway database from the
journal on the **reference** server — your local one unless `--reference` says
otherwise — introspects both, and reports every column, index, and constraint the
two disagree about. `EXTRA` is DDL applied out of band; `MISSING` is a migration
never applied. It exits 1 on either, so it can gate a deploy (ADR-0016).

The audited database is only ever read. Nothing is created, dropped, or written
there, which is what makes `--against "$PROD_URL"` a safe thing to run.

## A new database

```bash
npm run db:migrate                   # schema
npm run db:seed                      # default CRM modules and fields, org_settings row
npm run db:backfill:crm-links        # only where legacy projects predate the CRM
```

`db:seed` and `db:backfill:crm-links` are `scripts/seed-defaults.ts` and
`scripts/backfill-crm-links.ts` — the two things `server/index.ts` used to do on
every start. Both are idempotent and safe to re-run; the backfill reports what
it linked and verifies nothing is left behind.

A database converted from v1 also takes, once, after `db:migrate`:

```bash
npm run db:backfill:legacy-statuses -- --dry-run   # count, change nothing
npm run db:backfill:legacy-statuses
```

`scripts/backfill-legacy-statuses.ts` (#372) rewrites the stored Project Status
and Opportunity stage of rows still carrying v1's `won_in_review_pm`,
`won_in_review_client` or `in_negociation`, which `0012` mapped only by v2's
statuses. It leaves `crm_projects.status` as v1 wrote it, is a no-op on a second
run, and exits 1 if any such row is still stored wrong.

## A database that predates the journal

Production was built with `drizzle-kit push` and has no migration record, so a
first `db:migrate` there would try to create tables that already exist. Record
the history it already has, once:

```bash
npm run db:migrate -- --baseline 0002_slimy_whirlwind
```

That writes `0000`–`0002` into `schema_migrations` without running them, then
applies `0003` onwards — later ones written with `IF NOT EXISTS` precisely
because what they add may already be there. Every deploy after that is an
ordinary `npm run db:migrate`.

Check the schema really does contain everything through the version being
baselined before running it: `npm run db:verify -- --against "$URL"` is that
check, and it reports anything the database has that the journal does not.
`npm run db:migrate:status` afterwards should show every migration applied.

### The v1 production database

The `--baseline 0002_slimy_whirlwind` line above describes a database that has
the daily-update tables. v1 production does not. A rehearsal on the real v1
export (2026-10-26, #355) measured it against a database built from `0000`–`0002`:
it equals `0000_fair_amazoness` exactly, except that `project_daily_updates` does
not exist at all — no table, no foreign keys, no indexes. `0001` (which alters
that table) and `0002` (`users.can_view_daily_updates`) are not applied either.

So baseline through `0000`, after creating the missing table. The statements are
in `migrations/cutover/v1-project-daily-updates.sql`, copied from `0000`; like
`legacy/`, it is not in the journal and the runner never applies it.

```bash
psql "$DATABASE_MIGRATE_URL" -v ON_ERROR_STOP=1 -f migrations/cutover/v1-project-daily-updates.sql
npm run db:migrate -- --baseline 0000_fair_amazoness
npm run db:verify -- --against "$DATABASE_MIGRATE_URL"
```

`db:migrate` then applies `0001` onwards for real. `0003` and `0004` use
`IF NOT EXISTS`, so v1's existing `idx_time_entries_task_id` and missing vector
columns are both fine. `db:verify` should report that the schema matches the
journal exactly. Run the cutover file once, on the restored copy of the v1
export only, never on v1 itself, which stays untouched as the rollback
(ADR-0018). It is not a journal migration because every database built from the
journal already has the table through `0000`; like `--baseline`, it corrects one
database's history rather than the schema.

v1 has no `org_settings` row, so seed afterwards with
`NODE_ENV=production npm run db:seed`. Without `NODE_ENV=production` the seed
also creates the demo Workspace "Harbour View". The full rehearsal record is
[`docs/migration/v1-snapshot-rehearsal.md`](../docs/migration/v1-snapshot-rehearsal.md).

## Adding a migration

1. Change `shared/schema.ts`.
2. `npm run db:generate` — writes the `.sql` file, its snapshot, and the journal
   entry.
3. Read the generated SQL. Drizzle does not know about extensions, and it
   generates a drop for anything it cannot see; both are why `0003` is
   hand-edited. Add `IF NOT EXISTS` where an environment may already have what
   the migration adds — `0003` and `0004` are the worked examples.
4. `npm run db:migrate` against a local database, then `npm test`.

Two rules, from ADR-0017:

- **Schema migrations stay pure DDL and fast.** A migration that moves data
  holds a lock for as long as the data takes. Data movement is a script in
  `scripts/` with a checkpoint and a verifier — `backfill-crm-links.ts` is the
  worked example. **Exception:** `0007` seeds the Workspace and Memberships, and
  `0008` backfills `workspace_id`, in the journal (Spec #92) because the Worker
  that would have claimed that Job is deferred (#86). `0012` splits Opportunity
  from Project in the journal (Spec #112 / #114) because the smoke seam is the
  journal, the same exception class as #92. `0013` splits Document from File
  the same way (Spec #112 / #115). `0014` lands the Knowledge object-storage
  port and Index Artifact tables the same way (Spec #112 / #116). `0020` pins the
  seeded Workspace to Plan `legacy` in the journal (#139) so Entitlements exist
  without a Stripe object.   `0023` and `0024` add pending seat-decrease quantity and pending Checkout
  Session id on `workspace_billing` (#144). `0025` is the rule kept rather than
  excepted: it adds `users.identity_provider_subject_id` as pure DDL, and the
  import that fills it is `scripts/identity-import-users.ts` (#108), with
  `--dry-run` as its checkpoint and a post-run re-read as its verifier. The
  classification it records is
  [`docs/migration/phase-5-user-import.md`](../docs/migration/phase-5-user-import.md).
  `0026` makes `users.password` nullable as pure DDL (#160); admin create
  writes NULL instead of a hash, and the column drops on #161.
  `0028` drops the leftover `sessions` table as pure DDL (#162) after cookie
  `express-session` left the boot path.
  `0029` adds `users.active_workspace_id` as pure DDL (#183); the preference is
  written by `PUT /api/memberships/active`.
  `0031` adds `invitations` as pure DDL (#211); send/accept write the rows.
  `0035` normalises the existing `access` values in the journal (#278): two
  bounded `UPDATE`s on `company_documents` and `files`, so no reader ever sees
  a level the access checks do not know.
- **Expand and contract.** Add the new shape, move the reads and writes, drop
  the old one in a later deploy. Rollback is redeploying the previous image,
  never a down migration, so no migration may make the previous image unable to
  run.
  One exception, deliberate: `0045` drops `idx_time_entries_one_active_timer_per_user`
  in the deploy that adds its replacements (#400). The previous image still
  runs; for the minutes of the publish it loses only its guard against two
  starts of the same User in the same instant (#307), which could leave two
  Timers active. The new image handles several active Timers, and the next
  start switches them off. Waiting a deploy would have shipped #400 unable to
  run a second Timer. No other migration may follow this precedent without its
  own reason written here.

Three things check this journal, and they check different things:

- `tests/smoke/migrations.test.ts` builds a database from the journal and another
  from `shared/schema.ts` and diffs them, so a migration someone forgot to
  generate fails in CI rather than in production.
- `tests/smoke/boot-ddl-parity.test.ts` holds the DDL `server/index.ts` ran on
  every boot before #24 deleted it, and checks the journal still produces the
  same tables, columns, constraints, and indexes that DDL did. `0004` exists
  because it did not. `#94` added `workspace_id` after boot; that stamp is
  stripped from both sides so the comparison stays the boot-owned shape.
- `npm run db:verify` compares the journal to a database that really exists,
  which is the only one of the three that can see DDL applied out of band.
