// The released 2.1.0 Docker image opened on two databases: one upgraded by the existing runner, one by Drizzle Kit.
// Needs Docker and that image. Run migrations/drizzle-kit.mjs first (it writes the Drizzle migration folders). SQLite only.
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync, spawnSync } from 'node:child_process'; import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/node-sqlite'; import { migrate } from 'drizzle-orm/node-sqlite/migrator'; import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrateNode } from '../../../src/migrations.js'; import { HERE, MIGRATIONS, SCHEMA } from '../lib/lab.mjs';
const IMG = 'ghcr.io/cyljacky02/aigile-oss-alansid:2.1.0', work = path.join(HERE, '.tmp/released'); fs.rmSync(work, { recursive: true, force: true }); fs.mkdirSync(work, { recursive: true });
const d = (...a) => spawnSync('docker', a, { encoding: 'utf8' });
async function start(dir) { const name = 'aigile-eval-released'; d('rm', '-f', name); const r = d('run', '-d', '--name', name, '-e', 'ADMIN_PASSWORD=eval-pass-1', '-v', `${dir}:/data`, IMG); if (r.status) throw new Error(r.stderr);
  let ok = false; for (let i = 0; i < 40 && !ok; i++) { await new Promise(r => setTimeout(r, 500)); if (d('inspect', '-f', '{{.State.Running}}', name).stdout.trim() !== 'true') break; ok = d('exec', name, 'node', '-e', "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))").status === 0; }
  const log = d('logs', name); d('stop', name); d('rm', '-f', name); return { ok, log: (log.stdout + log.stderr).trim().split('\n').slice(-3).join(' | ').slice(0, 260) }; }
const base = path.join(work, 'base'); fs.mkdirSync(base); fs.chmodSync(base, 0o777);
console.log('2.1.0 creates a site:', JSON.stringify(await start(base))); const file = fs.readdirSync(base).find(f => /\.db$/.test(f)); console.log('database', file);
const open = n => { const dir = path.join(work, n); fs.cpSync(base, dir, { recursive: true }); fs.chmodSync(dir, 0o777); for (const f of fs.readdirSync(dir)) try { fs.chmodSync(path.join(dir, f), 0o666); } catch {} return { dir, db: new DatabaseSync(path.join(dir, file)) }; };
{ const { dir, db } = open('existing'), m = path.join(work, 'm'); fs.cpSync(MIGRATIONS, m, { recursive: true }); fs.writeFileSync(path.join(m, '052_nickname.sql'), "ALTER TABLE participants ADD COLUMN nickname TEXT NOT NULL DEFAULT '';");
  console.log('existing runner:', JSON.stringify(migrateNode(db, { schema: SCHEMA, dir: m }))); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); console.log('2.1.0 on it:', JSON.stringify(await start(dir))); }
{ const { dir, db } = open('drizzle'), kit = path.join(HERE, '.tmp/kit/sqlite'), names = fs.readdirSync(kit).sort(), folder = n => { const f = path.join(work, 'k' + n.length); fs.mkdirSync(f); for (const x of n) fs.cpSync(path.join(kit, x), path.join(f, x), { recursive: true }); return f; };
  const b = folder(names.filter(n => /_(init|delivery_triggers)$/.test(n))), next = folder(names.filter(n => /_(init|delivery_triggers|nickname)$/.test(n))), empty = folder([]); migrate(drizzle({ client: db }), { migrationsFolder: empty });
  for (const f of readMigrationFiles({ migrationsFolder: b })) db.prepare('INSERT INTO __drizzle_migrations (hash, created_at, name, applied_at) VALUES (?,?,?,?)').run(f.hash, f.folderMillis, f.name, 'x');
  migrate(drizzle({ client: db }), { migrationsFolder: next }); console.log('drizzle added nickname:', db.prepare("SELECT COUNT(*) n FROM pragma_table_info('participants') WHERE name='nickname'").get().n); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); console.log('2.1.0 on it:', JSON.stringify(await start(dir))); }
