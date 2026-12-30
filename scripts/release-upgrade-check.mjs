// 用真的發佈過的程式建站，再用這版升級或搬家，確認每個舊版都過得來。需要 git 標籤，所以不在 npm test 裡，CI 另外跑。
//   AIGILE_TEST_PG_URL=postgres://… node scripts/release-upgrade-check.mjs [v1.0.6 v2.1.0 …]
// 每個版本都在每張表放資料，然後：
//   Postgres 站（1.0.6 起）：這版直接升級。測試用的舊結構檔也在這裡跟真的版本核對。資料要跟 2.1.0 自己升級的結果一樣，結構要跟全新安裝一樣
//   SQLite 站：sqlite-to-pg.js 搬家。資料要跟 2.1.0 升級同一個檔案的結果一樣，來源檔案不能變
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { assertTestPgUrl, openPgDb } from '../src/db-pg.js';
import { describe, seed } from './migration-safety.mjs';
import { POSTGRES_BASELINE } from './legacy-sqlite/upgrade.mjs';
import { catalog } from './pg-catalog.mjs';
import { migrate } from './sqlite-to-pg.js';

const LAST = 'v2.1.0', FIRST_PG = 'v1.0.6';
const FROZEN = { [FIRST_PG]: new URL('./fixtures/postgres-v1.0.6.sql', import.meta.url), [LAST]: POSTGRES_BASELINE }; // 測試和搬家用的舊結構
const root = fileURLToPath(new URL('..', import.meta.url)), url = assertTestPgUrl(process.env.AIGILE_TEST_PG_URL ?? '');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1e9 });
const number = tag => tag.slice(1).split('.').map(Number).reduce((all, part) => all * 1000 + part, 0);
const releases = git('tag', '--list', 'v*').trim().split('\n').filter(tag => /^v\d+\.\d+\.\d+$/.test(tag) && number(tag) <= number(LAST)).sort((a, b) => number(a) - number(b));
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : releases;
assert.ok(wanted.length && wanted.every(tag => releases.includes(tag)), `沒有這些標籤：${wanted.join('、')}（要先 git fetch --tags）`);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-releases-')), schemas = [];
const client = new pg.Client({ connectionString: url });
await client.connect();
const schemaFor = name => { const schema = `upgrade_${name.replace(/\W/g, '_')}`; schemas.push(schema); return schema; };
const drop = schema => client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);

/** 發佈過的程式，放在暫存資料夾 */
function released(tag) {
  const dir = path.join(temp, tag);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir);
    fs.writeFileSync(dir + '.tar', execFileSync('git', ['archive', tag, 'src', 'migrations', 'package.json'], { cwd: root, maxBuffer: 1e9 }));
    execFileSync('tar', ['-xf', dir + '.tar', '-C', dir]);
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  }
  return name => import(pathToFileURL(path.join(dir, 'src', name)).href);
}
const quiet = async work => { const log = console.log; console.log = () => {}; try { return await work(); } finally { console.log = log; } };
const plain = value => (ArrayBuffer.isView(value) ? 'b:' + Buffer.from(value).toString('hex') : value === null || value === undefined ? null : String(value));
const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
const VOLATILE = new Set(['schema_migrations.applied_at', 'participants.token_expires_at']); // 升級的時間、啟動時補成 24 小時後的到期時間

/** 每張表的內容，不看順序和 rowid */
async function contents(schema) {
  const result = {};
  const tables = (await client.query("SELECT table_name AS t, column_name AS c FROM information_schema.columns JOIN information_schema.tables USING (table_schema, table_name) WHERE table_schema = $1 AND table_type = 'BASE TABLE' AND column_name <> 'rowid' ORDER BY 1, 2", [schema])).rows;
  for (const { t, c } of tables) if (!VOLATILE.has(`${t}.${c}`)) (result[t] ??= []).push(c);
  for (const [t, columns] of Object.entries(result)) {
    const { rows } = await client.query({ text: `SELECT ${columns.map(c => `"${c}"`).join(', ')} FROM "${schema}"."${t}"`, rowMode: 'array' });
    result[t] = { columns, rows: sorted(rows.map(row => row.map(plain))) };
  }
  return result;
}
function sqliteContents(file, like) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Object.fromEntries(Object.entries(like).map(([t, { columns }]) => [t, { columns,
      rows: sorted(db.prepare(`SELECT ${columns.map(c => `"${c}"`).join(', ')} FROM "${t}"`).all().map(row => columns.map(c => plain(row[c])))) }]));
  } finally { db.close(); }
}

try {
  const fresh = schemaFor('fresh');
  await drop(fresh);
  await (await openPgDb(url, { schema: fresh, legacyProjects: false, max: 1 })).close();
  const newest = await catalog(client, fresh);

  for (const tag of wanted) {
    const file = path.join(temp, `${tag}.db`);
    const lite = (await released(tag)('db-node.js')).openNodeDb(file, { legacyProjects: false });
    await lite.close?.();
    const db = new DatabaseSync(file);
    const tables = describe(db), statements = seed(tables, new Map());
    for (const sql of statements) db.exec(sql);
    db.close();
    const line = [`${tag}：${tables.size} 張表`];

    if (number(tag) >= number(FIRST_PG)) {
      const [ours, theirs] = [schemaFor(`${tag}_new`), schemaFor(`${tag}_v210`)];
      for (const schema of [ours, theirs]) {
        await drop(schema);
        await (await (await released(tag)('db-pg.js')).openPgDb(url, { schema, legacyProjects: false, max: 1 })).close();
        await client.query(`SET search_path TO "${schema}"`);
        for (const sql of statements) await client.query(sql.replace(/X'(\w+)'/g, "'\\x$1'"));
        await client.query('RESET search_path');
      }
      if (FROZEN[tag]) {
        const frozen = schemaFor(`${tag}_frozen`), structure = async schema => Object.entries(await catalog(client, schema)).map(([kind, lines]) => [kind, lines.filter(line => !line.includes('schema_migrations'))]);
        await drop(frozen);
        await client.query(`CREATE SCHEMA "${frozen}"; SET search_path TO "${frozen}"; ${fs.readFileSync(FROZEN[tag], 'utf8')}; RESET search_path`);
        assert.deepEqual(await structure(frozen), await structure(ours), `${tag} 的舊結構檔跟真的版本不同`);
        line.push('舊結構檔');
      }
      await quiet(async () => (await openPgDb(url, { schema: ours, legacyProjects: false, max: 1 })).close());
      await quiet(async () => (await (await released(LAST)('db-pg.js')).openPgDb(url, { schema: theirs, legacyProjects: false, max: 1 })).close());
      const [mine, reference] = [await contents(ours), await contents(theirs)];
      for (const t of Object.keys(reference)) assert.deepEqual(mine[t], reference[t], `${tag} Postgres 升級後 ${t} 的資料跟 2.1.0 升級的不同`);
      assert.deepEqual(await catalog(client, ours), newest, `${tag} Postgres 升級後的結構跟全新安裝不同`);
      line.push('Postgres 升級');
    }

    const digest = () => createHash('sha256').update(fs.readFileSync(file)).digest('hex'), original = digest();
    const moved = schemaFor(`${tag}_moved`);
    await drop(moved);
    await quiet(() => migrate({ from: file, to: url, schema: moved, log: () => {} }));
    assert.equal(digest(), original, `${tag} 來源檔案被改了`);
    const upgraded = path.join(temp, `${tag}-210.db`);
    fs.copyFileSync(file, upgraded);
    await quiet(async () => (await released(LAST)('db-node.js')).openNodeDb(upgraded, { legacyProjects: false }).close());
    const target = await contents(moved), reference = sqliteContents(upgraded, target);
    for (const t of Object.keys(target)) assert.deepEqual(target[t], reference[t], `${tag} 搬家後 ${t} 的資料跟 2.1.0 升級的不同`);
    assert.deepEqual(await catalog(client, moved), newest, `${tag} 搬家後的結構跟全新安裝不同`);
    line.push('SQLite 搬家');
    console.log(`✓ ${line.join('、')}`);
  }
  console.log(`release-upgrade-check：${wanted.length} 個版本都過得來（Postgres ${(await client.query('SHOW server_version')).rows[0].server_version}）`);
} finally {
  for (const schema of schemas) await drop(schema);
  await client.end();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
