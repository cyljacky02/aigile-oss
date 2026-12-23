// server.js 開不了資料庫就停下來說清楚，不會默默開一個新站：
// 1. DATA_DIR 還有 SQLite 的 switch.db、Postgres 卻是空的（升級後還沒搬家）：不啟動、說出搬家指令、資料庫裡什麼都不建
// 2. 資料庫已經有成員，或把 switch.db 移走：照常啟動
// 3. 沒設 DATABASE_URL：說明怎麼設。連不上：說出主機和原因
// 用法：node scripts/sqlite-left-behind-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { connectPg } from '../src/db-pg.js';
import { freePort, until } from './browser-kit.js';
import { migrateSqlite } from './legacy-sqlite/upgrade.mjs';
import { TEST_PG_URL } from './test-db.js';
import { stopChild } from './test-process.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-left-behind-')), kids = [];
const schema = `left_behind_${process.pid}`, dataDir = path.join(tmp, 'data'), old = path.join(dataDir, 'switch.db');
const pg = await connectPg(TEST_PG_URL);
/** 用正式環境的方式啟動（DATABASE_URL），回傳 { base, output } 或 { code, output } */
async function start(env) {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AIGILE_TEST_PG_URL: '', AIGILE_TEST_PROJECTS: '', UPDATE_CHECK: '0', ADMIN_PASSWORD: 'left-behind-pass', PORT: String(port), DATA_DIR: dataDir, ...env } });
  kids.push(child);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
  child.on('close', () => { child.closed = true; });
  await until(() => output.includes(':' + port) || child.closed, 15000, '伺服器啟動或結束');
  return child.closed ? { code: child.exitCode, output } : { base, child, output };
}
const production = { DATABASE_URL: TEST_PG_URL, DATABASE_SCHEMA: schema };
const created = async () => (await pg.query("SELECT nspname AS name FROM pg_namespace WHERE nspname = $1 UNION ALL SELECT table_name FROM information_schema.tables WHERE table_schema = $1", [schema])).rows.map(row => row.name);
const stopped = ({ code, output }) => {
  assert.equal(code, 1, output);
  assert.doesNotMatch(output, /node:internal|^\s+at /m, '不印程式內部的錯誤位置');
  assert.doesNotMatch(output, /postgres:test@/, '不印密碼');
};

try {
  fs.mkdirSync(dataDir);
  const lite = new DatabaseSync(old);
  migrateSqlite(lite);
  lite.exec("INSERT INTO participants (id, kind, name, code, token, created_at, updated_at) VALUES ('p1', 'human', '林志明', 'A1', 'h:1', 't', 't')");
  lite.close();
  const before = fs.readFileSync(old);

  // 1. 還沒搬家
  for (const existing of [false, true]) { // 連 schema 都沒有，或有一個空的 schema
    if (existing) await pg.query(`CREATE SCHEMA ${schema}`);
    const refused = await start(production);
    stopped(refused);
    assert.ok(refused.output.includes(`node scripts/sqlite-to-pg.js --from "${old}"`), refused.output);
    assert.match(refused.output, /docs\/migrate-to-postgres\.md/);
    assert.deepEqual(await created(), existing ? [schema] : [], '資料庫裡什麼都不建');
  }
  assert.ok(before.equals(fs.readFileSync(old)), '不動原本的檔案');

  // 2. switch.db 移走：開新站
  fs.renameSync(old, path.join(tmp, 'switch.db.moved'));
  const fresh = await start(production);
  assert.ok(fresh.base, fresh.output);
  assert.equal((await fetch(fresh.base + '/api/health')).status, 200);
  await stopChild(fresh.child);
  // 已經有成員（搬過家，舊檔案留著）：照常啟動
  assert.ok((await pg.query(`SELECT 1 FROM ${schema}.participants`)).rowCount, '新站有預設管理員');
  fs.copyFileSync(path.join(tmp, 'switch.db.moved'), old);
  const moved = await start(production);
  assert.ok(moved.base, moved.output);
  assert.equal((await fetch(moved.base + '/api/health')).status, 200);
  await stopChild(moved.child);

  // 3. 沒設、連不上
  const missing = await start({ DATABASE_URL: '', DATABASE_SCHEMA: '' });
  stopped(missing);
  assert.match(missing.output, /DATABASE_URL=postgres:\/\/.*README/);
  const port = await freePort();
  const unreachable = await start({ DATABASE_URL: `postgres://postgres:test@127.0.0.1:${port}/aigile`, DATABASE_SCHEMA: '' });
  stopped(unreachable);
  assert.match(unreachable.output, new RegExp(`127\\.0\\.0\\.1:${port}`), unreachable.output);
  assert.match(unreachable.output, /ECONNREFUSED/);
  assert.deepEqual(fs.readdirSync(dataDir).filter(name => name.includes('switch.db')), ['switch.db'], '不會改用檔案開新站');
  assert.ok(before.equals(fs.readFileSync(old)));
  console.log('sqlite-left-behind-test：全部通過');
} finally {
  await Promise.all(kids.map(stopChild));
  await pg.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pg.end();
  fs.rmSync(tmp, { recursive: true, force: true });
}
