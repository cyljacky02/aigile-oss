// The real deployment script, scripts/migrate.js --local, through the wrangler CLI. The other D1 checks send the same statements
// with d1.batch; this one proves that the command line behaves the same. Runs in a copy of the repository, on a local D1.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { ROOT, check, temp, writeResults } from '../lib/lab.mjs';

const dir = temp('d1-script');
for (const f of ['src', 'scripts/migrate.js', 'migrations', 'wrangler.toml', 'package.json']) fs.cpSync(path.join(ROOT, f), path.join(dir, f), { recursive: true });
const env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' };
const migrate = () => { const r = spawnSync(process.execPath, ['scripts/migrate.js', '--local'], { cwd: dir, env, encoding: 'utf8' }); return { ok: r.status === 0, text: r.stdout + r.stderr }; };
const query = sql => { const r = spawnSync('npx', ['--yes', 'wrangler@4', 'd1', 'execute', 'DB', '--local', '--json', '--command', sql], { cwd: dir, env, encoding: 'utf8' }); if (r.status) throw new Error(r.stdout + r.stderr); return JSON.parse(r.stdout).flatMap(x => x.results || []); };
const add = (name, sql) => fs.writeFileSync(path.join(dir, 'migrations', name), sql), drop = name => fs.rmSync(path.join(dir, 'migrations', name));
const g = 'BCD scripts/migrate.js --local (wrangler CLI)';
try {
  await check(g, 'fresh install', () => { const r = migrate(); assert.ok(r.ok, r.text.slice(-300)); assert.equal(query("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'")[0].n, 3); });
  await check(g, 'repeated execution is a no-op', () => { const r = migrate(); assert.ok(r.ok && /沒有要套的升級/.test(r.text), r.text.slice(-300)); });
  await check(g, 'add column', () => { query("INSERT INTO participants (id, kind, name, code, token, created_at, updated_at) VALUES ('h1', 'human', 'Amy', 'c', 't', '', '')"); add('052_nickname.sql', "ALTER TABLE participants ADD COLUMN nickname TEXT NOT NULL DEFAULT 'none';"); const r = migrate(); assert.ok(r.ok, r.text.slice(-300)); assert.equal(query("SELECT nickname FROM participants WHERE name = 'AMY'")[0].nickname, 'none'); });
  await check(g, 'failed migration leaves nothing behind and can be repeated', () => {
    add('053_bad.sql', 'CREATE TABLE half (id INTEGER);\nALTER TABLE no_such_table ADD COLUMN x TEXT;'); assert.ok(!migrate().ok);
    assert.equal(query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'half'")[0].n, 0, 'half-applied table is still there');
    add('053_bad.sql', 'CREATE TABLE half (id INTEGER);'); const r = migrate(); assert.ok(r.ok, r.text.slice(-300)); });
  await check(g, 'downgrade protection: older program refuses a newer database', () => { drop('053_bad.sql'); const r = migrate(); assert.ok(!r.ok && /053_bad/.test(r.text), r.text.slice(-300)); });
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
writeResults('migrations-d1-script');
