// 改完 src/db/schema.ts 之後，產生升級檔草稿：比對改之前（git 上的）和現在的結構，寫成 migrations/ 的下一個編號。
//   npm run db:draft -- add_nickname                     跟 origin/main 分開之後改了什麼
//   npm run db:draft -- add_nickname --from=<commit>     改之前的結構在別的地方
//   npm run db:draft -- add_nickname --hints='[…]'       分不出是改名還是新增時，它會列出問題和要填的內容
// 草稿一定要看過再用：不會補資料，也不知道刪掉的東西還要不要。有沒有弄丟資料由 migration-safety-test 檢查。
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listMigrations, MIGRATION_RE, versionOf } from '../src/node/migrations.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const kitDir = path.join(root, 'node_modules/drizzle-kit'), { bin } = JSON.parse(fs.readFileSync(path.join(kitDir, 'package.json'), 'utf8'));
const kit = path.join(kitDir, bin['drizzle-kit'] ?? bin);

const inRoot = file => path.relative(root, file).replaceAll('\\', '/'); // drizzle-kit 在 Windows 也要用 /

/** before、after：schema.ts 的內容。回傳升級的 SQL；沒有改變就是空的 */
export function draft(before, after, hints) {
  fs.mkdirSync(path.join(root, 'generated'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'generated/db-draft-')); // 放在專案裡，schema.ts 才找得到 drizzle-orm
  const schema = path.join(dir, 'schema.ts'), out = path.join(dir, 'out');
  const generate = (name, content, ...more) => {
    fs.writeFileSync(schema, content);
    const { status, stdout, stderr } = spawnSync(process.execPath, [kit, 'generate', '--dialect=postgresql', `--schema=${inRoot(schema)}`, `--out=${inRoot(out)}`, `--name=${name}`, ...more],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (status) throw new Error(stdout + stderr);
    const made = fs.readdirSync(out).find(folder => folder.endsWith(`_${name}`));
    return made ? fs.readFileSync(path.join(out, made, 'migration.sql'), 'utf8') : '';
  };
  try {
    generate('before', before);
    return ours(generate('after', after, ...(hints ? [`--hints=${hints}`] : [])));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** 補上我們的表都有的：文字用 "C" 排序、流水號 rowid；不寫死 public，DATABASE_SCHEMA 才能用 */
const ours = sql => sql.replaceAll('"public".', '').replace(/--> statement-breakpoint/g, '')
  .replace(/^(\t"\w+" text|ALTER TABLE "\w+" ADD COLUMN "\w+" text|ALTER TABLE "\w+" ALTER COLUMN "\w+" SET DATA TYPE text)(?! COLLATE)/gm, '$1 COLLATE "C"')
  .replace(/^(CREATE TABLE "\w+" \(\n)/gm, '$1\trowid bigint GENERATED ALWAYS AS IDENTITY UNIQUE,\n')
  .replace(/\n{2,}/g, '\n').trim();

function main() {
  const args = process.argv.slice(2), option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const git = (...rest) => execFileSync('git', rest, { cwd: root, encoding: 'utf8', maxBuffer: 1e8 });
  const name = args.find(arg => !arg.startsWith('--')), dir = path.join(root, 'migrations');
  const file = `${String(versionOf(listMigrations(dir).map(item => item.name)) + 1).padStart(3, '0')}_${name}.sql`;
  if (!name || !MIGRATION_RE.test(file)) throw new Error('用法：npm run db:draft -- 英文小寫說明，例如 add_nickname');
  const from = option('from') ?? git('merge-base', 'HEAD', 'origin/main').trim();
  const sql = draft(git('show', `${from}:src/db/schema.ts`), fs.readFileSync(path.join(root, 'src/db/schema.ts'), 'utf8'), option('hints'));
  if (!sql) return console.log(`src/db/schema.ts 跟 ${from.slice(0, 7)} 的結構一樣，不用升級檔`);
  fs.writeFileSync(path.join(dir, file), `-- 草稿：看過、補上要搬的資料，再把這一行換成為什麼要改\n${sql}\n`);
  console.log(`寫好 migrations/${file}：\n\n${sql}\n\n接著：看過並修改 → npm run db:schema → node scripts/migration-safety-test.js`);
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
