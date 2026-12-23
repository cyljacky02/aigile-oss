// What `drizzle-kit generate` writes for a renamed column when the question is answered with its default (Enter), or as "create" in the hints.
import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import { save } from '../lib/lab.mjs'; import { FLAVOURS, kit, home, schemaFile, work, rel, migrationFiles } from '../lib/kit.mjs';
const out = {}; for (const flavour of FLAVOURS) {
  const dir = work(flavour, 'rename'), file = path.join(dir, 'schema.ts'), config = { schema: rel(flavour, file), out: rel(flavour, path.join(dir, 'out')) }, s = fs.readFileSync(schemaFile(flavour), 'utf8'), i = s.indexOf('pgTable("account_notices"');
  fs.writeFileSync(file, s); kit(flavour, 'generate', config, { args: ['--name', 'a'] }); fs.writeFileSync(file, s.slice(0, i) + s.slice(i).replace('\tdetail:', '\tbody:')); if (flavour === 'rc') await new Promise(r => setTimeout(r, 1100));
  const c = path.join(home(flavour), '.tmp/rename-default.config.ts'); fs.writeFileSync(c, `export default ${JSON.stringify({ dialect: 'postgresql', ...config })}`);
  spawnSync('python3', [fileURLToPath(new URL('./answer.py', import.meta.url)), 'enter', process.execPath, `node_modules/drizzle-kit/${flavour === 'rc' ? 'bin.js' : 'bin.cjs'}`, 'generate', '--config', '.tmp/rename-default.config.ts', '--name', 'b'], { cwd: home(flavour), encoding: 'utf8' });
  const files = migrationFiles(flavour, path.join(dir, 'out')); out[flavour] = files.length === 2 ? fs.readFileSync(files[1].file, 'utf8').trim() : `${files.length} files`; }
console.log(out); save('rename-default.json', out);
