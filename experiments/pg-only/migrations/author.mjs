// What a developer does with drizzle-kit: a base (collation, tables, triggers and first rows), then the nine changes, one `generate` each.
import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
import { kit, home, schemaFile, work, rel } from '../lib/kit.mjs'; import { ROOT, NATIVE } from '../lib/lab.mjs'; import { CHANGES } from './changes.mjs';
const native = fs.readFileSync(NATIVE, 'utf8');
export const COLLATION = /CREATE COLLATION[^;]*;/.exec(native)[0];
export const OBJECTS = [COLLATION, fs.readFileSync(path.join(ROOT, 'src/flow-delivery-pg.sql'), 'utf8'), ...native.match(/^INSERT INTO [^;]*;/gm)].join('\n'); // Drizzle has no API for these
const tidy = sql => sql.replaceAll('--> statement-breakpoint', '').trim() + '\n';

export function author(flavour) {
  const dir = work(flavour, 'migrations'), out = path.join(dir, 'drizzle'), file = path.join(dir, 'schema.ts'), stable = flavour === 'stable', config = { schema: rel(flavour, file), out: rel(flavour, out) };
  let source = fs.readFileSync(schemaFile(flavour), 'utf8'), stamp = 0; const notes = {}, list = [];
  const generate = (name, { custom = false, rename = false } = {}) => {
    fs.writeFileSync(file, source); const before = new Set(fs.existsSync(out) ? fs.readdirSync(out) : []); let r;
    if (rename) { // first without a terminal, as an agent or CI would run it
      r = kit(flavour, 'generate', config, { args: ['--name', name] }); notes.renameWithoutTerminal = { exitCode: r.status, wroteMigration: fs.readdirSync(out).some(f => !before.has(f)), message: (r.err || r.out).split('\n').find(l => /TTY|hints/.test(l))?.trim().slice(0, 200) };
      if (stable) { const c = path.join(home(flavour), '.tmp/rename.config.ts'); fs.writeFileSync(c, `export default ${JSON.stringify({ dialect: 'postgresql', ...config })}`); const p = spawnSync('python3', [fileURLToPath(new URL('./answer.py', import.meta.url)), 'down', process.execPath, 'node_modules/drizzle-kit/bin.cjs', 'generate', '--config', '.tmp/rename.config.ts', '--name', name], { cwd: home(flavour), encoding: 'utf8' }); r = { status: p.status, out: p.stdout, err: p.stderr }; }
      else r = kit(flavour, 'generate', config, { args: ['--name', name, '--hints', JSON.stringify([{ type: 'rename', kind: 'column', from: ['public', 'account_notices', 'detail'], to: ['public', 'account_notices', 'body'] }])] });
    } else r = kit(flavour, 'generate', config, { args: ['--name', name, ...(custom ? ['--custom'] : [])] });
    const made = fs.readdirSync(out).find(f => !before.has(f) && f !== 'meta'); if (!made) throw new Error(`drizzle-kit ${flavour} wrote nothing for ${name}: ${r.out}${r.err}`.slice(0, 600));
    let id = made; if (!stable) { id = `202612230000${String(stamp++).padStart(2, '0')}_${name}`; fs.renameSync(path.join(out, made), path.join(out, id)); } // rc: several in one second would have no fixed order
    const sql = stable ? path.join(out, id) : path.join(out, id, 'migration.sql'); if (custom) fs.writeFileSync(sql, custom); list.push({ name, id, sql: fs.readFileSync(sql, 'utf8') }); return list.at(-1);
  };
  generate('collation', { custom: COLLATION }); generate('init'); generate('objects', { custom: OBJECTS }); const base = list.length, size = p => fs.statSync(p).size;
  for (const c of CHANGES) { if (c.edit) { const next = c.edit(source); if (next === source) throw new Error('no edit: ' + c.name); source = next; generate(c.name, { rename: c.rename }); } else generate(c.name, { custom: c.sql }); }
  const snapshots = stable ? fs.readdirSync(path.join(out, 'meta')).filter(f => /snapshot/.test(f)).map(f => size(path.join(out, 'meta', f))) : list.map(m => path.join(out, m.id, 'snapshot.json')).filter(fs.existsSync).map(size);
  const exported = kit(flavour, 'export', { schema: config.schema }); notes.snapshotBytes = { files: snapshots.length, base: snapshots[1], lastChange: snapshots.at(-2), total: snapshots.reduce((a, b) => a + b, 0) }; notes.exportExitCode = exported.status;
  // ---- folders as shipped by a release: base plus the first n changes, or any list of { id/name, sql, when }
  let n = 0; const journal = stable && JSON.parse(fs.readFileSync(path.join(out, 'meta/_journal.json'), 'utf8'));
  const folder = migrations => {
    const at = path.join(dir, 'release-' + ++n); fs.mkdirSync(path.join(at, stable ? 'meta' : '.'), { recursive: true });
    if (stable) fs.writeFileSync(path.join(at, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: migrations.map((m, idx) => ({ idx, version: '7', when: m.when ?? journal.entries.find(e => e.tag + '.sql' === m.id).when, tag: m.id.replace(/\.sql$/, ''), breakpoints: true })) }));
    for (const m of migrations) if (stable) fs.writeFileSync(path.join(at, m.id), m.sql); else { fs.mkdirSync(path.join(at, m.id)); fs.writeFileSync(path.join(at, m.id, 'migration.sql'), m.sql); }
    return at;
  };
  const last = stable ? journal.entries.at(-1).when : 0;
  return { flavour, base: list.slice(0, base), changes: list.slice(base), notes, folder, tidy, exported: tidy(exported.out.split('\n').filter(l => !/^Reading config/.test(l)).join('\n')),
    extra: (name, sql, offset = 1) => (stable ? { name, id: `99${offset}_${name}.sql`, sql, when: last + offset * 1000 } : { name, id: `202612240000${String(offset).padStart(2, '0')}_${name}`, sql }) };
}
