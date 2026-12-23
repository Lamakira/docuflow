-- Capture images leave storage (#68, ADR-0012, ADR-0015).
--
-- Until now nothing deleted an object: a deleted or cascaded capture left its
-- image in the bucket for ever. This migration adds what the purge pass
-- (server/modules/activity/imagePurge.ts) needs, and deletes nothing itself.
--
-- time_entry_screenshots.image_purged_at: when the image left storage. The row
--   stays; its storage_key becomes 'purged/…', which names no object.
-- capture_image_purges: object keys no capture row names any more, kept until
--   the delete succeeds. No foreign key to workspaces: the queue outlives a
--   deleted Workspace. Outside row-level security, like jobs (0041).
-- erasure_journal: what was erased, when and why; identifiers only. The
--   application role may add entries and set copied_at, never change or remove
--   them. The Workspace is resource_workspace_id, not workspace_id: the table
--   belongs to no Workspace, and an image no row named may have none.
-- org_settings.capture_retention_*: a shortened retention period waits 7 days.
-- workspaces.legal_hold_at: Legal Hold; a trigger refuses to delete a held Workspace.
--
-- capture_image_purge_on_delete queues the image of every capture row that is
-- deleted, whatever deleted it: its Time Entry, Project, User or Workspace.
-- SECURITY DEFINER, because a cascade runs it with no app.workspace_id that
-- could be relied on. app_storage_key_in_use answers "does any row, in any
-- Workspace, still name this object?", which row-level security would hide.
-- Both must be owned by the owner of the tables, as in 0041.
--
-- IF NOT EXISTS / CREATE OR REPLACE / DROP … IF EXISTS: re-running is a no-op,
-- and a database built by drizzle-kit push already has the tables and columns.
DO $$
DECLARE
	table_owner text;
	is_super boolean;
	is_bypass boolean;
BEGIN
	SELECT pg_get_userbyid(relowner) INTO table_owner FROM pg_class WHERE oid = 'public.time_entry_screenshots'::regclass;
	SELECT rolsuper, rolbypassrls INTO is_super, is_bypass FROM pg_roles WHERE rolname = current_user;
	IF table_owner IS DISTINCT FROM current_user
		AND NOT coalesce(is_super, false)
		AND NOT coalesce(is_bypass, false)
		AND NOT pg_has_role(current_user, table_owner, 'USAGE') THEN
		RAISE EXCEPTION 'migration 0046 must run as the owner of time_entry_screenshots (%), not %: its SECURITY DEFINER functions must be owned by the table owner or row-level security applies inside them', table_owner, current_user;
	END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "capture_image_purges" (
	"id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"storage_key" varchar(500) NOT NULL,
	"workspace_id" varchar NOT NULL,
	"screenshot_id" varchar NOT NULL,
	"reason" varchar(32) NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "capture_image_purges_storage_key_unique" UNIQUE("storage_key")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "erasure_journal" (
	"id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"resource_workspace_id" varchar,
	"resource_type" varchar(64) NOT NULL,
	"resource_id" varchar,
	"storage_key" varchar(500) NOT NULL,
	"reason" varchar(32) NOT NULL,
	"erased_at" timestamp NOT NULL,
	"copied_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "org_settings" ADD COLUMN IF NOT EXISTS "capture_retention_shortened_at" timestamp;--> statement-breakpoint
ALTER TABLE "org_settings" ADD COLUMN IF NOT EXISTS "capture_retention_previous_months" integer;--> statement-breakpoint
ALTER TABLE "time_entry_screenshots" ADD COLUMN IF NOT EXISTS "image_purged_at" timestamp;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "legal_hold_at" timestamp;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_capture_image_purges_created" ON "capture_image_purges" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_erasure_journal_uncopied" ON "erasure_journal" USING btree ("copied_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_screenshots_storage_key" ON "time_entry_screenshots" USING btree ("storage_key");--> statement-breakpoint
ALTER TABLE "capture_image_purges" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "erasure_journal" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS workspace_isolation ON "capture_image_purges";--> statement-breakpoint
DROP POLICY IF EXISTS workspace_isolation ON "erasure_journal";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "capture_image_purges" TO docuflow_app;--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "erasure_journal" FROM docuflow_app;--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "erasure_journal" TO docuflow_app;--> statement-breakpoint
GRANT UPDATE ("copied_at") ON TABLE "erasure_journal" TO docuflow_app;--> statement-breakpoint
CREATE OR REPLACE FUNCTION queue_capture_image_purge()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
	-- Only a key that names an object: not 'pending-…' (never uploaded), not
	-- 'purged/…' (already gone).
	IF OLD.storage_key LIKE '/objects/%' THEN
		INSERT INTO public.capture_image_purges (storage_key, workspace_id, screenshot_id, reason, created_at)
		VALUES (OLD.storage_key, OLD.workspace_id, OLD.id, 'row-deleted', now() AT TIME ZONE 'UTC')
		ON CONFLICT (storage_key) DO NOTHING;
	END IF;
	RETURN OLD;
END $$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION queue_capture_image_purge() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION queue_capture_image_purge() TO docuflow_app;
--> statement-breakpoint
DROP TRIGGER IF EXISTS capture_image_purge_on_delete ON "time_entry_screenshots";
--> statement-breakpoint
CREATE TRIGGER capture_image_purge_on_delete
	AFTER DELETE ON "time_entry_screenshots"
	FOR EACH ROW EXECUTE FUNCTION queue_capture_image_purge();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION refuse_delete_of_held_workspace()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public
AS $$
BEGIN
	IF OLD.legal_hold_at IS NOT NULL THEN
		RAISE EXCEPTION 'Workspace % is under Legal Hold and cannot be deleted', OLD.id
			USING ERRCODE = 'check_violation';
	END IF;
	RETURN OLD;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS workspace_legal_hold_refuses_delete ON "workspaces";
--> statement-breakpoint
CREATE TRIGGER workspace_legal_hold_refuses_delete
	BEFORE DELETE ON "workspaces"
	FOR EACH ROW EXECUTE FUNCTION refuse_delete_of_held_workspace();
--> statement-breakpoint
-- A File or Document may store the same object as '/objects/<entity>' or as an
-- absolute storage URL ending in '/<entity>': both count. substr(…, 10) is the
-- key without its '/objects/' prefix. A match too many only keeps an object.
CREATE OR REPLACE FUNCTION app_storage_key_in_use(p_storage_key varchar)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
	SELECT EXISTS (SELECT 1 FROM public.time_entry_screenshots s WHERE s.storage_key = p_storage_key)
		OR EXISTS (
			SELECT 1 FROM public.files f
			WHERE f.storage_path = p_storage_key OR f.storage_path LIKE '%/' || substr(p_storage_key, 10))
		OR EXISTS (
			SELECT 1 FROM public.company_documents d
			WHERE d.storage_path = p_storage_key OR d.storage_path LIKE '%/' || substr(p_storage_key, 10))
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION app_storage_key_in_use(varchar) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_storage_key_in_use(varchar) TO docuflow_app;
