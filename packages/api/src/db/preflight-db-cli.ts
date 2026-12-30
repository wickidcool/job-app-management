/**
 * CLI wrapper for the pre-migration DB auth probe (WIC-3671).
 *
 *   DATABASE_URL="postgresql://…pooler.supabase.com:6543/postgres" \
 *     npm run db:preflight --workspace=@wic/api
 *
 * Opens one connection with the SAME settings `db/migrate.ts` uses (max 1,
 * SSL required for Supabase, prepared statements disabled on the transaction
 * pooler) and runs `SELECT 1`. Exit 0 if the DB authenticates; exit 1 with an
 * actionable `::error::` otherwise. Run this immediately before `db:migrate` so
 * a stale `SUPABASE_DATABASE_PASSWORD` fails loudly here instead of as a raw
 * 28P01 deep in the migration.
 */
import 'dotenv/config';
import postgres from 'postgres';
import { runDbPreflight, type DbPreflightDeps } from './preflight-db.js';

async function realProbe(url: string): Promise<void> {
  // Mirror db/migrate.ts: Supabase requires SSL and disallows prepared
  // statements on the transaction pooler. A short connect timeout keeps a dead
  // host from hanging the deploy.
  const isSupabase = url.includes('supabase.co') || url.includes('pooler.supabase.com');
  const sql = postgres(url, {
    max: 1,
    ssl: isSupabase ? 'require' : false,
    prepare: false,
    connect_timeout: 10,
  });
  try {
    await sql`select 1`;
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

async function main(): Promise<void> {
  const deps: DbPreflightDeps = { env: process.env, probe: realProbe };
  const result = await runDbPreflight(deps);
  if (result.outcome === 'ok') {
    console.log(`[db-preflight] OK: ${result.detail}`);
    return;
  }
  console.error(`::error::[db-preflight] ${result.reason}: ${result.detail}`);
  console.error('[db-preflight] FAILED: refusing to run migrations against an unauthenticated DB.');
  process.exit(1);
}

main().catch((err) => {
  console.error(
    `::error::[db-preflight] fatal: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
});
