// The same random requests against two checkouts, for example before and after a module moved. Compares every response and 11 tables.
//   node fuzz/run.mjs <old checkout> <new checkout> [seed=1] [requests=1500]
// SQLite by default; FUZZ_DB=d1 for D1 in local workerd; AIGILE_TEST_PG_URL for PostgreSQL. Both checkouts need node_modules.
// Phase 2.4: git worktree add ../old e87427c, and refactor/backend-group-2 as the new one.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const [before, after, seed = '1', count = '1500'] = process.argv.slice(2), here = path.dirname(fileURLToPath(import.meta.url)), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fuzz-'));
const run = (root, log) => { // the newer contract kit, plus a way to log the tables
  root = path.resolve(root); const kit = path.join(root, 'scripts/zz-kit.mjs'); let text = fs.readFileSync(path.join(path.resolve(after), 'scripts/contract-kit.mjs'), 'utf8').replace('  return { db, ', '  return { note: entry => log.push(plain(entry)), db, ');
  if (process.env.FUZZ_DB === 'd1') text = text.replace("await openTestDb(path.join(dir, 'switch.db'))", `await (await import('${path.join(here, 'd1.mjs')}')).openD1('${root}')`);
  fs.writeFileSync(kit, text); try { const r = spawnSync(process.execPath, [path.join(here, 'requests.mjs'), root, seed, count], { env: { ...process.env, CONTRACT_LOG: log }, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr.slice(-2000)); } finally { fs.rmSync(kit); }
};
const a = path.join(tmp, 'old'), b = path.join(tmp, 'new'); run(before, a); run(after, b);
process.stdout.write(spawnSync(process.execPath, [path.join(here, 'compare.mjs'), a, b], { encoding: 'utf8' }).stdout); fs.rmSync(tmp, { recursive: true, force: true });
