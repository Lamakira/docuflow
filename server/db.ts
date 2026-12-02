import { Pool as NeonPool, neonConfig } from '@neondatabase/serverless';
import { drizzle as drizzleNeon } from 'drizzle-orm/neon-serverless';
import { drizzle as drizzlePg, type NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import pg from 'pg';
import ws from "ws";
import { IDLE_POOL_OPTIONS } from "../shared/idlePolling";
import * as schema from "@shared/schema";
import { config } from "./config";
import { bindWorkspaceScope } from "./workspaceScope";
import { gateOnRuntimeRole, type RuntimeRole } from "./databaseRole";

const { connectionString, driver } = config.database;

/**
 * The pool surface the server actually uses: raw SQL and shutdown. Both pools
 * provide it, but neither is assignable to the other's nominal type —
 * `@neondatabase/serverless` bundles its own copy of pg's typings — so this
 * describes the real shared contract rather than asserting one into the other,
 * and keeps driver-exclusive APIs out of reach.
 */
export interface DbPool {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
  end(): Promise<void>;
}

/**
 * The Drizzle surface the server is written against, and the one both drivers
 * genuinely provide: `NeonDatabase` and `NodePgDatabase` are each a
 * `PgDatabase` over pg's `QueryResult` — `@neondatabase/serverless` re-exports
 * pg's types — so this alias describes either one exactly. Declaring it keeps
 * the type checker live across every consumer instead of asserting a driver
 * into a type it does not have.
 */
export type Db = PgDatabase<NodePgQueryResultHKT, typeof schema>;

// DB_DRIVER=pg selects the standard node-postgres driver for databases the
// Neon serverless (WebSocket) driver cannot reach — local and CI Postgres.
// Default remains the Neon driver used in production. Both satisfy DbPool and
// Db below, so the rest of the server is driver-agnostic by type, not by cast.
//
// Settled by #25 as permanent configuration rather than the migration seam it
// started as: the driver follows the database this is pointed at, which does not
// stop being true when the migration ends. So there is no removal gate to carry
// (ADR-0017 wants one only for temporary switches), both drivers ship in the
// image on purpose, and `pg` is a runtime dependency — it is imported above
// whichever branch below runs. Cookie sessions used to open a second pool
// through `connect-pg-simple`; that store is gone (#162). See docs/CONTAINER.md.
const usePg = driver === "pg";

neonConfig.webSocketConstructor = ws;

function createDb(): { pool: DbPool; db: Db; verifyRuntimeRole: () => Promise<RuntimeRole> } {
  // Production and test never run as a role that bypasses RLS; development
  // does only on request (#323).
  const refuse = config.isProduction || config.nodeEnv === "test" || !config.allowOwnerDatabase;
  const gate = { refuse, development: !config.isProduction && config.nodeEnv !== "test" };
  // A query on an RLS table with no Workspace context: an error everywhere but
  // production, where it is logged so one missed site does not take the app down.
  const scope = { onUnscopedRlsQuery: config.isProduction ? ("warn" as const) : ("throw" as const) };
  if (usePg) {
    const pgPool = new pg.Pool({ connectionString, ...IDLE_POOL_OPTIONS });
    bindWorkspaceScope(pgPool, scope);
    const verifyRuntimeRole = gateOnRuntimeRole(pgPool, gate);
    return { pool: pgPool, db: drizzlePg({ client: pgPool, schema }), verifyRuntimeRole };
  }
  const neonPool = new NeonPool({ connectionString, ...IDLE_POOL_OPTIONS });
  bindWorkspaceScope(neonPool, scope);
  const verifyRuntimeRole = gateOnRuntimeRole(neonPool, gate);
  return { pool: neonPool, db: drizzleNeon({ client: neonPool, schema }), verifyRuntimeRole };
}

const created = createDb();
export const pool = created.pool;
export const db = created.db;
/** Row-level security's precondition on this pool's role; see `databaseRole.ts`. */
export const verifyRuntimeRole = created.verifyRuntimeRole;
