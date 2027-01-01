// 專案清單的快取和卡號：什麼時候重讀、別台伺服器改了多久看得到、寫入失敗不留下錯的；舊代號、搬過家的卡號都查得到；新站的預設專案。
// 用法：node scripts/project-rows-contract-test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const A = '預設專案', B = '第二專案', config = { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0' };
const textOf = sql => String(sql.text ?? sql).replaceAll('"', '');
/** 另一台伺服器，並數它讀了幾次專案表、幾次版本記號。after：每一句查詢做完之後要做的事 */
function server(db) {
  const reads = { rows: 0, version: 0 };
  const count = (sql, args) => { const text = textOf(sql); if (/\.xmin\b/.test(text)) return; /* 每個請求開始時看一次版本，不算 */ if (/^\s*select .* from projects where \(?(projects\.)?deleted_at is null\b/i.test(text)) reads.rows++; if (/^\s*select/i.test(text) && (/'projects_ver'/.test(text) || JSON.stringify(args).includes('projects_ver'))) reads.version++; };
  const hook = { after: null }, spied = method => async (sql, ...args) => { count(sql, args); const result = await db[method](sql, ...args); await hook.after?.(textOf(sql)); return result; };
  const spy = { ...db, get: spied('get'), all: spied('all'), query: spied('query') };
  const call = appCaller(createApp({ db: spy, storage: dbStorage(db), docText: '', config }));
  return { call, hook, async reads(work) { Object.assign(reads, { rows: 0, version: 0 }); await work(); return [reads.rows, reads.version]; } };
}
const { now } = Date; let ahead = 0; Date.now = () => now() + ahead; const later = ms => { ahead += ms; };

const kit = await contractKit('project-rows'), { db, call, ok, fails, person, outcomes } = kit;
try {
  const boss = await kit.signIn(await person('Boss', [A, B])), amy = await person('Amy', [A, B]);
  const one = server(db), two = server(db), names = async ({ call }) => (await call(boss.token, '/api/projects')).body.items.map(({ name }) => name);
  /** 不要求最新的讀取 */
  const usual = ({ call }) => call(boss.token, '/api/me?brief=1');

  // ---------- 什麼時候讀資料庫（專案表、版本記號） ----------
  await names(one); await usual(one);
  assert.deepEqual(await one.reads(() => usual(one)), [0, 0], '一分鐘內不讀'); assert.deepEqual(await one.reads(() => names(one)), [0, 1], '專案頁先比版本，沒變就不重讀');
  later(61_000); assert.deepEqual(await one.reads(() => usual(one)), [0, 1], '一分鐘後比一次版本'); assert.deepEqual(await one.reads(() => usual(one)), [0, 0]);
  later(601_000); assert.deepEqual(await one.reads(() => usual(one)), [1, 1], '最多十分鐘整張重讀');
  // ---------- 另一台改了 ----------
  await names(two); assert.equal((await two.call(boss.token, encodeURI(`/api/projects/${B}`), 'PATCH', { name: 'Renamed' })).status, 200);
  assert.deepEqual(await names(two), [A, 'Renamed'], '自己改的馬上看得到'); assert.deepEqual(await names(one), [A, 'Renamed'], '專案頁馬上看得到別台改的');
  await two.call(boss.token, encodeURI(`/api/projects/${B}`), 'PATCH', { name: 'Again' });
  assert.deepEqual(await one.reads(() => usual(one)), [1, 1], '別台改了，其他頁的下一個請求也重讀'); assert.deepEqual(await one.reads(() => usual(one)), [0, 0]);
  await db.run("UPDATE projects SET name = 'Quietly' WHERE id = ?", B); later(61_000); await usual(one); assert.deepEqual(await names(one), [A, 'Again'], '沒換版本記號就不知道'); later(601_000); assert.deepEqual(await names(one), [A, 'Quietly']);
  // ---------- 改到一半失敗：整個回復，快取也不能留下 ----------
  const { batch, query } = db; let broken = false;
  const fail = text => { if (!broken && /project_events/.test(text) && /^\s*insert/i.test(text)) { broken = true; throw new Error('disk full'); } };
  db.query = async (sql, args) => { fail(textOf(sql)); return query(sql, args); }; db.batch = async (list, ...more) => { for (const [sql] of list) fail(textOf(sql)); return batch(list, ...more); };
  await fails(500, 'INTERNAL', boss, `/api/projects/${B}`, 'PATCH', { name: 'Lost' }); Object.assign(db, { batch, query }); assert.ok(broken);
  assert.deepEqual((await ok(boss, '/api/projects')).items.map(({ name }) => name), [A, 'Quietly']); assert.equal((await db.get('SELECT name FROM projects WHERE id = ?', B)).name, 'Quietly');

  // ---------- 卡號 ----------
  const card = async (project, title) => ok(boss, '/api/cards', 'POST', { project, title, requestId: title, ownerId: amy.id });
  const first = await card(A, 'First'), second = await card(A, 'Second'), other = await card(B, 'Other'); assert.deepEqual([first, second, other].map(({ cardId, legacyId }) => `${cardId} ${legacyId}`), ['MAIN-1 C-101', 'MAIN-2 C-102', 'SECO-1 C-103']);
  const read = async id => call(boss, `/api/cards/${id}?brief=1`), found = async (ids, titles) => { const got = []; for (const id of ids) got.push((await read(id)).body.title ?? '-'); assert.equal(got.join(' '), titles, ids.join(' ')); };
  const [code, number] = first.cardId.split('-');
  await found([first.cardId, first.cardId.toLowerCase(), first.legacyId, first.legacyId.toLowerCase(), second.cardId, other.cardId, `${code}-999`, `${code}-0`, `ZZZ-${number}`, 'C-999999', 'C-1', 'C-0', 'ABCDEF-1', 'A-1', `${code}-1x`, `${code}`], 'First First First First Second Other - - - - - - - - - -');
  await ok(boss, `/api/projects/${A}/code`, 'PUT', { code: 'NEWA' }); await found([`NEWA-${number}`, `newa-${number}`, first.cardId, first.legacyId], 'First First First First'); // 改過代號
  await ok(boss, `/api/projects/${A}/slug`, 'PUT', { slug: 'other-name' }); await found([`NEWA-${number}`], 'First'); // 設過代號就不跟著網址改
  await db.run('UPDATE projects SET archived = 1 WHERE id = ?', B); await db.run("UPDATE app_settings SET value = 'z' WHERE key = 'projects_ver'"); later(61_000); await ok(boss, '/api/projects'); await found([other.cardId, other.legacyId], 'Other Other'); // 封存的專案
  await ok(boss, `/api/projects/${B}/code`, 'PUT', { code: 'GONE' }); await found([other.cardId, 'GONE-1'], '- Other'); // 封存的專案，舊代號不算
  await ok(boss, `/api/projects/${B}/unarchive`, 'POST'); await found([other.cardId, 'GONE-1'], 'Other Other');
  // 搬到別的專案：舊的號碼還找得到同一張
  const moved = await call(boss, `/api/cards/${second.legacyId}`, 'PATCH', { project: B, version: (await read(second.legacyId)).body.version }); assert.equal(moved.status, 200); await found([second.cardId, second.cardId.replace(code, 'NEWA'), second.legacyId, (await read(second.legacyId)).body.cardId], 'Second Second Second Second');
  // 沒有設代號的專案，代號從網址英文名來；重複時往後排
  for (const [name, slug] of [['Mobile', 'mobile-app'], ['Mobile 2', 'mobile-api'], ['Short', 'x1'], ['Digits', '12345']]) await ok(boss, '/api/projects', 'POST', { name, slug }); assert.deepEqual((await ok(boss, '/api/projects')).items.map(({ code: own, slug }) => `${own} ${slug}`), ['NEWA other-name', 'GONE second', 'MOBI mobile-app', 'MOBIA mobile-api', 'PJE x1', 'PJF 12345']);
  // ---------- 同一台伺服器，讀和改交錯 ----------
  const { call: here, hook } = server(db), seen = async id => (await here(boss.token, `/api/cards/${first.cardId.replace(code, id)}?brief=1`)).body.title ?? '-', setCode = name => here(boss.token, encodeURI(`/api/projects/${A}/code`), 'PUT', { code: name }), list = () => here(boss.token, '/api/projects');
  /** 卡住第一句符合的查詢：hit 是它跑到了，release 才把結果交回去 */
  const hold = pattern => { let hit, release; const waiting = new Promise(done => { release = done; }), reached = new Promise(done => { hit = done; }); hook.after = async text => { if (!pattern.test(text)) return; hook.after = null; hit(); await waiting; }; return { hit: reached, release }; };
  await list();
  // 讀到一半（卡在最後讀代號那句）被改掉：讀到的是舊的，不能當成最新的留下來
  later(61_000); await db.run("UPDATE app_settings SET value = 'again' WHERE key = 'projects_ver'"); const slow = hold(/from app_settings where .* or /i), reading = seen('NEWA'); await slow.hit; const changed = await setCode('MIDA'); assert.equal(changed.body.items[0].code, 'MIDA', '回應是改完的'); slow.release(); await reading; assert.equal(await seen('MIDA'), 'First');
  // 改完還沒提交時別人也來讀：提交之後一定看到新的
  const writing = hold(/from project_descriptions/i), changing = setCode('MIDB'); await writing.hit; assert.equal(await seen('MIDA'), 'First'); writing.release(); assert.equal((await changing).status, 200); assert.equal(await seen('MIDB'), 'First');
  // 改完、自己也讀過新的，最後卻失敗：整個回復，別人不能看到沒存成的
  hook.after = text => { if (/from project_descriptions/i.test(text)) { hook.after = null; throw new Error('disk full'); } };
  assert.equal((await setCode('LOST')).status, 500); assert.equal(hook.after, null); assert.equal(await seen('LOST'), '-'); assert.equal(await seen('MIDB'), 'First'); assert.equal((await setCode('NEWA')).status, 200);
  later(61_000);
  await call(boss, `/api/cards?q=${first.cardId}`); await call(boss, '/api/cards?q=C-101'); await fails(404, 'NOT_FOUND', boss, '/api/cards/ZZZ-1/log');
  outcomes('ok×2 INTERNAL ok×10 NOT_FOUND×10 ok×11 NOT_FOUND ok×18 NOT_FOUND');
} finally { await kit.close(); }

// ---------- 新站 ----------
for (const [what, setup] of [['new site', async () => {}], ['while restoring a backup', db => db.run("INSERT INTO app_settings (key, value) VALUES ('restore_state', '{}')")]]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-new-site-')), db = await openTestDb(path.join(dir, 'switch.db'), { legacyProjects: false });
  try {
    await setup(db); const send = appCaller(createApp({ db, storage: dbStorage(db), docText: '', config })), again = appCaller(createApp({ db, storage: dbStorage(db), docText: '', config }));
    await send(null, '/api/health'); await send(null, '/api/health'); await again(null, '/api/health');
    const rows = await db.all('SELECT id, name, archived, created_by, visibility, workspace_id FROM projects'), id = rows[0]?.id ?? 'none', plain = value => JSON.parse(JSON.stringify(value).replaceAll(id, '<id>').replaceAll(id.toLowerCase(), '<lower id>'));
    const site = plain({ rows, events: await db.all('SELECT project_id, actor_id, text FROM project_events'), settings: await db.all("SELECT key, value FROM app_settings WHERE key ~ '^(slug|pcode):' ORDER BY key"), claims: await db.all('SELECT kind, value, project_id FROM project_identity_claims ORDER BY kind, value') });
    if (what === 'new site') assert.deepEqual(site, { rows: [{ id: '<id>', name: '預設專案', archived: 0, created_by: 'system', visibility: 'review', workspace_id: 'default' }], events: [{ project_id: '<id>', actor_id: 'system', text: '新站第一次啟動，系統自動建立' }], settings: [], claims: [] });
    else assert.deepEqual(site, { rows: [], events: [], settings: [], claims: [] }, what);
  } finally { const { name } = await db.get('SELECT quote_ident(current_schema()) AS name'); await db.run(`DROP SCHEMA ${name} CASCADE`); await db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
Date.now = now;
console.log('project-rows-contract-test：全部通過');
