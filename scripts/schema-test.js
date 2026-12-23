// 只跑 schema.sql 建出的新資料庫，要有 migrations 加過的每個表、欄位與索引
// 曾發生：schema.sql 的 messages 沒有 project 欄位（只靠升級檔補），新站的專案清單 API 出錯，畫面「0 個專案」
// 用法：node scripts/schema-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import { listMigrations } from '../src/migrations.js';
import { emptySchema } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-schema-'));
const { pool, rows } = await emptySchema(dir);
try {
  await pool.query(fs.readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8'));
  const columns = new Set((await rows("SELECT table_name || '.' || column_name AS name FROM information_schema.columns WHERE table_schema = current_schema()")).map(r => r.name));
  const tables = new Set([...columns].map(name => name.split('.')[0]));
  const indexes = new Set((await rows('SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema()')).map(r => r.name));
  const files = listMigrations(fileURLToPath(new URL('../migrations/', import.meta.url))).map(f => ({ name: f.name, sql: f.sql.replace(/--.*$/gm, '') }));
  const all = files.map(f => f.sql).join('\n');
  const names = (sql, re) => [...sql.matchAll(re)].map(m => m[1]);
  const dropped = new Set(names(all, /DROP INDEX\s+(?:IF EXISTS\s+)?(\w+)/gi)); // 後來拿掉或改名的不算
  const droppedTables = new Set([...names(all, /DROP TABLE\s+(?:IF EXISTS\s+)?(\w+)/gi), ...names(all, /ALTER TABLE\s+(\w+)\s+RENAME TO/gi)]);
  const miss = [];
  let seen = 0;
  const need = (ok, what) => { seen++; if (!ok) miss.push(what); };
  for (const { name, sql } of files) {
    for (const [, table, changes] of sql.matchAll(/ALTER TABLE\s+(\w+)([^;]*)/gi)) {
      for (const column of names(changes, /ADD COLUMN\s+(?:IF NOT EXISTS\s+)?(\w+)/gi)) need(columns.has(`${table}.${column}`), `${name}: ${table}.${column}`);
    }
    for (const table of names(sql, /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(\w+)/gi)) need(tables.has(table) || droppedTables.has(table), `${name}: 表 ${table}`);
    for (const index of names(sql, /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF NOT EXISTS\s+)?(\w+)/gi)) need(indexes.has(index) || dropped.has(index), `${name}: 索引 ${index}`);
  }
  assert.deepEqual(miss, [], 'schema.sql 少了 migrations 加的欄位／索引：' + miss.join('、'));
  assert.ok(seen > 100, `升級檔裡找得到要檢查的東西（${seen} 個）`);
  console.log('schema-test：全部通過');
} catch (e) {
  console.error('schema-test 失敗：', e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
  fs.rmSync(dir, { recursive: true, force: true });
}
