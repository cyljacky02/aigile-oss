// Reproduces what drizzle-kit 1.0.0-rc.6 keeps and loses from the real schema.
// 1. pull the production schema, 2. build a new database from what it wrote, 3. compare the two databases.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { HERE, SCHEMA, emptyPg, openPlatform, PLATFORMS, check, writeResults } from '../lib/lab.mjs';
import { sqliteFingerprint, pgFingerprint, diff, summary } from '../lib/fingerprint.mjs';

const work = path.join(HERE, '.tmp/limits');
fs.rmSync(work, { recursive: true, force: true }); fs.mkdirSync(work, { recursive: true });
export const kit = (...args) => {
  const r = spawnSync(process.execPath, [path.join(HERE, 'node_modules/drizzle-kit/bin.js'), ...args], { cwd: HERE, encoding: 'utf8', env: { ...process.env, CI: '1' } });
  if (r.status !== 0) throw new Error(`drizzle-kit ${args[0]}: ${(r.stdout + r.stderr).slice(-600)}`);
  return r.stdout + r.stderr;
};
const migrationSql = out => { const d = fs.readdirSync(out).find(f => /^\d{14}_/.test(f)); return fs.readFileSync(path.join(out, d, 'migration.sql'), 'utf8').replace(/^\/\*|\*\/$/gm, ''); };
// The SQL that pull itself writes is a commented-out baseline. A new installation would use generate on the pulled schema.ts, so compare that.
const regenerate = (dialect, out) => { const again = out + '-generate'; kit('generate', '--dialect', dialect, '--schema', path.join(out, 'schema.ts'), '--out', again); return migrationSql(again); };
const report = {};

{
  const file = path.join(work, 'src.db'), a = new DatabaseSync(file); a.exec(SCHEMA);
  const out = path.join(work, 'sqlite');
  kit('pull', '--dialect', 'sqlite', '--url', file, '--out', out);
  await check('drizzle pull sqlite', 'the baseline SQL written by pull is valid SQL', () => { const db = new DatabaseSync(':memory:'); try { for (const s of migrationSql(out).split('--> statement-breakpoint')) db.exec(s); } finally { db.close(); } });
  const b = new DatabaseSync(path.join(work, 'rebuilt.db'));
  for (const s of regenerate('sqlite', out).split('--> statement-breakpoint')) b.exec(s);
  const read = db => sqliteFingerprint(async sql => db.prepare(sql).all());
  const want = await read(a), d = diff(want, await read(b));
  report.sqlite = { compared: Object.keys(want).length, summary: summary(d), missing: d.missing, changed: d.changed };
  const who = db => { db.prepare("INSERT INTO participants (id, kind, name, code, token, created_at, updated_at) VALUES ('p', 'human', 'Amy', 'c', 't', '', '')").run(); return db.prepare("SELECT COUNT(*) AS n FROM participants WHERE name = 'AMY'").get().n; };
  await check('drizzle pull sqlite', 'triggers survive', () => { if (d.missing.some(m => m.startsWith('trigger'))) throw new Error(d.missing.filter(m => m.startsWith('trigger')).join(', ')); });
  await check('drizzle pull sqlite', "name lookup stays case-insensitive ('Amy' = 'AMY')", () => { const [x, y] = [who(a), who(b)]; if (x !== y) throw new Error(`production finds ${x}, rebuilt finds ${y}`); });
  await check('drizzle pull sqlite', 'everything else identical', () => { const rest = [...d.missing, ...d.changed].filter(m => !/^trigger|NOCASE/.test(m)); if (rest.length) throw new Error(`${rest.length}: ${rest.slice(0, 4).join(' ; ')}`); });
  a.close(); b.close();
}
for (const platform of PLATFORMS.filter(p => p.startsWith('pg'))) {
  const src = await openPlatform(platform), dst = await emptyPg(platform);
  try {
    const schema = (await src.native.pool.query('SELECT current_schema() AS s')).rows[0].s, out = path.join(work, platform);
    kit('pull', '--dialect', 'postgresql', '--url', dst.url, '--schemaFilter', schema, '--out', out);
    const read = pool => pgFingerprint(async sql => (await pool.query(sql)).rows);
    const sql = regenerate('postgresql', out).replaceAll(`"${schema}".`, '').replace(new RegExp(`CREATE SCHEMA "${schema}";`), '');
    fs.writeFileSync(path.join(work, platform + '.sql'), sql);
    let error = null;
    for (const s of sql.split('--> statement-breakpoint')) if (s.trim()) await dst.pool.query(s).catch(e => { error ??= `${e.message} at: ${s.trim().slice(0, 160)}`; });
    const want = await read(src.native.pool), d = diff(want, await read(dst.pool));
    report[platform] = { compared: Object.keys(want).length, summary: summary(d), firstError: error, missing: d.missing.slice(0, 40), changed: d.changed.slice(0, 40) };
    await check(`drizzle pull ${platform}`, 'generated SQL runs', () => { if (error) throw new Error(error); });
    await check(`drizzle pull ${platform}`, 'triggers and functions survive', () => { const m = d.missing.filter(m => /^(trigger|function)/.test(m)); if (m.length) throw new Error(m.join(', ')); });
    await check(`drizzle pull ${platform}`, 'column collation ("C", nocase) survives', () => { const m = d.changed.filter(m => /\|C ->|\|nocase ->/.test(m)); if (m.length) throw new Error(`${m.length} columns lose their collation, e.g. ${m[0]}`); });
    await check(`drizzle pull ${platform}`, 'everything else identical', () => { const rest = [...d.missing.filter(m => !/^(trigger|function)/.test(m)), ...d.changed.filter(m => !/\|C ->|\|nocase ->/.test(m))]; if (rest.length) throw new Error(`${rest.length}: ${rest.slice(0, 4).join(' ; ')}`); });
  } finally { await src.close(); await dst.close(); }
}
fs.mkdirSync(path.join(HERE, 'results'), { recursive: true });
fs.writeFileSync(path.join(HERE, 'results/drizzle-limits-diff.json'), JSON.stringify(report, null, 1) + '\n');
console.log(JSON.stringify(Object.fromEntries(Object.entries(report).map(([k, v]) => [k, { compared: v.compared, ...v.summary }]))));
writeResults('drizzle-limits');
