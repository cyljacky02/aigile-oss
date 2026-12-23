// Disposable schemas (evalpg_*) in the three local PostgreSQL servers. Refuses anything that is not on this machine.
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertTestPgUrl } from '../../../src/db-pg.js';
import { typesFor } from '../../../src/db-pg-core.js';

export const HERE = fileURLToPath(new URL('..', import.meta.url));
export const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
export const NATIVE = path.join(HERE, 'native/schema.sql');
export const PG_URLS = { pg16: 'postgres://postgres:test@127.0.0.1:55416/aigile_test', pg17: 'postgres://postgres:test@127.0.0.1:55417/aigile_test', pg18: 'postgres://postgres:test@127.0.0.1:55418/aigile_test' };
export const VERSIONS = (process.env.EVAL_PG || 'pg16,pg17,pg18').split(',');

let serial = 0;
export const poolFor = (version, schema, max = 6) => {
  const pool = new pg.Pool({ connectionString: assertTestPgUrl(PG_URLS[version]), max, types: typesFor(pg), options: `-c search_path="${schema}"` });
  pool.on('error', () => {}); return pool;
};
export async function admin(version, work) { const c = new pg.Client({ connectionString: assertTestPgUrl(PG_URLS[version]) }); await c.connect(); try { return await work(c); } finally { await c.end(); } }
/** An empty schema of our own; close() drops it */
export async function emptySchema(version, { max } = {}) {
  const schema = `evalpg_${process.pid}_${++serial}_${Date.now().toString(36)}`;
  await admin(version, c => c.query(`CREATE SCHEMA "${schema}"`));
  const pool = poolFor(version, schema, max);
  return { version, schema, url: PG_URLS[version], pool, all: async (sql, ...args) => (await pool.query(sql, args)).rows,
    async close() { await pool.end(); await admin(version, c => c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)); } };
}
/** The native schema file, applied */
export async function nativeDb(version, options) { const db = await emptySchema(version, options); await db.pool.query(fs.readFileSync(NATIVE, 'utf8')); return db; }

export const results = [];
/** PASS / FAIL / NOT RUN. A FAIL is a finding, not a crash. */
export async function check(group, name, fn) {
  let status = 'PASS', note = '';
  try { note = (await fn()) || ''; } catch (e) { status = 'FAIL'; note = (e.cause?.message ? `${e.cause.message} <- ` : '') + String(e.message).split('\n').filter(Boolean).slice(0, 6).join(' ').slice(0, 400); }
  results.push({ group, name, status, note }); console.log(`${status.padEnd(5)} ${group} | ${name}${note ? ' | ' + note : ''}`);
  return status === 'PASS';
}
export const save = (name, data) => { fs.mkdirSync(path.join(HERE, 'results'), { recursive: true }); fs.writeFileSync(path.join(HERE, 'results', name), typeof data === 'string' ? data : JSON.stringify(data, null, 1) + '\n'); };
/** Lines of code: no blank lines, no comment-only lines */
export const code = text => text.split('\n').filter(l => l.trim() && !/^\s*(\/\/|--(?!>)|\*|\/\*)/.test(l)).length;
