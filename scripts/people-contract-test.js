// 成員的讀取與快取、在線狀態：什麼時候重讀、別台伺服器加人和有活動多久看得到、找不到的人、雲端 AI、多久寫一次在線時間、改到一半失敗。
// 用法：node scripts/people-contract-test.js
import assert from 'node:assert/strict';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';
import { appCaller } from './test-call.js';

const A = '預設專案', B = '第二專案', MINUTE = 60_000;
const { now } = Date; let ahead = 0; Date.now = () => now() + ahead; const later = ms => { ahead += ms; };
const kit = await contractKit('people'), { db, call, ok, person, ai, note, outcomes } = kit;
const textOf = sql => String(sql.text ?? sql).replaceAll('"', '');

/** 另一台伺服器。reads：這段期間整張重讀、讀版本記號、讀最近有活動的人各幾次 */
function server() {
  let seen;
  const hook = { after: null }, count = (text, args) => { if (!/^\s*select/i.test(text)) return; if (/from participants order by (participants\.)?rowid/i.test(text)) seen.all++; if (/'people_ver'/.test(text) || JSON.stringify(args).includes('"people_ver"')) seen.version++; if (/from participants where \(?(participants\.)?last_seen_at >/i.test(text)) seen.active++; };
  const reset = () => { seen = { all: 0, version: 0, active: 0 }; }; reset();
  const spied = method => async (sql, ...args) => { const text = textOf(sql); count(text, args); const result = await db[method](sql, ...args); await hook.after?.(text, args); return result; };
  const app = createApp({ db: { ...db, get: spied('get'), all: spied('all'), query: spied('query') }, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0' } });
  const send = (headers = {}) => appCaller((req, base) => { for (const [key, value] of Object.entries(headers)) req.headers.set(key, value); return app(req, base); });
  return { hook, call: (who, url, method, body, headers) => send(headers)(who?.token, encodeURI(url), method, body), async reads(work) { reset(); await work(); return [seen.all, seen.version, seen.active]; } };
}
const row = ({ id }) => db.get('SELECT * FROM participants WHERE id = ?', id);
const version = async () => (await db.get("SELECT value FROM app_settings WHERE key = 'people_ver'")).value;

try {
  const boss = await kit.signIn(await person('Boss', [A, B])), amy = await person('Amy', [A]), ben = await person('Ben', [A]), bot = await ai(amy, 'Bot', [A]);
  const one = server(), two = server(), list = async it => (await it.call(boss, '/api/participants')).body.items ?? (await it.call(boss, '/api/participants')).body, find = async (it, { id }) => (await list(it)).find(({ participantId }) => participantId === id), names = async it => (await list(it)).map(({ name }) => name);
  const page = it => it.call(boss, '/api/participants');

  // ---------- 什麼時候讀（整張、版本記號、最近有活動的人） ----------
  await page(one); later(31_000); assert.deepEqual(await one.reads(() => page(one)), [1, 2, 0], '第一次會建立專案角色，換了版本記號'); assert.deepEqual(await one.reads(() => page(one)), [0, 0, 0], '三十秒內不讀'); later(29_000); assert.deepEqual(await one.reads(() => page(one)), [0, 0, 0]);
  later(2_000); assert.deepEqual(await one.reads(() => page(one)), [0, 1, 1], '三十秒後比版本、補在線時間'); assert.deepEqual(await one.reads(() => page(one)), [0, 0, 0]);
  later(10 * MINUTE); assert.deepEqual(await one.reads(() => page(one)), [1, 1, 0], '最多十分鐘整張重讀');
  for (let i = 0; i < 21; i++) { later(31_000); await page(one); } later(1_000); // 一直有人用，也要整張重讀
  await db.run("UPDATE participants SET name = 'Quiet' WHERE id = ?", ben.id); let waited = 0; while (!(await names(one)).includes('Quiet')) { later(31_000); waited++; assert.ok(waited < 25); } note('quiet change seen after', waited); assert.ok(waited > 10, '沒換版本記號，十分鐘內不知道'); await db.run("UPDATE participants SET name = 'Ben' WHERE id = ?", ben.id);

  // ---------- 照加入順序；別台伺服器加的人 ----------
  await page(one); await page(two); const before = await version(); const joined = (await two.call(null, '/api/join', 'POST', { name: 'Cat' })).body, cat = { id: joined.participant.participantId, name: 'Cat', token: joined.token }; assert.notEqual(await version(), before, '加人換版本記號'); assert.deepEqual((await names(two)).at(-1), 'Cat', '自己加的馬上看得到'); assert.ok(!(await names(one)).includes('Cat'), '別台三十秒內不知道');
  assert.deepEqual(await one.reads(() => one.call(cat, '/api/me')), [1, 1, 0], '他本人來了就重讀'); assert.ok((await names(one)).includes('Cat'));
  await db.run("UPDATE participants SET created_at = '2001-01-01T00:00:00Z' WHERE id = ?", cat.id); await db.run("UPDATE app_settings SET value = 'order' WHERE key = 'people_ver'"); later(31_000); assert.deepEqual((await one.call(boss, '/api/roster')).body.members.map(({ name }) => name), ['Boss', 'Amy', 'Ben', 'Bot', 'Cat'], '照存進去的順序，不看時間');
  assert.equal((await two.call(boss, `/api/participants/${cat.id}/projects`, 'PUT', { projects: [A] })).status, 200); later(31_000); assert.deepEqual((await find(one, cat)).projects, [A], '三十秒後看到別台改的');
  const same = await version(); await page(one); await one.call(boss, '/api/cards', 'POST', { project: A, title: 'x', requestId: 'same' }); assert.equal(await version(), same, '沒改成員不換版本記號');

  // ---------- 找得到訊息但找不到人：重讀一次就好 ----------
  await page(one); const dan = (await two.call(null, '/api/join', 'POST', { name: 'Dan' })).body, danId = dan.participant.participantId; await two.call(boss, `/api/participants/${danId}/projects`, 'PUT', { projects: [A] }); assert.equal((await two.call({ token: dan.token }, '/api/messages', 'POST', { project: A, text: 'from Dan', requestId: 'dan' })).status, 201);
  const feed = it => it.call(boss, `/api/messages?project=${A}&limit=5`), senders = async it => (await feed(it)).body.items.map(({ author }) => author?.name ?? null); let got; assert.deepEqual(await one.reads(async () => { got = await senders(one); }), [1, 1, 0], '別台剛加的人，缺了就重讀'); assert.ok(got.includes('Dan')); assert.deepEqual(await one.reads(() => feed(one)), [0, 0, 0]);
  const ask = async it => note('nobody', (await it.call(boss, '/api/participants/p_nobody/state')).body.error?.code); assert.deepEqual(await one.reads(() => ask(one)), [1, 1, 0], '真的不在的人'); assert.deepEqual(await one.reads(() => ask(one)), [0, 0, 0], '十分鐘內不再為他重讀');
  later(31_000); assert.deepEqual(await one.reads(() => ask(one)), [0, 1, 1]); await one.call(null, '/api/join', 'POST', { name: 'Eve' }); await page(one); assert.deepEqual(await one.reads(() => ask(one)), [1, 1, 0], '成員有變動就再找一次'); later(9 * MINUTE); await page(one); assert.deepEqual(await one.reads(() => ask(one)), [0, 0, 0]); later(2 * MINUTE); await page(one); assert.deepEqual(await one.reads(() => ask(one)), [1, 1, 0], '十分鐘後再找一次');

  // ---------- 在線：人 90 秒、AI 20 分鐘 ----------
  const online = async (it, who) => (await find(it, who))?.isOnline, setSeen = (who, ago, more = {}) => { const set = { last_seen_at: Date.now() - ago, ...more }; return db.run(`UPDATE participants SET ${Object.keys(set).map(key => `${key} = ?`).join(', ')} WHERE id = ?`, ...Object.values(set), who.id); };
  later(11 * MINUTE); await setSeen(amy, 85_000); await setSeen(ben, 95_000); await setSeen(bot, 19 * MINUTE); await setSeen(cat, 21 * MINUTE); const fresh = server(); assert.deepEqual([await online(fresh, amy), await online(fresh, ben), await online(fresh, bot), await online(fresh, cat)], [true, false, true, false]);
  await setSeen(bot, 21 * MINUTE); assert.equal(await online(server(), bot), false); await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", ben.id); await setSeen(ben, 0); await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", bot.id); await setSeen(bot, 0); const own = async it => (await it.call(amy, '/api/my-ais')).body.items.find(({ participantId }) => participantId === bot.id); assert.equal((await own(server())).isOnline, false, '停用的不算在線'); await db.run("UPDATE participants SET status = 'active' WHERE id = ?", bot.id); assert.equal((await own(server())).isOnline, true); await db.run("UPDATE participants SET status = 'active' WHERE id = ?", ben.id);
  // 正在做的卡：AI 二十分鐘沒來就不算
  const doing = (await one.call(boss, '/api/cards', 'POST', { project: A, title: 'Doing', requestId: 'doing', ownerId: bot.id, status: '進行中' })).body; assert.ok(doing.cardId); await setSeen(bot, 19 * MINUTE); assert.ok((await own(server())).working); await setSeen(bot, 21 * MINUTE); assert.equal((await own(server())).working, null);
  // 雲端 AI 隨時在線，並標出模型在哪裡
  const cloud = async (kind, url, state = 'ready', noteText = '') => { await db.run('DELETE FROM cloud_agents'); await db.run('DELETE FROM model_connections'); if (kind) await db.run("INSERT INTO model_connections (id, name, kind, url, created_at, updated_at) VALUES ('mc_1', 'm', ?, ?, 'x', 'x')", kind, url); await db.run("INSERT INTO cloud_agents (ai_id, connection_id, model, state, state_note) VALUES (?, 'mc_1', 'm', ?, ?)", bot.id, state, noteText); const it = await find(server(), bot); return [it.isOnline, it.cloud]; };
  assert.deepEqual([await cloud('gemini', 'https://generativelanguage.googleapis.com/v1beta/openai/'), await cloud('ollama', 'http://192.168.0.2'), await cloud(null), await cloud('gemini', 'https://generativelanguage.googleapis.com/v1beta/openai/', 'error', 'bad key')].map(([isOn, it]) => [isOn, it?.private]), [[true, false], [true, true], [true, true], [true, false]]); await db.run('DELETE FROM cloud_agents');

  // ---------- 別台伺服器上的活動：三十秒後補上，只往前不往後 ----------
  const mates = async it => (await it.call(boss, '/api/team-status')).body.members.find(({ participantId }) => participantId === bot.id), today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  await setSeen(amy, 5 * MINUTE); await setSeen(bot, 30 * MINUTE, { wake_day: today, wake_count: 3, wake_at: Date.now() - 9_000 }); const mine = server(); assert.deepEqual([await online(mine, amy), await online(mine, bot), (await mates(mine)).wakesToday], [false, false, 3]);
  await setSeen(amy, 0); await setSeen(bot, 0, { wake_count: 4, wake_at: Date.now(), standby_at: Date.now() }); assert.deepEqual([await online(mine, amy), await online(mine, bot)], [false, false], '三十秒內不知道'); later(31_000); assert.deepEqual(await mine.reads(() => page(mine)), [0, 1, 1]); assert.deepEqual([await online(mine, amy), await online(mine, bot), (await mates(mine)).wakesToday], [true, true, 4]); assert.deepEqual([(await mates(mine)).isOnline, (await mates(mine)).standby], [true, true]);
  later(20_000); await setSeen(bot, 0, { wake_count: 1, wake_at: Date.now() - 50 * MINUTE }); later(11_000); await page(mine); assert.equal((await mates(mine)).wakesToday, 4, '比較舊的叫醒次數不蓋掉新的');
  // 自己這台叫醒的，馬上看得到
  await mine.call(bot, '/api/me/wake', 'POST', {}); assert.equal((await mates(mine)).wakesToday, 2, '資料庫裡是 1，加 1'); assert.ok(Date.now() - Date.parse((await own(mine)).lastSeenAt) < 5_000);
  // 漏看的：活動時間在上次補之前五秒以內還補得到，更早的要等整張重讀
  later(31_000); await page(mine); await setSeen(cat, 4_000); await setSeen(ben, 8_000); later(31_000); await page(mine); assert.deepEqual([await online(mine, cat), await online(mine, ben)], [true, false]);

  // ---------- 多久寫一次在線時間 ----------
  const writes = async (who, headers) => { const { last_seen_at: old } = await row(who); assert.equal((await mine.call(who, '/api/me', 'GET', undefined, headers)).status, 200); return (await row(who)).last_seen_at !== old; }, background = { 'x-aigile-bg': '1' }, watcher = { 'x-aigile-source': 'watcher' };
  await setSeen(amy, 61_000); assert.equal(await writes(amy), true); later(58_000); assert.equal(await writes(amy), false); later(3_000); assert.equal(await writes(amy), true); later(4 * MINUTE); assert.equal(await writes(amy, background), false, '背景分頁五分鐘一次'); later(62_000); assert.equal(await writes(amy, background), true);
  await setSeen(bot, 0); later(19_000); assert.equal(await writes(bot), false); later(2_000); assert.equal(await writes(bot), true, 'AI 二十秒一次');
  // 他一來，這台馬上顯示在線，不用等
  await setSeen(amy, 3 * MINUTE); await setSeen(bot, 40 * MINUTE); await db.run("UPDATE app_settings SET value = 'seen' WHERE key = 'people_ver'"); later(31_000); assert.deepEqual([await online(mine, amy), await online(mine, bot)], [false, false]); await mine.call(amy, '/api/me'); await mine.call(bot, '/api/me'); assert.deepEqual([await online(mine, amy), await online(mine, bot)], [true, true]); const expiry = ({ expiresAt }) => Date.parse(expiresAt) - Date.now(); note('human code extended', Math.round(expiry(await find(mine, amy)) / 86_400_000)); assert.ok(expiry(await find(mine, amy)) > 86_400_000);
  // 待命的 AI：一分鐘寫一次
  await setSeen(bot, 0, { standby_at: 0 }); await db.run("UPDATE app_settings SET value = 'standby' WHERE key = 'people_ver'"); later(31_000); assert.equal((await own(mine)).standby, false); const standby = async (who, headers) => { const { standby_at: old } = await row(who); await mine.call(who, '/api/me', 'GET', undefined, headers); return (await row(who)).standby_at !== old; }; assert.equal(await standby(bot), false); assert.equal(await standby(bot, watcher), true); assert.equal((await own(mine)).standby, true, '這台馬上知道'); later(58_000); assert.equal(await standby(bot, watcher), false); later(3_000); assert.equal(await standby(bot, watcher), true); assert.equal(await standby(amy, watcher), false, '人沒有待命');

  // ---------- 改到一半失敗：整個回復，快取不能留下沒存成的 ----------
  later(31_000); await page(mine); let failed = 0; mine.hook.after = async text => { if (/from project_descriptions/i.test(text)) { failed++; mine.hook.after = null; throw new Error('disk full'); } }; const kept = await version(); assert.equal((await mine.call(boss, '/api/members/matrix', 'PUT', { changes: [{ id: cat.id, projects: [A, B] }] })).status, 500); assert.equal(failed, 1); assert.deepEqual((await find(mine, cat)).projects, [A]); assert.equal(await version(), kept, '沒存成，不用換版本記號');
  assert.equal((await mine.call(boss, '/api/members/matrix', 'PUT', { changes: [{ id: cat.id, projects: [A, B] }] })).status, 200); assert.deepEqual((await find(mine, cat)).projects.toSorted(), [A, B].toSorted());

  // 同一個請求裡，改完再讀要是新的
  const matrix = await mine.call(boss, '/api/my-ais', 'POST', { projects: [A], roleKey: 'PG', role: 'PG', name: 'Bot2', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' }); assert.equal(matrix.status, 201); assert.equal(matrix.body.name, 'Bot2'); assert.ok((await names(mine)).includes('Bot2'));
  // ---------- 內容 ----------
  await call(boss, '/api/participants'); await call(amy, '/api/participants'); await call(bot, '/api/participants'); await call(boss, `/api/participants?project=${A}`); await call(boss, '/api/roster'); await call(boss, '/api/team-status'); outcomes('ok×10');
  console.log('people-contract-test：全部通過');
} finally { await kit.close(); }
