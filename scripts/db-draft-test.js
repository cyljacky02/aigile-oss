// 升級檔草稿（npm run db:draft）：改名不會變成刪欄位、分不出來就停下來問，而且草稿真的能在資料庫上執行。
// 用法：node scripts/db-draft-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { draft } from './db-draft.mjs';
import { emptySchema } from './test-db.js';

const read = name => fs.readFileSync(new URL(name, import.meta.url), 'utf8');
const before = read('../src/db/schema.ts');
/** 只改某張表裡的第一個符合處 */
function change(source, table, from, to) {
  const at = source.indexOf(from, source.indexOf(`export const ${table} = pgTable(`));
  assert.ok(at > 0, `${table} 找不到 ${from}`);
  return source.slice(0, at) + to + source.slice(at + from.length);
}
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-db-draft-'));
const { pool, rows } = await emptySchema(temp);
try {
  assert.equal(draft(before, before), '', '沒有改變就沒有草稿');

  const renamed = change(before, 'project_statuses', 'color: text()', 'colour: text()');
  assert.throws(() => draft(before, renamed), /missing_hints[\s\S]*colour/, '改名還是新增，要由人決定');
  const hint = [{ type: 'rename', kind: 'column', from: ['public', 'project_statuses', 'color'], to: ['public', 'project_statuses', 'colour'] }];
  assert.equal(draft(before, renamed, JSON.stringify(hint)), 'ALTER TABLE "project_statuses" RENAME COLUMN "color" TO "colour";');

  let after = change(before, 'batches', 'status: text().notNull(),', 'status: text().notNull(),\n    note: text().default("").notNull(),');
  after = change(after, 'batches', 'version: bigint({ mode: "number" })', 'version: text()');
  after += '\nexport const examples = pgTable("examples", { id: text().primaryKey().notNull(), batch: text().notNull().references(() => batches.id) });\n';
  const sql = draft(before, after);
  await pool.query(read('../src/schema.sql'));
  await rows("INSERT INTO batches (id, project, version, status, content, created_by, created_at, updated_by, updated_at) VALUES ('b', 'p', 3, 'open', '{}', 'x', 'x', 'x', 'x')");
  await pool.query(sql);
  assert.deepEqual((await rows('SELECT version, status, note FROM batches')).map(row => ({ ...row })), [{ version: '3', status: 'open', note: '' }]);
  const columns = await rows("SELECT table_name || '.' || column_name AS name, collation_name AS collation FROM information_schema.columns WHERE table_schema = current_schema() AND (table_name = 'examples' OR table_name = 'batches' AND column_name IN ('note', 'version')) ORDER BY 1");
  assert.deepEqual(Object.fromEntries(columns.map(row => [row.name, row.collation])), { 'batches.note': 'C', 'batches.version': 'C', 'examples.batch': 'C', 'examples.id': 'C', 'examples.rowid': null });
  console.log('db-draft-test：全部通過');
} catch (error) {
  console.error('db-draft-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await pool.end();
  fs.rmSync(temp, { recursive: true, force: true });
}
