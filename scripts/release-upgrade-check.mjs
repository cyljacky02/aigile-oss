// 用真的 2.1.1 建站、放資料，再用這版升級：資料不變、結構跟全新安裝一樣。沒被 2.1.1 開過的站要拒絕，而且什麼都不動。
// 需要 git 標籤，所以不在 npm test 裡，CI 另外跑：AIGILE_TEST_PG_URL=postgres://… node scripts/release-upgrade-check.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { assertTestPgUrl, openPgDb } from '../src/db-pg.js';
import { damage, describePg, seed, snapshot } from './migration-safety.mjs';
import { catalog } from './pg-catalog.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)), url = assertTestPgUrl(process.env.AIGILE_TEST_PG_URL ?? '');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-releases-')), schemas = [];
const client = new pg.Client({ connectionString: url });
await client.connect();
const rows = async sql => (await client.query(sql)).rows;

/** 這個版本發佈時的程式 */
async function released(tag) {
  const dir = path.join(temp, tag);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir);
    fs.writeFileSync(dir + '.tar', execFileSync('git', ['archive', tag, 'src', 'migrations', 'package.json'], { cwd: root, maxBuffer: 1e9 }));
    execFileSync('tar', ['-xf', dir + '.tar', '-C', dir]);
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  }
  return (await import(pathToFileURL(path.join(dir, 'src', 'db-pg.js')).href)).openPgDb;
}
/** 依序用這些版本開同一個站；沒有版本＝只建空的 schema */
async function site(name, ...tags) {
  const schema = `upgrade_${name}`;
  schemas.push(schema);
  await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; CREATE SCHEMA "${schema}"`);
  for (const tag of tags) await open(await released(tag), schema);
  await client.query(`SET search_path TO "${schema}"`);
  return schema;
}
async function open(opener, schema) {
  const log = console.log;
  console.log = () => {};
  try { await (await opener(url, { schema, legacyProjects: false, max: 1 })).close(); } finally { console.log = log; }
}
const structure = async schema => Object.fromEntries(Object.entries(await catalog(client, schema)).map(([kind, lines]) => [kind, lines.filter(line => !line.includes('schema_migrations'))]));

try {
  const newest = await site('fresh');
  await open(openPgDb, newest);
  const wanted = await catalog(client, newest);

  const frozen = await site('frozen');
  await client.query(fs.readFileSync(new URL('./fixtures/postgres-v2.1.1.sql', import.meta.url), 'utf8'));

  // 直接裝 2.1.1，和從第一個支援 PostgreSQL 的版本一路升上來（欄位順序不同）
  for (const [name, ...tags] of [['installed', 'v2.1.1'], ['grown', 'v1.0.6', 'v2.1.1']]) {
    const schema = await site(name, ...tags);
    if (name === 'installed') assert.deepEqual(await structure(schema), await structure(frozen), 'fixtures/postgres-v2.1.1.sql 跟真的 2.1.1 不同');
    for (const sql of seed(await describePg(rows), new Map())) await client.query(sql);
    const before = await snapshot(await describePg(rows), rows);
    await open(openPgDb, schema);
    // 啟動時會把 0 補成 24 小時後到期
    assert.deepEqual(damage(before, await snapshot(await describePg(rows), rows)).filter(line => line !== 'participants.token_expires_at：值變了'), [], `${tags.join(' → ')} 升級後資料變了`);
    assert.deepEqual(await catalog(client, schema), wanted, `${tags.join(' → ')} 升級後的結構跟全新安裝不同`);
    console.log(`✓ ${tags.join(' → ')} → 這版`);
  }

  for (const tag of ['v2.1.0', 'v1.0.6']) {
    const schema = await site('older', tag), before = await catalog(client, schema);
    await assert.rejects(open(openPgDb, schema), /2\.1\.1/);
    assert.deepEqual(await catalog(client, schema), before, `拒絕 ${tag} 的站時不能動到它`);
    console.log(`✓ ${tag}：說明要先升到 2.1.1，沒有動到資料庫`);
  }
  console.log(`release-upgrade-check：全部通過（PostgreSQL ${(await rows('SHOW server_version'))[0].server_version}）`);
} finally {
  for (const schema of schemas) await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await client.end();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
