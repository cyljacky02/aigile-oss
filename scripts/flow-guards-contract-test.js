// 流程設定裡不容易碰到的保護：存到一半被別人改掉、AI 只能回自己的、舊的通過不能帶過去。
// 用法：node scripts/flow-guards-contract-test.js
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { transition } from '../src/cards/card-state.ts';
import { openOrm } from '../src/db/client.ts';
import { cards } from '../src/db/schema.ts';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { keepSoFar } from '../src/request-transaction.ts';
import { contractKit } from './contract-kit.mjs';
import { appCaller } from './test-call.js';

const A = '預設專案', P = `/api/projects/${A}`, WF = `${P}/workflow`, RULES = `${P}/approval-rules`, AI = `${P}/flow-ai`;
const cloudFetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: 'c', function: { name: 'propose_flow', arguments: JSON.stringify({ why: 'x', steps: [{ name: 'Build', lines: ['@Lead 做'] }] }) } }] } }], usage: { total_tokens: 1 } }));
const config = { peopleCheckMs: '1', masterKey: 'contract-master', cloudFetch };
const kit = await contractKit('flow-guards', config), { db, person, ai } = kit;
/** 在符合的那一句寫入之前，先做別的事：等於別人剛好搶先改了 */
let first = null;
const watched = { ...db, async batch(statements, options) {
  if (first && statements.some(([sql]) => first.at.test(sql.text ?? sql))) { const { work } = first; first = null; await work(); keepSoFar(); } // 模擬別台伺服器做的，這次被拒絕也要留著
  return db.batch(statements, options);
} };
const before = (at, work) => { first = { at, work }; };
const send = appCaller(createApp({ db: watched, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', ...config } }));
const call = (who, path, method = 'GET', body) => send(who.token, encodeURI(path), method, body);
const ok = async (...args) => { const { status, body } = await call(...args); assert.ok(status < 300, `${args[2] ?? 'GET'} ${args[1]}：${status} ${JSON.stringify(body)}`); return body; };
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`), why = ({ status, body }) => (status < 300 ? 'ok' : body.error.message);
const refresh = () => db.run("UPDATE app_settings SET value = value || 'x' WHERE key IN ('people_ver', 'projects_ver')");
const setting = async key => (await db.get('SELECT value FROM app_settings WHERE key = ?', key))?.value;
const putSetting = (key, value) => db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
const spoil = key => () => db.run("UPDATE app_settings SET value = value || ' ' WHERE key = ?", key);
const count = async (sql, ...args) => Number((await db.get(`SELECT COUNT(*) AS n FROM ${sql}`, ...args)).n);
const WRITE = /(update|insert into) "?app_settings"?/i, BAD = '400 INVALID_REQUEST';

const approval = { required: false, count: 1, allowAuthor: false, eligibleIds: [] };
const step = (id, more = {}) => ({ id, name: id.toUpperCase(), action: 'custom', assignee: { kind: 'role', id: 'PG' }, dependsOn: [], completion: 'manual', skipWhen: 'never', approval, version: 2, when: 'always', conditions: { before: [], pass: [] }, ...more });
const old = (id, more) => { const { version, when, conditions, ...rest } = step(id, more); void [version, when, conditions]; return rest; };
const flow = (steps, more = {}) => ({ id: 'main', name: 'main', emergency: false, isDefault: true, cardTypes: [], steps, ...more });
const save = async (who, steps, more = {}, settings = {}) => call(who, WF, 'PUT', { mode: 'configured', flows: [flow(steps, more)], repositories: [], baseRevision: (await call(who, WF)).body.revision, ...settings });
let number = 0;
const card = async (who, more = {}) => { const { cardId } = await ok(who, '/api/cards', 'POST', { project: A, type: '工作', title: `card ${++number}`, requestId: `guard-${number}`, ...more }); await ok(who, `/api/cards/${cardId}`); return { id: cardId, seq: (await db.get('SELECT MAX(seq) AS seq FROM cards')).seq }; };
const lock = seq => db.get('SELECT revision, snapshot FROM card_flows WHERE card_seq = ?', seq);

try {
  const boss = await kit.signIn(await person('Boss', [A])), lead = await person('Lead', [A]), amy = await person('Amy', [A]);
  const bot = await ai(lead, 'Bot', [A]), second = await ai(lead, 'Second', [A]);
  await ok(boss, `${P}/members/${lead.id}`, 'PUT', { role: 'admin' }); await refresh();
  await ok(lead, `${P}/flow-v2`, 'PUT', { on: true });

  // ---------- 存流程時被搶先：什麼都不留 ----------
  assert.equal(said(await save(lead, [step('a')])), 'ok');
  const { id, seq } = await card(lead, { ownerId: lead.id }), locked = await lock(seq), events = () => count('project_events WHERE project_id = ?', A), applied = () => count("card_log WHERE card_seq = ? AND text LIKE '流程套用%'", seq), saved = await events();
  before(WRITE, spoil(`workflow:${A}`)); assert.equal(said(await save(lead, [step('a', { name: 'late' })])), '409 REVISION_CONFLICT');
  assert.deepEqual([await events(), await applied(), await lock(seq), JSON.parse(await setting(`workflow:${A}`)).definition.revision], [saved, 0, locked, 1]);
  // 卡片剛好換了內容，或剛好結案：流程照存，那張卡不動
  before(WRITE, () => db.run("UPDATE card_flows SET snapshot = snapshot || ' ' WHERE card_seq = ?", seq)); assert.equal(said(await save(lead, [step('a', { name: 'two' })])), 'ok');
  assert.deepEqual([await applied(), (await lock(seq)).revision], [0, 1]);
  before(WRITE, () => db.batch([transition(openOrm(db), { seq }, '已封存', null, { at: new Date().toISOString(), where: eq(cards.seq, seq) }).update])); assert.equal(said(await save(lead, [step('a', { name: 'three' })])), 'ok');
  assert.deepEqual([await applied(), (await lock(seq)).revision], [0, 1]); void id;
  // 中間改過步驟的內容，就算後來改回來，也不會自己換上
  const other = await card(lead), start = (await lock(other.seq)).revision; assert.equal(said(await save(lead, [step('a', { name: 'three', notes: 'changed' })])), 'ok'); assert.equal(said(await save(lead, [step('a', { name: 'back' })])), 'ok');
  assert.equal((await lock(other.seq)).revision, start);

  // ---------- 誰能同意、驗收、改哪裡 ----------
  const byAmy = [step('dev', { action: 'develop', assignee: { kind: 'person', id: amy.id } })], asks = eligibleIds => step('ok', { approval: { ...approval, required: true, eligibleIds } });
  assert.equal(why(await save(lead, [...byAmy, asks([amy.id])])), 'Insufficient eligible human approvers', '寫的人不能同意自己的');
  await putSetting('review', JSON.stringify({ [A]: { differ: 'vendor' } })); for (const each of [bot, second]) await db.run("INSERT INTO skill_syncs (ai_id, tool) VALUES (?, 'claude')", each.id);
  const checks = howMany => [old('look', { action: 'ux', pass: { count: howMany, minHumans: 0, eligibleIds: [bot.id, second.id] } })];
  assert.deepEqual([why(await save(lead, checks(2))), why(await save(lead, checks(1)))], ['Insufficient eligible reviewers', 'ok'], '同一種工具的 AI 算一位'); await db.run("DELETE FROM app_settings WHERE key = 'review'");
  const url = 'https://github.com/team/code'; await ok(lead, `${P}/repo`, 'PUT', { items: [{ url, branch: 'main', name: 'Code', primary: true }] });
  assert.equal(said(await save(lead, [step('e')], { editors: [amy.id] })), 'ok');
  assert.equal(why(await save(amy, [step('e')], { editors: [amy.id] }, { repositories: [{ url, canPushBranch: true, diffSource: 'git', allowContent: false, visibility: 'lines' }] })), '整個專案的設定只有專案負責人能改');

  // ---------- 要先問的事 ----------
  const rules = (await ok(lead, RULES)).rules, change = method => call(lead, RULES, 'PUT', { revision: 0, custom: [], confirmProjectName: A, rules: rules.map(rule => (rule.id === 'commit' ? { ...rule, method } : rule)) }), key = `approval-rules:${encodeURIComponent(A)}`, past = `approval-rules-history:${encodeURIComponent(A)}:000000000001`;
  const mine = JSON.stringify({ revision: 0, rules: [], custom: [] }); await putSetting(key, mine); before(WRITE, spoil(key)); assert.equal(said(await change('group')), '409 APPROVAL_RULES_CHANGED'); assert.deepEqual([await setting(key), await setting(past)], [`${mine} `, undefined]); await db.run('DELETE FROM app_settings WHERE key = ?', key);
  // 設成不用先問，要有紀錄寫是誰設的才算
  assert.equal(said(await save(lead, [step('c', { action: 'commit', approval: { ...approval, required: true, allowAuthor: true } })])), 'ok'); const commit = await card(lead), protection = async () => (await ok(lead, `/api/cards/${commit.id}`)).workflow.steps[0].conditions.some(each => each.type === 'protect');
  await putSetting(key, JSON.stringify({ revision: 1, rules: [{ id: 'commit', method: 'notify' }], custom: [] })); const record = { revision: 1, at: '2026-01-01T00:00:00.000Z', changed: [{ id: 'commit', method: 'notify' }] };
  const needs = []; for (const each of [null, record, { ...record, by: 'Lead', changed: [], custom: [{ id: 'commit', method: 'notify' }] }, { ...record, by: 'Lead' }]) { if (each) await putSetting(past, JSON.stringify(each)); needs.push(await protection()); } assert.deepEqual(needs, [true, true, true, false]);

  // ---------- 步驟指定的技能 ----------
  const publish = name => ok(lead, `${P}/skills`, 'POST', { files: [{ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: x\n---\n\nx\n` }] }); await publish('one');
  assert.equal(said(await save(lead, [step('s', { assignee: { kind: 'person', id: bot.id }, skills: [{ name: 'one' }] })])), 'ok'); const skilled = await card(lead, { ownerId: bot.id }), finish = skills => call(bot, `/api/cards/${skilled.id}/steps`, 'POST', { stepId: 's', status: 'done', skills });
  for (const skills of [undefined, [], [{ name: 'two', version: 1 }], [{ name: 'one' }], [{ name: 'one', version: 0 }], [{ name: 'one', version: 1, skipped: 'x' }], [{ name: 'one', version: 1, skipped: null }], [{ name: 'one', skipped: ' ' }], [{ name: 'one', skipped: 'x'.repeat(301) }]]) assert.equal(said(await finish(skills)), '400 SKILL_REQUIRED', JSON.stringify(skills));
  assert.equal(said(await finish([{ name: 'one', version: 3 }])), 'ok'); assert.equal(await count("card_log WHERE card_seq = ? AND text = '流程「S」技能：one 第 3 版（要第 1 版）'", skilled.seq), 1);

  // ---------- 做的 AI 不能判自己做的 ----------
  const judge = { id: 'j', type: 'judge', text: 'fine', judge: { mode: 'ai', ai: [{ kind: 'person', id: second.id }, { kind: 'person', id: bot.id }] } };
  assert.equal(said(await save(lead, [step('t', { assignee: { kind: 'person', id: bot.id }, conditions: { before: [], pass: [judge] } })])), 'ok'); const judged = await card(lead, { ownerId: bot.id }); await ok(bot, `/api/cards/${judged.id}/steps`, 'POST', { stepId: 't', status: 'done' });
  assert.equal(said(await call(bot, `/api/cards/${judged.id}/steps/t/judge`, 'POST', { conditionId: 'j', result: 'pass', reason: 'mine' })), '403 JUDGE_IS_DOER');
  // 自己確認的，只有做的人能勾
  assert.equal(said(await save(lead, [step('t', { assignee: { kind: 'person', id: amy.id }, conditions: { before: [], pass: [{ ...judge, judge: { mode: 'self' } }] } })])), 'ok'); const own = await card(lead), tick = who => call(who, `/api/cards/${own.id}/steps/t/judge`, 'POST', { conditionId: 'j', result: 'pass' }); assert.deepEqual([said(await tick(boss)), said(await tick(amy))], ['403 NOT_JUDGE', 'ok']);

  // ---------- 跟 AI 討論流程 ----------
  const act = (who, action, body = {}) => call(who, `${AI}/${action}`, 'POST', body); await ok(lead, `${P}/model-connections`, 'POST', { kind: 'custom', name: 'Model', url: 'https://model.example.com/v1', key: 'sk-guard-0001', models: ['m1'] });
  const talk = `flowAi:${A}:${lead.id}`; await ok(lead, `${AI}/reset`, 'POST'); before(WRITE, spoil(talk)); assert.equal(said(await act(lead, 'message', { text: 'hi' })), '409 BUSY', '剛好有另一句先佔住');
  const { session } = await ok(lead, `${AI}/message`, 'POST', { text: 'hi' }); assert.equal(said(await act(lead, 'imported')), 'ok'); await ok(lead, `${AI}/reset`, 'POST'); assert.equal(said(await save(lead, [step('t2')])), 'ok');
  assert.deepEqual([said(await act(boss, 'saved', { sessionId: session.id })), said(await act(lead, 'saved', { sessionId: session.id }))], [BAD, 'ok'], '別人的舊討論不能回報');
  // 在等的是哪一隻，只有那一隻讀得到、回得了
  await db.run('UPDATE participants SET standby_at = ? WHERE id = ?', Date.now(), bot.id); await refresh(); assert.equal(said(await act(lead, 'message', { text: 'help', aiId: bot.id })), 'ok');
  assert.deepEqual([said(await call(second, `${AI}/ask`)), said(await call(bot, `${AI}/ask`))], ['409 NOT_WAITING', 'ok']);

  // ---------- 負責人同時是唯讀：看得到提醒，但不能按 ----------
  assert.equal(said(await save(lead, [step('last')], { isDefault: false })), 'ok'); await putSetting('read_only', JSON.stringify({ [A]: [lead.id] })); await refresh();
  const later = appCaller(createApp({ db, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', ...config } })), warned = async who => (await later(who.token, encodeURI(`${P}/flow-warning`))).body.warning.canApply;
  assert.deepEqual([await warned(boss), await warned(lead)], [true, false]);
  assert.equal(first, null, '每一次搶先都有發生');
  console.log('flow-guards-contract-test：全部通過');
} finally { await kit.close(); }
