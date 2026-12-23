// Disposable databases for the evaluation: node:sqlite files, D1 in local workerd, PostgreSQL 16 and 17 in Docker.
// Synthetic data only. PostgreSQL is refused unless it is on this machine.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { openPgDb, assertTestPgUrl } from '../../../src/db-pg.js';
import { openNodeDb } from '../../../src/db-node.js';
import { wrapD1 } from '../../../src/db-d1.js';
import { typesFor } from '../../../src/db-pg-core.js';
import { splitStatements } from '../../../src/sql-pg.js';
import { listMigrations } from '../../../src/migrations.js';
import { d1Steps } from '../../../scripts/migrate.js';

export const HERE = fileURLToPath(new URL('..', import.meta.url));
export const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
export const SCHEMA = fs.readFileSync(path.join(ROOT, 'src/schema.sql'), 'utf8');
export const MIGRATIONS = path.join(ROOT, 'migrations');
export const PG_URLS = {
  pg16: process.env.EVAL_PG16_URL || 'postgres://postgres:test@127.0.0.1:55416/aigile_test',
  pg17: process.env.EVAL_PG17_URL || 'postgres://postgres:test@127.0.0.1:55417/aigile_test',
};
export const PLATFORMS = (process.env.EVAL_PLATFORMS || 'sqlite,d1,pg16,pg17').split(',');

export const temp = name => fs.mkdtempSync(path.join(os.tmpdir(), `aigile-eval-${name}-`));
let serial = 0;
export const pgSchemaName = () => `eval_${process.pid}_${++serial}_${Date.now().toString(36)}`;

export async function emptyD1() {
  const { getPlatformProxy } = await import('wrangler');
  const dir = temp('d1'), configPath = path.join(dir, 'wrangler.json');
  fs.writeFileSync(configPath, JSON.stringify({ name: 'eval', compatibility_date: '2026-09-01', d1_databases: [{ binding: 'DB', database_name: 'eval', database_id: 'eval' }] }));
  const proxy = await getPlatformProxy({ configPath, persist: false });
  return { d1: proxy.env.DB, async close() { await proxy.dispose(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
export async function emptyPg(platform) {
  const url = assertTestPgUrl(PG_URLS[platform]), schema = pgSchemaName();
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await admin.end();
  const pool = new pg.Pool({ connectionString: url, max: 6, types: typesFor(pg), options: `-c search_path="${schema}"` });
  pool.on('error', () => {});
  return { pool, url, schema, async close() {
    await pool.end();
    const c = new pg.Client({ connectionString: url }); await c.connect();
    await c.query(`DROP SCHEMA "${schema}" CASCADE`); await c.end();
  } };
}
/** Same statements that scripts/migrate.js sends through wrangler, one batch (transaction) per step. */
export async function applyD1Steps(d1, options) {
  const { steps, plan, version } = d1Steps(options);
  for (const step of steps) await d1.batch(statementsForD1(step.sql).map(sql => d1.prepare(sql)));
  return { plan, version };
}
/** splitStatements cuts trigger bodies apart; wrangler does not. Put them back together. */
export function statementsForD1(sql) {
  const out = [];
  for (const part of splitStatements(sql)) {
    const open = out.length && /^CREATE\s+TRIGGER/i.test(out.at(-1)) && !/\bEND$/i.test(out.at(-1));
    if (open) out[out.length - 1] += '; ' + part; else out.push(part);
  }
  return out;
}

/** The production schema on one platform, opened with the production adapters, plus the driver handle. */
export async function openPlatform(platform) {
  if (platform === 'sqlite') {
    const dir = temp('sqlite'), file = path.join(dir, 'a.db');
    const db = openNodeDb(file, { legacyProjects: false });
    const native = new DatabaseSync(file, { timeout: 2000 });
    return { platform, dialect: 'sqlite', db, native: { sqlite: native }, async close() { native.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
  }
  if (platform === 'd1') {
    const { d1, close } = await emptyD1();
    await applyD1Steps(d1, { fresh: true, applied: [], files: listMigrations(MIGRATIONS), schema: SCHEMA });
    return { platform, dialect: 'sqlite', db: wrapD1(d1), native: { d1 }, close };
  }
  const empty = await emptyPg(platform);
  const db = await openPgDb(empty.url, { legacyProjects: false, schema: empty.schema, max: 6 });
  return { platform, dialect: 'pg', db, native: { pool: empty.pool }, async close() { await db.close(); await empty.close(); } };
}

export const results = [];
/** Record PASS / FAIL / BLOCKED / NOT RUN. A FAIL is a result here, not a crash. */
export async function check(group, name, fn) {
  let status = 'PASS', note = '';
  try { note = (await fn()) || ''; } catch (e) { status = 'FAIL'; note = (e.cause?.message ? `${e.cause.message} <- ` : '') + String(e.message).split('\n').filter(Boolean).slice(0, 6).join(' ').slice(0, 300); }
  results.push({ group, name, status, note });
  console.log(`${status.padEnd(5)} ${group} | ${name}${note ? ' | ' + note : ''}`);
  return status === 'PASS';
}
export function writeResults(name) {
  const dir = path.join(HERE, 'results');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(results, null, 1) + '\n');
}
