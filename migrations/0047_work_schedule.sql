-- The Work Schedule (#439): the working days, as ISO weekdays (1 is Monday), and
-- the hour the Daily Update reminder goes out from, both read in the Workspace
-- time zone. Every existing row takes Monday to Friday from 18:00, so weekend
-- reminders stop at release and the hour does not move.
--
-- IF NOT EXISTS: a database built by drizzle-kit push from current
-- shared/schema.ts already has the columns (tests/smoke/migrations.test.ts).
ALTER TABLE "org_settings" ADD COLUMN IF NOT EXISTS "working_days" integer[] DEFAULT '{1,2,3,4,5}' NOT NULL;--> statement-breakpoint
ALTER TABLE "org_settings" ADD COLUMN IF NOT EXISTS "reminder_hour" integer DEFAULT 18 NOT NULL;
