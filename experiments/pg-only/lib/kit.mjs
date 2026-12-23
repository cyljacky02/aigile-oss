// Runs drizzle-kit 0.31.11 ("stable", this folder) or 1.0.0-rc.6 ("rc", rc/).
import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process'; import { createRequire } from 'node:module'; import { pathToFileURL } from 'node:url';
import { HERE } from './lab.mjs';
export const FLAVOURS = (process.env.EVAL_DRIZZLE || 'stable,rc').split(',');
export const home = flavour => (flavour === 'rc' ? path.join(HERE, 'rc') : HERE);
export const schemaFile = flavour => (flavour === 'rc' ? path.join(HERE, 'rc/schema.ts') : path.join(HERE, 'drizzle/schema.ts'));
/** Imports a module of that Drizzle version, for example drizzle-orm/node-postgres */
export const load = (flavour, name) => { const require = createRequire(path.join(home(flavour), 'package.json')); return import(pathToFileURL(import.meta.resolve ? require.resolve(name) : name).href); };
let n = 0;
export function kit(flavour, command, config, { input, args = [] } = {}) {
  const dir = path.join(home(flavour), '.tmp'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `drizzle-${process.pid}-${++n}.config.ts`); fs.writeFileSync(file, `export default ${JSON.stringify({ dialect: 'postgresql', ...config }, null, 1)};\n`);
  const r = spawnSync(process.execPath, [path.join(home(flavour), 'node_modules/drizzle-kit', flavour === 'rc' ? 'bin.js' : 'bin.cjs'), command, '--config', path.relative(home(flavour), file), ...args], { cwd: home(flavour), encoding: 'utf8', input, timeout: 60_000 });
  fs.rmSync(file); const clean = s => (s ?? '').replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').split('\n').filter(l => l.trim() && !/fetching|fetched/.test(l)).join('\n');
  return { status: r.status, signal: r.signal, out: clean(r.stdout), err: clean(r.stderr) };
}
/** Path of the drizzle output relative to that version's folder (drizzle-kit 0.31 does not accept absolute paths everywhere) */
export const work = (flavour, name) => { const dir = path.join(home(flavour), '.tmp', name); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); return dir; };
export const rel = (flavour, p) => './' + path.relative(home(flavour), p);
/** Every migration.sql in order: 0.31 writes files, 1.0 writes folders */
export const migrationFiles = (flavour, out) => fs.readdirSync(out).filter(f => (flavour === 'rc' ? fs.existsSync(path.join(out, f, 'migration.sql')) : f.endsWith('.sql'))).sort().map(f => ({ name: f, file: flavour === 'rc' ? path.join(out, f, 'migration.sql') : path.join(out, f) }));
