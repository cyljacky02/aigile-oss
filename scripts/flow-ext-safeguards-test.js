// 流程對外的保護，flow-ext-contract-test 沒有直接驗到的：送之前再看一次網址、遮住對方寫回來的秘密、換主機要重填、
// 晚到的結果不蓋掉新的、舊的工作領不走、離開專案的人的腳本不能用、失敗通知不繞圈、等對方時不佔著交易。
// 對方是假的（config.flowFetch），時鐘停住。用法：node scripts/flow-ext-safeguards-test.js
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createApp } from '../src/core.ts';
import { ModelError } from '../src/cloud/model-client.ts';
import { currentTransaction } from '../src/request-transaction.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';
import { appCaller } from './test-call.js';

const A = '預設專案', B = '第二專案', MINUTE = 60_000, RETRY = 10 * MINUTE, DAY = 86_400_000, MASK = '••••';
let clock = Date.now(); Date.now = () => clock; const later = ms => { clock += ms; };
const replies = [], sent = [], waiting = [];
/** replies 排好每一次怎麼回，可以是函式：送到一半發生的事寫在裡面 */
const flowFetch = async (url, init) => {
  waiting.push(currentTransaction());
  sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
  const next = replies.shift() ?? {}, { status = 200, body = '{}' } = typeof next === 'function' ? await next(sent.at(-1)) : next;
  return new Response(body, { status });
};
const config = { peopleCheckMs: '1', masterKey: 'safeguard-master', flowFetch };
const kit = await contractKit('flow-ext-safeguards', config), { app, db, call, ok, person, ai } = kit;
const serverWith = more => createApp({ db, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', ...config, ...more } });
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`), why = ({ status, body }) => (status < 300 ? 'ok' : body.error.message);
const sha = text => createHash('sha256').update(text).digest('hex');
const refresh = async () => { later(11_000); await db.run("UPDATE app_settings SET value = value || 'x' WHERE key IN ('people_ver', 'projects_ver')"); };
const settle = () => app.flushBackground(), tick = async () => { const count = await app.flowTick(); await settle(); return count; };
const EXT = `/api/projects/${A}/flow-ext`, CONNS = `${EXT}/connections`, LOG = `${EXT}/deliveries`;

try {
  const boss = await kit.signIn(await person('Boss', [A, B])), lead = await person('Lead', [A]), amy = await person('Amy', [A]);
  const bot = await ai(lead, 'Bot', [A]);
  await ok(boss, `/api/projects/${A}/members/${lead.id}`, 'PUT', { role: 'admin' });
  await refresh();
  const SECRET = 'bearer-secret-0001', URL1 = 'https://hook.example.com/api/path-secret-0001?sig=query-secret-1';
  const add = async body => (await ok(lead, CONNS, 'POST', { url: URL1, turnOn: true, ...body })).created, change = (id, body) => call(lead, `${CONNS}/${id}`, 'PUT', body);
  const connOf = async (id, who = lead) => (await ok(who, EXT)).connections.find(each => each.id === id), trial = body => call(lead, `${EXT}/test`, 'POST', { url: URL1, ...body });
  const delivery = id => db.get('SELECT * FROM flow_deliveries WHERE id = ?', id);

  // ---------- 網址 ----------
  const lan = appCaller(serverWith({ flowNet: 'lan' })), onLan = (path, method, body) => lan(lead.token, encodeURI(path), method, body);
  assert.equal(said(await onLan(`${EXT}/test`, 'POST', { url: 'http://localhost/x', allowHttp: true })), '400 SELF_URL', '不能連回平台自己');
  const inside = (await onLan(CONNS, 'POST', { name: 'Inside', url: 'https://10.0.0.5/x' })).body.created;
  assert.equal((await onLan(`${CONNS}/${inside}/test`, 'POST', {})).body.ok, true);
  let count = sent.length; const refused = await call(lead, `${CONNS}/${inside}/test`, 'POST');
  assert.deepEqual([refused.body.ok, refused.body.stop, sent.length], [false, true, count], '存好之後規則變嚴，送之前也擋');
  await ok(lead, `${CONNS}/${inside}`, 'DELETE');
  replies.push(() => { throw new ModelError('blocked', 0, `no ${SECRET}`); });
  const blocked = (await trial({ auth: { type: 'bearer', secret: SECRET } })).body;
  assert.deepEqual([blocked.ok, blocked.stop, blocked.error], [false, true, `no ${MASK}`], '連線時才擋下來的不再試，原因也遮金鑰');

  // ---------- 遮住秘密 ----------
  replies.push({ body: `got ${SECRET} and header-secret-1 at ${URL1} path-secret-0001 query-secret-1` });
  const echoed = (await trial({ auth: { type: 'bearer', secret: SECRET }, headers: [{ name: 'X-Team', value: 'header-secret-1' }] })).body.response;
  assert.equal(echoed, `got ${MASK} and ${MASK} at ${MASK} ${MASK} ${MASK}`);

  // ---------- 換到別的地方要重填 ----------
  const plain = await add({ name: 'Plain', auth: { type: 'bearer', secret: SECRET } }), MOVED = '換了主機或改成 http 要重填金鑰（不會把舊金鑰送到新的地方）', NEW = 'https://new.example.com/x';
  assert.deepEqual([why(await change(plain, { url: NEW })), why(await change(plain, { url: NEW, auth: { type: 'bearer' } }))], [MOVED, MOVED]);
  await change(plain, { headers: [{ name: 'X-Team', value: 'header-secret-1' }] });
  assert.equal(why(await change(plain, { url: NEW, auth: { type: 'bearer', secret: 'new-secret-0002' }, headers: [{ name: 'X-Team' }] })), '換了主機，標頭「X-Team」的值要重填');
  await ok(lead, `${CONNS}/${plain}`, 'DELETE');

  // ---------- 唯讀名單裡的負責人不能改 ----------
  const list = await db.get("SELECT value FROM app_settings WHERE key = 'read_only'"), setReadOnly = async value => { await db.run("INSERT INTO app_settings (key, value) VALUES ('read_only', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify(value)); await refresh(); await call(lead, '/api/projects'); };
  const readOnly = JSON.parse(list?.value ?? '{}'); await setReadOnly({ ...readOnly, [A]: [...(readOnly[A] ?? []), lead.id] });
  assert.deepEqual([(await ok(lead, EXT)).canManage, (await call(lead, `${LOG}/x`)).status], [false, 403]); await setReadOnly(readOnly);
  assert.equal((await ok(lead, EXT)).canManage, true);

  // ---------- 排隊中的事件 ----------
  const asks = await add({ name: 'Asks', kind: 'notify', subscriptions: ['message.ask'], retry: 1, body: { mode: 'json', text: '{"m":{{message}}}' } });
  let messageNo = 0; const post = async text => { later(1); await ok(amy, '/api/messages', 'POST', { project: A, text, requestId: `safe-${++messageNo}`, replyFrom: [] }); return (await db.get('SELECT id FROM flow_deliveries ORDER BY created_at DESC LIMIT 1')).id; };
  // 送到一半被別人接手，或已經有結果：晚到的不算
  let id = await post('[需確認] taken'); replies.push(async () => { await db.run('UPDATE flow_deliveries SET tries = 2 WHERE id = ?', id); return {}; }); await tick();
  assert.deepEqual([(await delivery(id)).state, (await delivery(id)).tries], ['sending', 2], '別人已經重送，這次的結果不寫'); await db.run('DELETE FROM flow_deliveries');
  id = await post('[需確認] closed'); replies.push(async () => { await db.run("UPDATE flow_deliveries SET state = 'failed', next_at = NULL WHERE id = ?", id); return {}; }); await tick(); assert.equal((await delivery(id)).state, 'failed', '已經結束的不改');
  await db.run('UPDATE flow_deliveries SET next_at = 1 WHERE id = ?', id); count = sent.length; await tick(); assert.equal(sent.length, count, '結束的不再送'); await db.run('DELETE FROM flow_deliveries');
  // 訊息不是這個專案的，內容不送出去
  await ok(boss, '/api/messages', 'POST', { project: B, text: 'other project', requestId: 'safe-b', replyFrom: [] }); const { id: elsewhere } = await db.get("SELECT id FROM messages WHERE text = 'other project'");
  id = await post('[需確認] swapped'); const input = JSON.parse((await delivery(id)).input); await db.run('UPDATE flow_deliveries SET input = ? WHERE id = ?', JSON.stringify({ ...input, messageId: elsewhere }), id); await tick(); assert.deepEqual(sent.at(-1).body, { m: '' });
  // 只列自己專案的；過了三十天，排程還沒刪也不列
  id = await post('[需確認] listed'); await tick(); const listed = async project => (await ok(boss, `/api/projects/${project}/flow-ext/deliveries`)).items.map(each => each.id);
  assert.deepEqual([(await listed(A)).includes(id), await listed(B)], [true, []]); await db.run('UPDATE flow_deliveries SET created_at = ? WHERE id = ?', clock - 30 * DAY - 1, id); assert.ok(!(await listed(A)).includes(id));
  // 再送一次：排好之後網址、方法換了也不送；暫停、改成請它做事的不能按
  id = await post('[需確認] again'); await tick(); const replay = () => call(lead, `${LOG}/${id}/replay`, 'POST', {});
  await change(asks, { enabled: false }); assert.equal(said(await replay()), '409 CANNOT_REPLAY'); await change(asks, { enabled: true });
  await change(asks, { kind: 'act' }); assert.equal(said(await replay()), '409 CANNOT_REPLAY'); await change(asks, { kind: 'notify', subscriptions: ['message.ask'] });
  const queueReplay = async more => { const key = `dlv_replay${++messageNo}`; await db.run("INSERT INTO flow_deliveries (id, project, conn_id, kind, event, state, max_tries, next_at, created_at, updated_at, input) VALUES (?, ?, ?, 'replay', 'message.ask', 'queued', 1, ?, ?, ?, ?)", key, A, asks, clock, clock, clock, JSON.stringify({ payload: { x: 1 }, targetHash: sha(URL1), method: 'POST', ...more })); count = sent.length; await tick(); return [(await delivery(key)).state, (await delivery(key)).error, sent.length - count]; };
  assert.deepEqual([await queueReplay({}), await queueReplay({ targetHash: sha(NEW) }), await queueReplay({ method: 'PUT' })], [['ok', null, 1], ['failed', '連線網址已變更，原紀錄不能重送', 0], ['failed', '連線方法已變更，原紀錄不能重送', 0]]);
  // 送不出去的原因只給負責人
  replies.push({ status: 404 }); await post('[需確認] fails'); await tick(); assert.deepEqual([(await connOf(asks)).status.error, (await connOf(asks, amy)).status.state, 'error' in (await connOf(asks, amy)).status], ['網址找不到（404）', 'fail', false]);

  // ---------- 自動步驟 ----------
  await ok(lead, `/api/projects/${A}/flow-v2`, 'PUT', { on: true }); const approval = { required: false, count: 1, allowAuthor: false, eligibleIds: [] }, step = (stepId, deps, more = {}) => ({ id: stepId, name: stepId, action: 'custom', assignee: { kind: 'role', id: 'PG' }, dependsOn: deps, version: 2, skipWhen: 'never', approval, ...more });
  let flowNo = 0, cardNo = 0; const setFlow = async (...steps) => { const { revision } = await ok(lead, `/api/projects/${A}/workflow`); return ok(lead, `/api/projects/${A}/workflow`, 'PUT', { mode: 'configured', baseRevision: revision, repositories: [], flows: [{ id: `f${++flowNo}`, name: 'Flow', cardTypes: [], isDefault: true, emergency: false, steps }] }); };
  const start = async (ownerId = bot.id) => { later(1); const { cardId } = await ok(lead, '/api/cards', 'POST', { project: A, title: `card ${++cardNo}`, requestId: `safe-card-${cardNo}`, ownerId, status: '進行中' }); await ok(lead, `/api/cards/${cardId}/steps`, 'POST', { stepId: 'a', status: 'done' }); await settle(); return cardId; };
  const runs = () => db.all('SELECT r.* FROM flow_runs r JOIN cards c ON c.seq = r.card_seq WHERE c.title = ? ORDER BY r.created_at, r.rowid', `card ${cardNo}`), newest = async () => (await runs()).at(-1), runOf = runId => db.get('SELECT * FROM flow_runs WHERE id = ?', runId);
  const back = card => ok(lead, `/api/cards/${card}/flow-jump`, 'POST', { stepId: 'a', reason: 'again' }), report = (url, body) => call(null, new URL(url).pathname, 'POST', body);
  const act = await add({ name: 'Act', kind: 'act' }), auto = (more = {}) => step('auto', ['a'], { auto: { type: 'api', conn: act, reply: 'callback', retry: 1, timeoutMin: 30, fail: { kind: 'lead' }, ...more } });
  await setFlow(step('a', []), auto(), step('z', ['auto']));
  // 回報比回應先到：之後不管回什麼都不改
  for (const status of [200, 404]) { replies.push(async ({ body }) => { await report(body.callback, { ok: true, note: 'early' }); return { status }; }); await start(); const { state, result, next_at } = await newest(); assert.deepEqual([state, result, next_at], ['ok', 'early', null], String(status)); }
  // 對方把簽章單獨寫回來也要遮
  replies.push(({ body }) => ({ body: `sig ${body.callback.split('/').at(-1)}` })); await start(); let run = await newest(); assert.equal((await delivery(run.id)).response, `sig ${MASK}`);
  // 送到一半被別人接手：這次的失敗不算
  replies.push(async ({ body }) => { await db.run('UPDATE flow_runs SET tries = 2, max_tries = 3 WHERE id = ?', body.id); return { status: 503 }; }); await start(); run = await newest(); assert.deepEqual([run.state, run.tries, run.result], ['sending', 2, null]);
  // 同一筆的紀錄，舊的一次不蓋掉新的
  replies.push(async ({ body }) => { await db.run("INSERT INTO flow_deliveries (id, project, kind, event, state, tries, created_at, updated_at) VALUES (?, ?, 'api', 'run', 'failed', 9, ?, 1)", body.id, A, clock); return {}; }); await start(); run = await newest(); assert.deepEqual([(await delivery(run.id)).state, (await delivery(run.id)).tries], ['failed', 9]);
  // 簽章對，但不是等回報的那一種
  const sign = text => createHmac('sha256', 'aigile-sign|safeguard-master').update(text).digest('hex'), urlOf = runId => `http://x/api/flow-callback/${runId}/${sign(`flow-callback|${runId}`)}`;
  await start(); run = await newest(); assert.equal(new URL(urlOf(run.id)).pathname, new URL(sent.at(-1).body.callback).pathname); await db.run("UPDATE flow_runs SET kind = 'script' WHERE id = ?", run.id); assert.equal(said(await report(urlOf(run.id), { ok: true })), '404 NOT_FOUND');
  // 幾個人同時打開卡片：只有一筆，事件也都指向它
  const card = await start(); run = await newest(); await db.run('DELETE FROM flow_runs WHERE id = ?', run.id); await db.run("DELETE FROM card_step_events WHERE card_seq = ? AND ev LIKE 'auto%'", run.card_seq);
  const twin = appCaller(serverWith({})); await Promise.all([1, 2, 3].flatMap(() => [ok(lead, `/api/cards/${card}`), twin(lead.token, `/api/cards/${card}`)])); await settle();
  const started = await db.all("SELECT value FROM card_step_events WHERE card_seq = ? AND ev = 'autoRun'", run.card_seq), left = await runs(); assert.equal(left.length, 1); assert.deepEqual([...new Set(started.map(row => JSON.parse(row.value).run))], [left[0].id]);

  // ---------- 找人 ----------
  const messagesOf = async (key, text) => (await db.all('SELECT m.author_id, r.participant_id FROM messages m JOIN message_recipients r ON r.message_id = m.id WHERE strpos(m.text, ?) > 0 AND strpos(m.text, ?) > 0', key, text)).map(row => [row.author_id, row.participant_id]);
  /** 自動步驟失敗的時候，卡片負責人是 owner：是誰發給誰 */
  const failingFor = async owner => { replies.push(async () => { await db.run('UPDATE cards SET owner_id = ? WHERE title = ?', owner.id, `card ${cardNo}`); return { status: 404 }; }); const rows = await messagesOf(await start(), '自動步驟失敗'); assert.equal(rows.length, 1); return rows[0]; };
  await setFlow(step('a', []), auto({ reply: 'status', fail: { kind: 'person', id: lead.id } }));
  const [byAmy, byLead] = [await failingFor(amy), await failingFor(lead)]; assert.deepEqual(byAmy, [amy.id, lead.id], '借卡片負責人的名義'); assert.equal(byLead[1], lead.id); assert.notEqual(byLead[0], lead.id, '不用他自己的名義問他');
  await setReadOnly({ ...readOnly, [A]: [...(readOnly[A] ?? []), amy.id] }); assert.notEqual((await failingFor(amy))[0], amy.id, '唯讀的人不能代發'); await setReadOnly(readOnly);
  // 失敗通知自己也失敗、或對象就是送不到的那個：不再通知
  const other = await add({ name: 'Other', kind: 'notify' }), third = await add({ name: 'Third', kind: 'notify', retry: 0 }), failTo = to => ok(lead, EXT, 'PUT', { failTo: { kind: 'conn', id: to } }); await change(other, { retry: 0 });
  await setFlow(step('a', [], { hooks: [{ id: 'h1', ev: 'done', to: { kind: 'conn', id: other } }] })); const notices = async () => (await runs()).map(({ ev, state, ref }) => [ev, state, JSON.parse(ref).id]);
  await failTo(third); replies.push({ status: 404 }, { status: 404 }); await start(); assert.deepEqual(await notices(), [['done', 'failed', other], ['notifyFail', 'failed', third]]);
  await failTo(other); replies.push({ status: 404 }); await start(); assert.deepEqual(await notices(), [['done', 'failed', other]]);
  // 失敗通知送失敗，設定的對象之後換人了，也不再往下通知
  await failTo(third); replies.push({ status: 404 }, async () => { await failTo(act); return { status: 404 }; }); await start(); assert.deepEqual(await notices(), [['done', 'failed', other], ['notifyFail', 'failed', third]]); await ok(lead, EXT, 'PUT', { failTo: null });

  // ---------- 電腦上的腳本 ----------
  const SCR = `scr_${'a'.repeat(16)}`; const pair = async who => { const { otp } = await ok(who, '/api/launcher/otp', 'POST'), { body } = await call({ name: 'pc', headers: { 'cf-connecting-ip': '10.9.1.1' } }, '/api/launcher/pair', 'POST', { otp, name: `${who.name} PC`, platform: 'win32', workspace: 'D:/w' }); return { name: 'PC', id: body.launcherId, token: body.token, headers: { 'x-aigile-launcher-caps': 'script' } }; };
  const sync = (from, more = {}) => call(from, '/api/launcher/scripts', 'POST', { scripts: [{ id: SCR, name: 'Tests', projects: [A], timeoutSec: 60, ...more }] }), scripts = async () => (await ok(lead, EXT)).scripts.map(each => each.id), claim = (runId, from) => call(from, `/api/launcher/runs/${runId}/claim`, 'POST', {});
  const pc = await pair(amy); await setReadOnly({ ...readOnly, [A]: [...(readOnly[A] ?? []), amy.id] }); assert.deepEqual((await sync(pc)).body, { accepted: [], skipped: [{ id: SCR, why: 'project' }] }, '唯讀的人不能登記'); await setReadOnly(readOnly);
  await sync(pc); assert.deepEqual(await scripts(), [SCR]);
  // 主人停用、離開專案、變成唯讀，電腦停用：都不能再用
  const without = async (off, on) => { await off(); await refresh(); const seen = await scripts(); await on(); await refresh(); return seen; };
  assert.deepEqual([
    await without(() => db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", amy.id), () => db.run("UPDATE participants SET status = 'active' WHERE id = ?", amy.id)),
    await without(() => db.run('UPDATE participants SET projects = ? WHERE id = ?', B, amy.id), () => db.run('UPDATE participants SET projects = ? WHERE id = ?', A, amy.id)),
    await without(() => db.run('UPDATE launchers SET revoked_at = 1 WHERE id = ?', pc.id), () => db.run('UPDATE launchers SET revoked_at = NULL WHERE id = ?', pc.id)),
    await without(() => setReadOnly({ ...readOnly, [A]: [...(readOnly[A] ?? []), amy.id] }), () => setReadOnly(readOnly)),
    await scripts(),
  ], [[], [], [], [], [SCR]]);
  await setFlow(step('a', []), step('auto', ['a'], { auto: { type: 'script', script: SCR, retry: 1, timeoutMin: 30, fail: { kind: 'lead' } } }));
  // 這一步已經退回重來：舊的領不走。不是腳本的工作也領不走
  const old = await start(); run = await newest(); await back(old); assert.equal(said(await claim(run.id, pc)), '409 GONE'); assert.equal((await runOf(run.id)).result, '這一步已經作廢');
  await start(); run = await newest(); await db.run("UPDATE flow_runs SET kind = 'api' WHERE id = ?", run.id); assert.equal(said(await claim(run.id, pc)), '404 NOT_FOUND');

  assert.ok(waiting.length > 20 && waiting.every(each => each === null), '等對方的時候不佔著交易'); assert.equal(replies.length, 0, '排好的回應都用到了');
  console.log('flow-ext-safeguards-test：全部通過');
} finally { await settle(); await kit.close(); }
