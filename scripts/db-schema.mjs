// 從 src/db/schema.ts 和 src/db/extras.sql 產生 src/schema.sql（全新的站用它建表，伺服器不需要 drizzle-kit）。
//   npm run db:schema               重新產生
//   npm run db:schema -- --check    只檢查，不一致就失敗（npm run server:check 會跑）
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)), target = path.join(root, 'src/schema.sql');
const kitDir = path.join(root, 'node_modules/drizzle-kit'), { bin } = JSON.parse(fs.readFileSync(path.join(kitDir, 'package.json'), 'utf8'));
const kit = path.join(kitDir, bin['drizzle-kit'] ?? bin);
const exported = execFileSync(process.execPath, [kit, 'export', '--dialect=postgresql', '--schema=src/db/schema.ts'], { cwd: root, encoding: 'utf8' })
  .replaceAll('"public".', '') // 寫死 public 的話，DATABASE_SCHEMA 就不能用
  .replace(/^(\t"\w+" text)(?! COLLATE)/gm, '$1 COLLATE "C"');

const tables = new Map(), indexes = [];
for (const statement of exported.split(/;\s*(?:--> statement-breakpoint)?\s*\n/).map(part => part.trim()).filter(Boolean)) {
  const table = /^CREATE TABLE "(\w+)" \(\n([\s\S]*)\n\)$/.exec(statement);
  const added = /^ALTER TABLE "(\w+)" ADD (CONSTRAINT [\s\S]+)$/.exec(statement);
  const index = /^CREATE (UNIQUE )?INDEX (?=")([\s\S]+)$/.exec(statement);
  // 每張表加上流水號；事後才加的限制寫回表裡，整份才能重複執行
  if (table) tables.set(table[1], ['\trowid bigint GENERATED ALWAYS AS IDENTITY UNIQUE', ...table[2].split(',\n')]);
  else if (added) tables.get(added[1]).push('\t' + added[2]);
  else if (index) indexes.push(`CREATE ${index[1] ?? ''}INDEX IF NOT EXISTS ${index[2]};`);
  else throw new Error(`不認得 drizzle-kit 產生的這一句，請補在 scripts/db-schema.mjs：\n${statement}`);
}
// 被參照的表先建
const ordered = new Set(), visit = name => {
  if (ordered.has(name)) return;
  for (const line of tables.get(name)) for (const [, parent] of line.matchAll(/REFERENCES "(\w+)"/g)) if (parent !== name) visit(parent);
  ordered.add(name);
};
for (const name of tables.keys()) visit(name);
const created = [...ordered].map(name => `CREATE TABLE IF NOT EXISTS "${name}" (\n${tables.get(name).join(',\n')}\n);`);

const [before, after] = fs.readFileSync(path.join(root, 'src/db/extras.sql'), 'utf8').replace(/^--.*\n--.*\n/, '').split('-- <資料表>\n');
const text = `-- 由 scripts/db-schema.mjs 從 src/db/schema.ts 和 src/db/extras.sql 產生，不要手改\n${before}\n${created.join('\n')}\n\n${indexes.join('\n')}\n\n${after}`;
if (!process.argv.includes('--check')) fs.writeFileSync(target, text);
else if (fs.readFileSync(target, 'utf8') !== text) {
  console.error('src/schema.sql 跟 src/db/schema.ts 不一致：請執行 npm run db:schema，再一起提交');
  process.exitCode = 1;
}
