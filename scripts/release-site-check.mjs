// 用真的 2.1.1 建一個像真的站、放滿資料，再換成這一版：資料不變、每一種人看到的一樣、舊的登入和金鑰能用、做到一半的事能接著做。
// 只比結構和每張表幾列假資料的是 release-upgrade-check.mjs；這一支真的執行兩版的伺服器，用它們自己的 API。
// 需要 git 標籤和建置好的 dist/，CI 另外跑：
//   AIGILE_TEST_PG_URL=postgres://… node scripts/release-site-check.mjs
//   --large        另外放兩萬則訊息、三千張卡，量升級和常用頁面的時間（CI 不跑）
//   --counts       列出每張表有幾列
//   --code 資料夾   用別的程式當這一版，例如故意改壞的，確認這支抓得到
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { assertTestPgUrl, testDatabaseFor } from '../src/node/db-pg.ts';
import { generateVapidKeys } from '../src/messages/web-push.ts';
import { fillCards, fillMessages, fillPeople, roster, DAY, PASSWORD } from './release-site/fill.mjs';
import { fillFlows } from './release-site/fill-flows.mjs';
import { fillComputers, fillLibrary, fillWorkspace, finishSite, lastMinute, weekLater } from './release-site/fill-more.mjs';
import { differences, pagesOf, signIn, unvisited, visitAll } from './release-site/pages.mjs';
import { codeAs, outside, releasedCode, ROOT, startSite, stopAll } from './release-site/server.mjs';
import { carryOn, carryOnInTeam, checkFiles, checkLogins } from './release-site/after.mjs';
import { compareBackup, exportBackup, firstAdmin, importBackup } from './release-site/backup.mjs';
import { isWhole, judge } from './release-site/expected.mjs';
import { catalog } from './pg-catalog.mjs';

const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1];
const url = assertTestPgUrl(process.env.AIGILE_TEST_PG_URL ?? ''), code = args.includes('--code') ? path.resolve(option('--code')) : ROOT;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-site-')), schemas = [];
const pool = new pg.Pool({ connectionString: url, max: 4 });
const startedAt = performance.now(), say = text => console.log(`${((performance.now() - startedAt) / 1000).toFixed(1).padStart(6)} 秒  ${text}`);

/** 每張表每一列，用內部流水號當鑰匙 */
async function snapshot(schema) {
  const { rows } = await pool.query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY 1", [schema]), tables = new Map();
  for (const { name } of rows) tables.set(name, new Map((await pool.query(`SELECT * FROM "${schema}"."${name}"`)).rows.map(row => [row.rowid, JSON.parse(JSON.stringify(row))])));
  return tables;
}
/** 哪些列變了：[表, 做了什麼, 之前, 之後, 變的欄位] */
function changedRows(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].flatMap(table => {
    const old = before.get(table) ?? new Map(), now = after.get(table) ?? new Map();
    return [...new Set([...old.keys(), ...now.keys()])].flatMap(id => {
      const [a, b] = [old.get(id), now.get(id)], columns = a && b ? [...new Set(differences(a, b).map(([at]) => at.split('.')[1]))] : [];
      return a && b && !columns.length ? [] : [{ table, what: !a ? '多了' : !b ? '少了' : '改了', before: a, after: b, columns }];
    });
  });
}
/** 啟動後的排程在背景做，等到資料不再變 */
async function settled(schema) {
  for (let last = await snapshot(schema); ;) {
    await new Promise(resolve => setTimeout(resolve, 400));
    const now = await snapshot(schema);
    if (!changedRows(last, now).length) return now;
    last = now;
  }
}
const newSchema = async name => { await pool.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`); await pool.query(`CREATE SCHEMA "${name}"`); schemas.push(name); return name; };
const short = value => { const text = JSON.stringify(value) ?? '沒有'; return text.length > 160 ? text.slice(0, 160) + '…' : text; };

const world = await outside(), keys = await generateVapidKeys();
/** 這個站沒有資料的表：公司目錄要真的 LDAP；綁瀏覽器的配對 2.1.1 已經不寫 */
const EMPTY = ['directory_identities', 'launcher_browser_requests'];
const problems = [];
/** 有問題就全部列出來再停，一次看得完 */
function report() {
  if (!problems.length) return;
  for (const line of problems.slice(0, 60)) console.error(`✗ ${line}`);
  throw new Error(`${problems.length} 個沒有預期到的不同`);
}
try {
  // ==================== 2.1.1 的站 ====================
  const old = releasedCode('v2.1.1', path.join(temp, 'v2.1.1')), dataDir = path.join(temp, 'data'); fs.mkdirSync(dataDir);
  const schema = await newSchema(testDatabaseFor(dataDir)); // 2.1.1 的測試模式只認這個名稱的 schema
  const common = { SITE_OUTSIDE: world.url, DATA_DIR: dataDir, ADMIN_PASSWORD: 'first-password', OPEN_JOIN: '1', RATE_LIMIT_PER_MIN: '1000000', JOIN_LIMIT_PER_HOUR: '1000', UPDATE_CHECK: '0', TEAM_CACHE_MS: '0', PEOPLE_CHECK_MS: '1', VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:a@example.com' };
  const env = { ...common, DATABASE_URL: url, DATABASE_SCHEMA: schema, WORKSPACE_SELECTION: '1' };
  const start = Date.now() - 11 * DAY; // 填資料會往前走十一天多，走到現在：資料庫的觸發器看的是真的時間
  let site = await startSite({ dir: old, env, clock: { now: start } });
  const { port } = site, restart = async (dir, clock, more = env) => startSite({ dir, env: more, clock, port });
  const w = roster(site, async (sql, values) => { const client = await pool.connect(); try { await client.query(`SET search_path TO "${schema}"`); return (await client.query(sql, values)).rows; } finally { await client.query('SET search_path TO DEFAULT'); client.release(); } }, start);
  Object.assign(w, { adminPassword: common.ADMIN_PASSWORD, world });
  for (const fill of [fillPeople, fillMessages, fillCards, weekLater, fillFlows, fillLibrary, fillComputers]) await fill(w);
  await site.stop();
  site = w.site = await restart(old, { now: w.now }, { ...common, AIGILE_TEST_PG_URL: url, AIGILE_TEST_PROJECTS: '1', ACCESS_SHADOW: '1' });
  await fillWorkspace(w); await site.stop();
  site = w.site = await restart(old, { now: w.now }); await finishSite(w); await w.cutOff(); await lastMinute(w); await site.stop(); world.hookStatus = 200;
  say('2.1.1 的站填好了');

  // ==================== 升級前的樣子 ====================
  // 時鐘停在同一刻，兩版的答案才能逐字比。先問一輪（已讀、上線時間這些第一次才會寫），第二輪的答案才算
  assert.ok(w.now > Date.now(), '填完要走過現在的時間');
  const frozen = { now: w.now + 1000, frozen: true }; w.now = frozen.now;
  site = w.site = await restart(old, frozen); await settled(schema);
  while ((await w.db("SELECT 1 FROM flow_deliveries WHERE state = 'queued' AND next_at <= $1 LIMIT 1", [w.now])).length) { await site.tick(); await settled(schema); } // 該送的通知一次只送幾則，先送完
  const pages = await pagesOf(w);
  assert.deepEqual(unvisited(pages), [], '這些讀取 API 沒有問到，請加進 release-site/pages.mjs');
  await signIn(site, pages); await visitAll(site, pages.filter(([, url]) => !/[?&]q=/.test(url)));
  await site.stop(); site = w.site = await restart(old, frozen); await settled(schema); await signIn(site, pages); // 第一輪記在記憶體裡的也不算
  const before = await visitAll(site, pages);
  assert.deepEqual([...before].filter(([page, { body }]) => body?.error?.message === '找不到此 API' && !page.endsWith('/nothing-here')).map(([page]) => page), [], '網址寫錯，等於沒有檢查');
  const backup = await exportBackup(site, w.people.Boss), oldRows = await settled(schema);
  const blank = [...oldRows].filter(([, rows]) => !rows.size).map(([table]) => table); assert.deepEqual(blank, EMPTY, '沒有資料的表');
  await site.stop();
  if (args.includes('--counts')) console.log([...oldRows].map(([table, rows]) => `${table} ${rows.size}`).join('、'));
  say(`2.1.1 回答了 ${pages.length} 個請求；資料庫 ${oldRows.size} 張表、${[...oldRows.values()].reduce((sum, rows) => sum + rows.size, 0)} 列`);

  // ==================== 升級：兩台同時啟動，只升級一次 ====================
  const pair = await Promise.all([restart(code, frozen), startSite({ dir: code, env, clock: frozen })]);
  assert.equal(pair.filter(({ output }) => /資料庫升級：套用/.test(output.join(''))).length, 1, '兩台同時啟動，只有一台升級');
  await pair[1].stop(); site = w.site = pair[0];
  const describe = ({ table, what, columns, before: a, after: b }) => `資料列 ${table} ${what} ${columns}：${short(columns.length ? columns.map(name => a[name]) : a)} → ${short(columns.length ? columns.map(name => b[name]) : b)}`;
  const upgraded = changedRows(oldRows, await settled(schema)), isMigration = ({ table, what }) => table === 'schema_migrations' && what === '多了';
  assert.deepEqual(upgraded.filter(isMigration).map(({ after: { name } }) => name), fs.readdirSync(path.join(code, 'migrations')).filter(name => name.endsWith('.sql')).sort(), '套用的升級檔');
  // 排程多記兩件事：這個時段做過了、今天的夜間整理做過了（#146）
  const isTurn = ({ table, what, after: row }) => table === 'app_settings' && what === '多了' && ['sched_at:run', 'sched_at:night'].includes(row.key); assert.equal(upgraded.filter(isTurn).length, 2, '排程的紀錄');
  // 文件從磁碟搬進資料庫，內容跟 2.1.1 存檔時記的 SHA-256 一樣；主密鑰只多一個指紋，它自己不在資料庫裡（3.1）
  const isMoved = ({ table, what, after: row }) => table === 'file_chunks' && what === '多了' && /^(restore-)?docs\//.test(row.file_id), isPrint = ({ table, what, after: row }) => table === 'app_settings' && what === '多了' && row.key === 'master_key_fingerprint';
  const { rows: documents } = await pool.query(`SELECT d.id, d.sha256, encode(sha256(string_agg(c.data, ''::bytea ORDER BY c.idx)), 'hex') AS moved FROM "${schema}".docs d LEFT JOIN "${schema}".file_chunks c ON c.file_id = 'docs/' || d.id WHERE d.deleted_at IS NULL GROUP BY d.id, d.sha256`); assert.ok(documents.length > 3); for (const { id, sha256, moved } of documents) assert.equal(moved, sha256, `文件 ${id} 搬完的內容`);
  assert.equal(upgraded.filter(isPrint).length, 1, '主密鑰的指紋'); problems.push(...upgraded.filter(each => ![isMigration, isTurn, isMoved, isPrint].some(is => is(each))).map(describe));
  await signIn(site, pages); const after = await visitAll(site, pages);
  const found = [...before].flatMap(([page, answer]) => differences(answer, after.get(page), '', at => isWhole(page, at)).map(([at, a, b]) => ({ page, at, before: a, after: b }))), { unexpected, used } = judge(found);
  problems.push(...unexpected.map(({ page, at, before: a, after: b }) => `回應 ${page} ${at}：${short(a)} → ${short(b)}`));
  say('這一版回答了同樣的請求。故意不同的：'); for (const [{ why }, count] of used) console.log(`            ${String(count).padStart(3)} 處  ${why}`);
  if (!problems.length) for (const [{ why, sometimes }, count] of used) if (!count && !sometimes) problems.push(`預期的不同沒有出現，規則過期了：${why}`);

  // 再啟動一次，什麼都不變
  await settled(schema); await site.stop(); const stopped = await snapshot(schema); site = w.site = await restart(code, frozen);
  problems.push(...changedRows(stopped, await settled(schema)).map(each => `第二次啟動：${describe(each)}`));
  report();

  // ==================== 接著用 ====================
  await site.setClock({ now: w.now }); w.site = site; await checkLogins(w); await checkFiles(w); say('舊的登入、金鑰、檔案都能用');
  await carryOn(w); await site.stop(); say('2.1.1 做到一半的都接著做完');
  site = w.site = await restart(code, { now: w.now }, { ...env, PROJECT_CLAIM_WRITES: '1' }); await carryOnInTeam(w);
  await w.verified(w.people.Boss); const later = await exportBackup(site, w.people.Boss); await site.stop(); say('第二個工作區可以寫入');

  // ==================== 備份：2.1.1 的、這一版的，各匯入一個空站 ====================
  const [{ version }] = [JSON.parse(fs.readFileSync(path.join(code, 'package.json'), 'utf8'))], empty = async (name, dir) => {
    const target = await newSchema(`${schema}_${name}`), data = path.join(temp, name); fs.mkdirSync(data);
    const fresh = await startSite({ dir, env: { ...env, DATA_DIR: data, DATABASE_SCHEMA: target }, clock: { now: w.now } });
    await Promise.all(Array.from({ length: 6 }, () => fresh.ok(null, '/api/health'))); // 新站同時來很多人，也只建一個專案（#121）
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM "${target}".projects`)).rows[0].n, 1, '新站的專案');
    return { site: fresh, schema: target, admin: await firstAdmin(fresh, common.ADMIN_PASSWORD) };
  };
  const client = await pool.connect(); // 結構跟全新安裝的一樣
  try {
    // 發布前 package.json 還是 2.1.1：裝成 3.0.0，才是使用者會遇到的
    const next = version.startsWith('2.') ? codeAs(code, '3.0.0', path.join(temp, 'code-next')) : code, first = await empty('from_old', next);
    const wanted = await catalog(client, first.schema), got = await catalog(client, schema); for (const kind of Object.keys(wanted)) assert.deepEqual(got[kind], wanted[kind], `升級後的結構跟全新安裝不同：${kind}`);
    for (const [name, target, saved] of [['2.1.1 的備份', first, backup], ['這一版的備份', await empty('from_new', code), later]]) {
      await importBackup(target.site, target.admin, saved);
      const boss = { token: (await target.site.ok(null, '/api/auth/password', 'POST', { username: 'chief', password: PASSWORD })).token }; await target.site.ok(boss, '/api/auth/reauth', 'POST', { password: PASSWORD });
      problems.push(...compareBackup(saved, await exportBackup(target.site, boss)).map(each => `${name}：${each}`)); await target.site.stop();
    }
    say('2.1.1 的備份匯進 3.0.0、這一版的備份匯進這一版，內容都一樣');
  } finally { client.release(); }
  report();
  if (args.includes('--large')) { const { large } = await import('./release-site/large.mjs'); await large({ old, code, env, pool, newSchema, temp, say, admin: common.ADMIN_PASSWORD }); }
  say(`release-site-check：全部通過（PostgreSQL ${(await pool.query('SHOW server_version')).rows[0].server_version}）`);
} catch (error) {
  console.error(error.message.includes('\n') ? error.stack : error); process.exitCode = 1;
} finally {
  await stopAll(); world.close();
  for (const name of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
  await pool.end();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
