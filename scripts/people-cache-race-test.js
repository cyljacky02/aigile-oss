// 成員快取與團隊狀態快取：讀資料的期間有寫入清了快取，讀到的舊資料只回給那個請求，不存回快取
// 1. 團隊狀態算到一半，有人寫入成員（清快取）：算完的舊結果不留在 3 分鐘的團隊快取裡，下一次讀到新資料
// 2. 成員表讀到一半被清快取：這份不存回成員快取，下一個請求重讀
// 3. 在線狀態（只讀最近有活動的人）查到一半被清快取：不寫進已清掉的快取、不出錯，改整張重讀
// 4. 新增 AI 清快取到寫進資料庫之間有別的讀取：舊成員表不能留在快取裡
// 5. 專案清單讀到一半專案被封存：舊清單不能當成最新的留著
// 用卡住查詢的方式固定先後順序，不靠時間。本機暫存資料庫，不連正式站。
// 用法：node scripts/people-cache-race-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.ts';
import { openTestDb } from './test-db.js';
import { openOrm } from '../src/db/client.ts';
import { peopleCache } from '../src/people/people.ts';
import { dbStorage } from '../src/storage-db.ts';
import { adminSession } from './test-admin.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-people-cache-'));
const raw = await openTestDb(path.join(dataDir, 'switch.db'));
// 卡住指定的查詢：hold(比對字串) 回傳 { hit, release }；查到結果後 hit 完成，release 之後才把結果交回去（模擬讀完還在算的那段時間）
let gate = null;
const hold = match => {
  let hit, release;
  const hitP = new Promise(r => { hit = r; }), relP = new Promise(r => { release = r; });
  gate = { match, hit, relP };
  return { hit: hitP, release };
};
const wrap = fn => async (sql, ...args) => {
  const out = await fn(sql, ...args);
  if (gate && (sql.text ?? sql).includes(gate.match)) { const g = gate; gate = null; g.hit(); await g.relP; }
  return out;
};
// 寫入則是執行前卡住（模擬寫入還沒進資料庫）；網頁請求的寫入走 batch
const wrapBatch = fn => async (statements, ...args) => {
  if (gate && statements.some(([sql]) => (sql.text ?? sql).includes(gate.match))) { const g = gate; gate = null; g.hit(); await g.relP; }
  return fn(statements, ...args);
};
const db = new Proxy(raw, { get: (t, k) => ['all', 'get', 'query'].includes(k) ? wrap(t[k].bind(t)) : k === 'batch' ? wrapBatch(t[k].bind(t)) : typeof t[k] === 'function' ? t[k].bind(t) : t[k] });
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', peopleCheckMs: '1' } }); // 成員快取每次都檢查版本、補在線狀態（正式是 30 秒）
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }));
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

try {
  const boss = (await call(null, '/api/join', 'POST', { name: '王大明', role: 'PO' })).body;
  const ai = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: '程式開發', name: '測試助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const wakes = async () => (await call(boss.token, '/api/team-status')).body.members.find(m => m.participantId === ai.participantId)?.wakesToday ?? null;
  const setWakes = n => raw.run('UPDATE participants SET wake_day = ?, wake_count = ?, wake_at = ?, last_seen_at = ? WHERE id = ?', today, n, Date.now() - 60_000, Date.now(), ai.participantId);
  const touchPeople = async name => { const r = await call(null, '/api/join', 'POST', { name, role: 'QA' }); assert.ok(r.body.token, '加人＝寫入成員、清快取：' + JSON.stringify(r.body)); };
  const spare = (await call(null, '/api/join', 'POST', { name: '備用', role: 'QA' })).body;
  assert.equal(await wakes(), null, '還沒醒來過');

  // 1. 團隊狀態算到一半（卡在讀 AI 狀態），別的請求寫入成員並清快取
  await touchPeople('清快取一');
  const h1 = hold('from "ai_state"');
  const slow = call(boss.token, '/api/team-status');
  await h1.hit;
  await setWakes(6); // 別份程式記的叫醒次數（直接寫資料庫）
  await touchPeople('清快取二');
  h1.release();
  await slow; // 這一份是寫入前讀的，回給它自己沒關係
  assert.equal(await wakes(), 6, '算到一半被清快取：舊結果不留在團隊快取，下一次讀到新的');

  // 2. 成員表讀到一半被清快取
  const h2 = hold('from "participants" order by "participants".rowid');
  await raw.run("UPDATE app_settings SET value = 'changed' WHERE key = 'people_ver'"); // 讓下一個請求整張重讀成員表
  const pending = call(boss.token, '/api/team-status'); // 卡在讀成員表。會寫入的請求一次只跑一個，所以卡住的是讀取
  await h2.hit;
  await setWakes(9);
  await touchPeople('清快取四'); // 這個請求重讀到新的成員表並存進快取
  h2.release();
  await pending;
  assert.equal(await wakes(), 9, '成員表讀到一半被清快取：舊的這份不存回成員快取');

  // 沒有寫入時照舊用快取（不會每次都重算）
  await setWakes(11);
  assert.equal(await wakes(), 9, '沒有寫入：團隊狀態照舊用快取');

  // 3. 在線狀態（只讀最近有活動的人）查到一半被清快取：不寫進已清掉或換代的快取、不出錯，改整張重讀
  await setWakes(12); // 剛有活動：在線狀態查詢會讀到這隻 AI
  for (const t = Date.now(); Date.now() - t < 3;) await new Promise(r => setImmediate(r)); // 跨過上面設的 1 ms 檢查間隔，下一個請求才會去補在線狀態
  const admin = await adminSession(call, boss.token);
  const h3 = hold('from "participants" where "participants"."last_seen_at" >');
  const presence = call(boss.token, '/api/team-status');
  await h3.hit;
  await setWakes(13);
  // 停用一位成員：清成員快取，這個請求用自己手上的成員資料回應、不重讀，快取留在清空的狀態
  try {
    assert.equal((await call(admin.token, '/api/participants/' + spare.participant.participantId + '/disable', 'POST', {})).status, 200);
  } finally {
    h3.release();
  }
  const res = await presence;
  assert.equal(res.status, 200, '在線狀態查到一半被清快取：不出錯 ' + JSON.stringify(res.body).slice(0, 200));
  assert.equal(await wakes(), 13, '快取被清過：下一次整張重讀，拿到最新的');

  // 4. 新增 AI：寫入還沒進資料庫時，別的請求讀了成員表。用正式的 30 秒檢查間隔，只靠清快取讓下一次讀到新的
  const slowCheck = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000' } });
  const call2 = async (token, p, method = 'GET', body) => {
    const r = await slowCheck(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined }));
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const members = async () => (await call2(boss.token, '/api/participants')).body;
  await members();
  const h4 = hold('insert into "participants"');
  const creating = call2(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: '程式開發', name: '第二位助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' });
  await Promise.race([h4.hit, creating.then(r => { throw new Error('沒卡到：' + r.status + JSON.stringify(r.body).slice(0, 300)); })]);
  await members(); // 這時資料庫還沒有第二位助手
  h4.release();
  assert.equal((await creating).status, 201, '新增 AI 成功');
  assert.ok(JSON.stringify(await members()).includes('第二位助手'), '寫入後清快取：新的 AI 馬上看得到');

  // 5. 專案清單讀到一半專案被封存
  const made = await call(admin.token, '/api/projects', 'POST', { name: '要封存的' });
  assert.equal(made.status, 201, '建專案：' + JSON.stringify(made.body).slice(0, 200));
  const archived = async () => !!(await call(boss.token, '/api/projects')).body.items.find(p => p.id === made.body.id).archived;
  assert.equal(await archived(), false);
  await raw.run("UPDATE app_settings SET value = 'changed' WHERE key = 'projects_ver'"); // 讓下一個請求整張重讀專案
  const h5 = hold('from "projects" where ("projects"."deleted_at" is null)');
  const reading = call(boss.token, '/api/projects');
  await h5.hit;
  // 封存寫完、清了快取、還沒回應時，讓舊的那次讀取先做完（它結束時會順手把版本記號換新，舊清單看起來像最新的）
  const h6 = hold('from "join_requests" where');
  const archiving = call(admin.token, `/api/projects/${encodeURIComponent(made.body.id)}/archive`, 'POST', {});
  await h6.hit;
  h5.release();
  await reading;
  h6.release();
  const done = await archiving;
  assert.equal(done.status, 200, '封存：' + JSON.stringify(done.body).slice(0, 200));
  assert.equal(await archived(), true, '讀到一半被封存：舊清單不當成最新的，下一次讀到已封存');

  // 6. 雲端 AI 的模型設定壞了：成員表要帶原因，流程才不會派給它
  const members6 = peopleCache({ orm: openOrm(raw), checkEveryMs: 30_000, onForget() {} });
  await raw.run("INSERT INTO cloud_agents (ai_id, connection_id, model, state, state_note) VALUES (?, 'none', 'm', 'error', 'bad key')", ai.participantId);
  const errorOf = async () => { members6.invalidate(); return (await members6.read({})).get(ai.participantId).cloud_err; };
  assert.equal(await errorOf(), 'bad key');
  await raw.run("UPDATE cloud_agents SET state_note = ''"); assert.equal(await errorOf(), '模型設定有問題');
  await raw.run("UPDATE cloud_agents SET state = 'ready'"); assert.equal(await errorOf(), undefined);

  // 7. 補在線時間補到一半，成員被改了：這個請求也要拿到新的，不能用手上那份舊的
  const members7 = peopleCache({ orm: openOrm(db), checkEveryMs: 1, onForget() {} });
  await members7.read({});
  for (const t = Date.now(); Date.now() - t < 3;) await new Promise(r => setImmediate(r));
  const h7 = hold('from "participants" where "participants"."last_seen_at" >');
  const refreshing = members7.read({});
  await h7.hit;
  await raw.run("UPDATE participants SET name = '改名了' WHERE id = ?", ai.participantId);
  members7.invalidate();
  h7.release();
  assert.equal((await refreshing).get(ai.participantId).name, '改名了');

  // 8. 用正式的三十秒：整張讀到一半，成員被改了，或這台發現缺了剛登入的人，讀到的都不能留給下一個請求
  const members8 = peopleCache({ orm: openOrm(db), checkEveryMs: 30_000, onForget() {} });
  const nameNow = async () => (await members8.read({})).get(ai.participantId).name;
  const midway = async (name, change) => {
    const held = hold('from "participants" order by');
    const old = members8.read({}, ['p_missing' + name]); // 缺人，所以整張重讀
    await held.hit;
    await raw.run('UPDATE participants SET name = ? WHERE id = ?', name, ai.participantId);
    change();
    held.release();
    assert.notEqual((await old).get(ai.participantId).name, name, '他自己拿到的是改之前讀的');
    assert.equal(await nameNow(), name);
  };
  await nameNow();
  await midway('改第一次', () => members8.invalidate());
  await midway('改第二次', () => members8.expect('p_just_joined'));
  console.log('people-cache-race-test：全部通過');
} catch (e) {
  console.error('people-cache-race-test 失敗：', e.message);
  process.exitCode = 1;
} finally {
  await raw.close?.();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
