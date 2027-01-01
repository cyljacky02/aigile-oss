// server.js 開不了資料庫就停下來說清楚，不印密碼和程式內部的錯誤位置：
// 沒設 DATABASE_URL、連不上、資料庫沒被 2.1.1 開過。PostgreSQL 太舊的情況在 scripts/ci/docker.mjs 用真的 16 測
// 用法：node scripts/database-startup-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectPg } from '../src/node/db-pg.ts';
import { freePort, until } from './browser-kit.js';
import { TEST_PG_URL } from './test-db.js';
import { stopChild } from './test-process.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-startup-')), kids = [], schema = `startup_${process.pid}`;
const pg = await connectPg(TEST_PG_URL);
/** 用正式環境的方式啟動（DATABASE_URL），回傳 { base, output } 或 { code, output } */
async function start(env) {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AIGILE_TEST_PG_URL: '', AIGILE_TEST_PROJECTS: '', UPDATE_CHECK: '0', ADMIN_PASSWORD: 'startup-pass', PORT: String(port), DATA_DIR: dataDir, ...env } });
  kids.push(child);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
  child.on('close', () => { child.closed = true; });
  await until(() => output.includes(':' + port) || child.closed, 15000, '伺服器啟動或結束');
  return child.closed ? { code: child.exitCode, output } : { base, child, output };
}
const production = { DATABASE_URL: TEST_PG_URL, DATABASE_SCHEMA: schema };
const stopped = ({ code, output }) => {
  assert.equal(code, 1, output);
  assert.doesNotMatch(output, /node:internal|^\s+at /m, '不印程式內部的錯誤位置');
  assert.doesNotMatch(output, /postgres:test@/, '不印密碼');
};

try {
  const fresh = await start(production);
  assert.ok(fresh.base, fresh.output);
  assert.equal((await fetch(fresh.base + '/api/health')).status, 200);
  await stopChild(fresh.child);

  await pg.query(`DELETE FROM ${schema}.schema_migrations`);
  const old = await start(production);
  stopped(old);
  assert.match(old.output, /2\.1\.1/);

  const missing = await start({ DATABASE_URL: '', DATABASE_SCHEMA: '' });
  stopped(missing);
  assert.match(missing.output, /DATABASE_URL=postgres:\/\/.*README/);

  const port = await freePort();
  const unreachable = await start({ DATABASE_URL: `postgres://postgres:test@127.0.0.1:${port}/aigile`, DATABASE_SCHEMA: '' });
  stopped(unreachable);
  assert.match(unreachable.output, new RegExp(`127\\.0\\.0\\.1:${port}`), unreachable.output);
  assert.match(unreachable.output, /ECONNREFUSED/);
  console.log('database-startup-test：全部通過');
} finally {
  await Promise.all(kids.map(stopChild));
  await pg.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pg.end();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
