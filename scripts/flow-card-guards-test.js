// 卡片流程裡不容易碰到的保護：同意綁版本和時間、不能同意的人不算、唯讀、別人剛好搶先一步。
// 一般的行為見 flow-cards-contract-test、flow-questions-contract-test。用法：node scripts/flow-card-guards-test.js
import assert from 'node:assert/strict';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { keepSoFar } from '../src/request-transaction.ts';
import { contractKit } from './contract-kit.mjs';
import { appCaller } from './test-call.js';

const A = '預設專案', B = '第二專案', P = `/api/projects/${A}`, HOUR = 3600_000;
const RealDate = Date; let clock = RealDate.now(); const later = ms => { clock += ms; };
globalThis.Date = class extends RealDate { constructor(...args) { if (args.length) super(...args); else super(clock); } static now() { return clock; } };
const config = { peopleCheckMs: '1', authFailLimit: '100000' };
const kit = await contractKit('flow-card-guards', config), { db, person, ai } = kit;

/** 在符合的那一句寫入之前，先做別的事：等於別人剛好搶先。match：看 SQL 和參數 */
let first = null;
const before = (match, work) => { first = { match, work }; };
const isHit = (sql, args) => first?.match(String(sql.text ?? sql).replaceAll('"', ''), args ?? []);
const jump = async () => { const { work } = first; first = null; await work(); keepSoFar(); }; // 模擬別台伺服器做的，這次被拒絕也要留著
const watched = { ...db,
  async batch(statements, options) { if (statements.some(([sql, args]) => isHit(sql, args))) await jump(); return db.batch(statements, options); },
  async run(sql, ...args) { if (isHit(sql, args)) await jump(); return db.run(sql, ...args); },
  async query(sql, args) { if (isHit(sql, args)) await jump(); return db.query(sql, args); },
};
const app = createApp({ db: watched, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', ...config } });
const send = appCaller(app);
const call = (who, path, method = 'GET', body) => { later(1); return send(who.token, encodeURI(path), method, body); };
const ok = async (...args) => { const { status, body } = await call(...args); assert.ok(status < 300, `${args[2] ?? 'GET'} ${args[1]} ${JSON.stringify(args[3] ?? '')}：${status} ${JSON.stringify(body)}`); return body; };
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`);
const is = async (expected, ...args) => assert.equal(said(await call(...args)), expected, `${args[1]} ${JSON.stringify(args[3] ?? '')}`);
const count = async (sql, ...args) => Number((await db.get(`SELECT COUNT(*) AS n FROM ${sql}`, ...args)).n);
/** 正要寫這種步驟事件；種類在參數裡，或直接寫在 SQL 裡 */
const writes = ev => (sql, args) => /insert into card_step_events/i.test(sql) && (args.includes(ev) || sql.includes(`?,'${ev}',`));
const event = (seq, step, condition, ev, by, { round = null, value = null, reason = null } = {}) => later(1) ?? db.run('INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)', seq, step, condition, ev, round, value && JSON.stringify(value), reason, by, new Date().toISOString());
const refresh = async () => { later(10); await db.run("UPDATE app_settings SET value = value || 'x' WHERE key IN ('people_ver', 'projects_ver')"); };

try {
  const boss = await person('Boss', [A, B]), lead = await person('Lead', [A]), amy = await person('Amy', [A]), ben = await person('Ben', [A, B]), cat = await person('Cat', [A]), vic = await person('Vic', [A, B]);
  const pga = await ai(amy, 'Pga', [A]), pgb = await ai(amy, 'Pgb', [A]); await refresh();
  const access = changes => ok(boss, '/api/members/matrix', 'PUT', { changes });
  await access([{ id: lead.id, leaderOf: [A] }]); await ok(boss, P + '/flow-v2', 'PUT', { on: true });

  const who = each => ({ kind: 'person', id: each.id }), FREE = { required: false, count: 1, allowAuthor: true, eligibleIds: [] }, ASK = { ...FREE, required: true }, SHA = letter => letter.repeat(40);
  const step = (id, dependsOn = [], { pass = [], before: need = [], trouble, ...more } = {}) => ({ version: 2, id, name: id.toUpperCase(), action: 'custom', scope: 'card', completion: 'manual', skipWhen: 'never', dependsOn, assignee: who(amy), approval: FREE, conditions: { before: need, pass, ...(trouble ? { trouble } : {}) }, ...more });
  const approve = (id, people, more = {}) => ({ id, type: 'approve', who: people, ...more }), check = (id, ...keys) => ({ id, type: 'check', items: keys.map(key => ({ key })) });
  let made = 0;
  const save = async (id, steps) => ok(boss, P + '/workflow', 'PUT', { mode: 'configured', baseRevision: (await ok(boss, P + '/workflow')).revision, repositories: [], flows: [{ id, name: 'Flow', cardTypes: [], isDefault: true, emergency: false, steps }] });
  const flow = async (...steps) => { const id = 'g' + ++made; await save(id, steps); return id; };
  const card = async (more = {}) => { const { cardId } = await ok(boss, '/api/cards', 'POST', { project: A, type: '工作', title: 'T' + ++made, requestId: 'r' + made, ownerId: amy.id, status: '待處理', ...more }); return { id: cardId, seq: (await db.get('SELECT MAX(seq) AS seq FROM cards')).seq }; };
  const act = (by, { id }, path, body = {}) => [by, `/api/cards/${id}/${path}`, 'POST', body];
  const done = (by, each, stepId, more = {}) => ok(...act(by, each, 'steps', { stepId, status: 'done', ...more }));
  const stepOf = async ({ id }, stepId, by = boss) => (await ok(by, '/api/cards/' + id)).workflow.steps.find(each => each.stepId === stepId);
  const condOf = async (each, stepId, id, by) => (await stepOf(each, stepId, by)).conditions.find(item => item.id === id);
  const logs = ({ seq }) => count('card_log WHERE card_seq = ?', seq);

  // ==================== 平台保護的同意 ====================
  const commitFlow = (...people) => flow(step('dev'), step('commit', ['dev'], { action: 'commit', approval: ASK, pass: [check('c', 'sha'), approve('a', people.map(who), { mode: 'any' })] }), step('end', ['commit']));
  const report = (each, sha) => ok(...act(amy, each, 'steps/commit/report', { conditionId: 'c', items: [{ key: 'sha', value: sha }] }));
  const press = (by, each, more = {}, stepId = 'commit') => act(by, each, `steps/${stepId}/protect`, { choice: 'approve', ...more });
  const agreed = async (each, stepId = 'commit') => (await condOf(each, stepId, 'sys')).approval.by.map(by => by.name);
  const toCommit = async () => { const each = await card(); await done(amy, each, 'dev'); await report(each, SHA('a')); return each; };
  await commitFlow(ben, cat);

  let each = await toCommit(); await ok(...press(ben, each)); assert.deepEqual(await agreed(each), ['Ben']);
  await report(each, SHA('b')); assert.deepEqual(await agreed(each), [], '改交別的版本，之前的同意不算'); await is('409 APPROVAL_REQUIRED', ...act(amy, each, 'steps', { stepId: 'commit', status: 'done' }));

  each = await toCommit(); await ok(...press(ben, each)); await done(amy, each, 'dev'); assert.deepEqual(await agreed(each), [], '同意之後前面又重做過，要重新同意');

  each = await toCommit(); await ok(...press(ben, each)); await ok(...press(ben, each, { choice: 'withdraw' })); assert.deepEqual(await agreed(each), []);
  await ok(...press(ben, each)); assert.deepEqual(await agreed(each), ['Ben'], '撤回之後，同一個版本可以再同意一次');

  each = await toCommit(); await ok(...press(ben, each)); await done(amy, each, 'commit'); await event(each.seq, 'commit', 'sys', 'approve', cat.id, { value: null }); await db.run("UPDATE card_step_events SET value = ? WHERE card_seq = ? AND by_id = ? AND ev = 'approve'", SHA('a'), each.seq, cat.id);
  assert.deepEqual(await agreed(each), ['Ben'], '標完成之後才按的不算');

  each = await toCommit(); await ok(...press(ben, each)); await access([{ id: ben.id, readOnlyIn: [A] }]); await refresh(); assert.deepEqual(await agreed(each), [], '同意的人變成唯讀，他的同意不算');
  await access([{ id: ben.id, readOnlyIn: [] }]); await refresh(); assert.deepEqual(await agreed(each), ['Ben']);

  // 專案改成不用先問，但這張卡有人先擋著：還是要同意
  each = await toCommit(); await ok(...press(ben, each, { choice: 'hold', reason: 'Wait' }));
  const rule = async method => { const { revision, rules, custom, projectName } = await ok(boss, P + '/approval-rules'); return ok(boss, P + '/approval-rules', 'PUT', { revision, rules: rules.map(item => (item.id === 'commit' ? { ...item, method } : item)), custom, confirmProjectName: projectName }); };
  const asked = (await ok(boss, P + '/approval-rules')).rules.find(item => item.id === 'commit').method; await rule('notify');
  assert.ok((await condOf(each, 'commit', 'sys'))?.approval, '擋著的卡不能因為專案設定就放行');

  // 依專案設定不用問的：寫的那一刻設定改了、有人先標了，都不算，也不留紀錄
  const ready = async () => { const next = await toCommit(); assert.equal((await condOf(next, 'commit', 'sys'))?.approval ?? null, null, '不用先問'); return next; };
  const mark = (sql, args) => /insert into card_steps\b/i.test(sql) && args.includes('commit');
  each = await ready(); let was = await logs(each); before(mark, () => db.run("UPDATE app_settings SET value = value || ' ' WHERE key LIKE 'approval-rules:%'"));
  await is('409 APPROVAL_RULES_CHANGED', ...act(amy, each, 'steps', { stepId: 'commit', status: 'done' })); assert.equal(await logs(each), was, '沒標成就不留紀錄');
  each = await ready(); const { flow_id } = await db.get('SELECT flow_id FROM card_flows WHERE card_seq = ?', each.seq);
  before(mark, () => db.run("INSERT INTO card_steps (card_seq, flow_id, step_id, name, status, revision, by_id, at) VALUES (?,?,'commit','COMMIT','skipped',1,?,'2026-01-01T00:00:00.000Z')", each.seq, flow_id, cat.id));
  await is('409 APPROVAL_RULES_CHANGED', ...act(amy, each, 'steps', { stepId: 'commit', status: 'done' })); assert.equal((await db.get("SELECT status FROM card_steps WHERE card_seq = ? AND step_id = 'commit'", each.seq)).status, 'skipped');
  await rule(asked);

  // 換流程版本：沒改過的步驟留著，但平台保護的動作要重新同意
  const shipped = [step('dev'), step('commit', ['dev'], { action: 'commit', approval: ASK, pass: [check('c', 'sha'), approve('a', [who(ben)], { mode: 'any' })] }), step('end', ['commit'])], main = await flow(...shipped);
  each = await toCommit(); await ok(...press(ben, each)); await done(amy, each, 'commit');
  const change = async (next, from) => { const { revision } = await ok(boss, P + '/workflow'); return ok(boss, `/api/cards/${next.id}/flow-version`, 'POST', { revision, fromStepId: from }); };
  await save(main, [...shipped.slice(0, 2), { ...shipped[2], when: 'major' }]); await change(each, 'dev');
  assert.deepEqual([(await stepOf(each, 'dev')).status, (await stepOf(each, 'commit')).status], ['done', 'ready'], '提交要重新同意');
  // 選後面的步驟重走，前面改過檢查的還是要重來
  const three = [step('one'), step('two', ['one']), step('three', ['two'])], chain = await flow(...three); each = await card(); await done(amy, each, 'one'); await done(amy, each, 'two');
  await save(chain, [{ ...three[0], conditions: { before: [], pass: [check('new', 'link')] } }, ...three.slice(1)]); await change(each, 'three'); assert.equal((await stepOf(each, 'one')).status, 'ready', '檢查改過的步驟要重新做');

  // 以前緊急版上線留下的事件：整合沒有真的做完，同意不算
  await flow(step('merge', [], { action: 'integrate', skipWhen: 'noUiChanges' }), step('push', ['merge'], { action: 'pushMain', approval: ASK, pass: [check('c', 'sha'), approve('a', [who(ben)], { mode: 'any' })] }));
  const pushed = async urgent => { const next = await card(); if (urgent) await event(next.seq, '_stage', '__collectionUrgentBase__', 'jump', 'system', { round: 1, value: { dir: 'back', range: [] } }); await ok(...act(amy, next, 'steps', { stepId: 'merge', status: 'skipped', reason: 'x' })); await ok(...act(amy, next, 'steps/push/report', { conditionId: 'c', items: [{ key: 'sha', value: SHA('a') }] })); await ok(...press(ben, next, {}, 'push')); return agreed(next, 'push'); };
  assert.deepEqual([await pushed(false), await pushed(true)], [['Ben'], []]);

  // ==================== 訊息上的同意 ====================
  const post = (by, text, more = {}) => ok(by, '/api/messages', 'POST', { project: A, text, requestId: 'm' + ++made, ...more });
  const approvalsOf = async id => (await ok(boss, '/api/messages/' + id)).approvals, rows = id => count('approvals WHERE message_id = ?', id);
  const line = (sha, act = 'commit') => `同意 ${act}：${sha}`, ask = (sha, act = 'commit') => `[需確認] 可以嗎\n請${line(sha, act)}`;
  const byPerson = await post(boss, ask(SHA('a')), { replyFrom: [ben.id] }); assert.equal(await approvalsOf(byPerson.messageId), undefined, '人發的請示不是授權');
  await post(boss, line(SHA('a')), { replyToMessageId: byPerson.messageId }); assert.equal(await rows(byPerson.messageId), 0, '自己發的請示自己回，不算'); await post(ben, line(SHA('a')), { replyToMessageId: byPerson.messageId }); assert.equal(await rows(byPerson.messageId), 1);
  // 舊格式的步驟：寫的人不能同意自己的
  const { version, when, conditions, ...old } = step('commit', [], { action: 'commit', approval: { ...ASK, allowAuthor: false, eligibleIds: [amy.id, ben.id] } }); void [version, when, conditions];
  await flow(old); each = await card(); const own = await post(pga, ask(SHA('c')), { cardId: each.id, replyFrom: [amy.id] }); await post(amy, line(SHA('c')), { replyToMessageId: own.messageId });
  const [progress] = await approvalsOf(own.messageId); assert.deepEqual([progress.have, progress.notCounted?.map(item => item.name)], [0, ['Amy']]);

  // 上線批次改過，引用舊版的請示作廢
  await ok(boss, P + '/repo', 'PUT', { items: [{ url: 'https://github.com/x/web', name: 'Web', branch: 'main', primary: true }] });
  await flow(step('push', [], { action: 'pushMain', approval: ASK, pass: [approve('a', [who(ben)], { mode: 'any' })] })); each = await card();
  const batch = await ok(boss, P + '/batches', 'POST', { cards: [each.id], repositories: [{ repo: 'Web', sha: SHA('a') }], actions: ['pushMain'], comparisons: [], migrations: [] });
  const release = await post(pga, `[需確認] 上線\n批次：${batch.id} v${batch.version}\n請${line(SHA('a'), 'push')}（Web）`, { cardId: each.id, replyFrom: [ben.id] }); await post(ben, `${line(SHA('a'), 'push')}（Web）`, { replyToMessageId: release.messageId }); assert.deepEqual(await agreed(each, 'push'), ['Ben']);
  await ok(boss, `${P}/batches/${batch.id}`, 'PATCH', { baseVersion: batch.version, repositories: [{ repo: 'Web', sha: SHA('b') }] }); assert.deepEqual(await agreed(each, 'push'), [], '批次改了，同意作廢');
  was = await rows(release.messageId); await post(ben, '同意照辦', { replyToMessageId: release.messageId }); assert.equal(await rows(release.messageId), was, '作廢的請示不再記');
  await ok(boss, P + '/repo', 'PUT', { items: [] });

  // ==================== 要人同意、檢查項目、決策點：別人剛好搶先 ====================
  await flow(step('look', [], { pass: [approve('a', [who(ben), who(cat)], { mode: 'all' })] }), step('end', ['look']));
  const decide = (by, next, more = {}) => act(by, next, 'steps/look/decide', { conditionId: 'a', result: 'approve', ...more }), waiting = async () => { const next = await card(); await done(amy, next, 'look').catch(() => null); return next; };
  const approvals = ({ seq }) => count("card_step_events WHERE card_seq = ? AND ev = 'approve'", seq);
  each = await waiting(); was = await logs(each); before(writes('approve'), () => event(each.seq, 'look', 'a', 'approve', ben.id)); await is('409 APPROVAL_CHANGED', ...decide(ben, each)); assert.deepEqual([await approvals(each), await logs(each)], [1, was], '同一票只算一次，沒寫成就不留紀錄');
  for (const [ev, value] of [['back', { range: [] }], ['version', { range: [] }], ['jump', { range: [] }], ['pause', null], ['transfer', { fromId: ben.id, toId: amy.id }]]) {
    each = await waiting(); before(writes('approve'), () => event(each.seq, 'look', ev === 'transfer' ? 'a' : null, ev, lead.id, { value })); await is('409 APPROVAL_CHANGED', ...decide(ben, each)); assert.equal(await approvals(each), 0, `剛好有人 ${ev}`);
  }
  // 一個人代理兩位：按了一票，另一票的通知要留著
  const until = new Date(clock + 48 * HOUR).toISOString(); await flow(step('look', [], { pass: [approve('a', [who(lead), who(cat)], { mode: 'all' })] }));
  for (const owner of [lead, cat]) await ok(owner, '/api/me/delegation', 'PUT', { toId: ben.id, project: A, until });
  each = await waiting(); const open = () => count("notifications n JOIN messages m ON m.id = n.message_id WHERE n.status = 'pending' AND n.recipient_id = ? AND m.request_id LIKE 'flowv2_ask_' || ? || '_look_%'", ben.id, String(each.seq));
  assert.ok(await open() > 0); await ok(...decide(ben, each, { onBehalf: cat.id })); assert.ok(await open() > 0, '還有一票要代理，通知不能收掉'); await ok(...decide(ben, each, { onBehalf: lead.id })); assert.equal(await open(), 0);
  // 代理的人在這個專案變成唯讀：「要你處理」不再列
  each = await waiting(); const listed = async () => (await ok(ben, '/api/flow-v2/delegated')).items.length; assert.ok(await listed() > 0); await access([{ id: ben.id, readOnlyIn: [A] }]); await refresh(); assert.equal(await listed(), 0); await access([{ id: ben.id, readOnlyIn: [] }]); await refresh();
  for (const owner of [lead, cat]) await ok(owner, '/api/me/delegation', 'PUT', { end: true });

  await flow(step('work', [], { pass: [{ id: 'j', type: 'judge', text: 'Good', judge: { mode: 'human', human: [who(ben)] } }] }), step('end', ['work']));
  const judge = (next, result) => act(ben, next, 'steps/work/judge', { conditionId: 'j', result, reason: 'x' });
  each = await card(); await done(amy, each, 'work'); await ok(...judge(each, 'fail')); await done(amy, each, 'work'); await ok(...judge(each, 'pass')); assert.equal((await stepOf(each, 'work')).status, 'done', '退回重做之後可以再判一次');
  each = await card(); await done(amy, each, 'work'); before(writes('judge'), () => event(each.seq, 'work', 'j', 'judge', cat.id, { value: { stage: 'human', result: 'fail' } })); await is('409 CONDITION_NOT_READY', ...judge(each, 'pass'));

  const options = [{ id: 'l', label: 'Left', end: false }, { id: 'r', label: 'Right', end: false }], choice = decision => step('pick', [], { kind: 'decision', decision: { who: [who(ben)], options, ...decision } }), chosen = ({ seq }) => count("card_step_events WHERE card_seq = ? AND ev = 'choose'", seq);
  await flow(choice(), step('left', ['pick'], { via: { pick: ['l'] } }), step('right', ['pick'], { via: { pick: ['r'] } }));
  each = await card(); before(writes('choose'), () => event(each.seq, 'pick', null, 'choose', cat.id, { value: { optionId: 'r', label: 'Right' } })); await is('409 CHANGED', ...act(ben, each, 'steps/pick/choose', { optionId: 'l' })); assert.equal(await chosen(each), 1);
  // 平台照規則選的也一樣
  await flow(step('start'), { ...choice({ rules: { items: [{ id: 'k', when: { field: 'cardType', op: 'is', value: '工作' }, optionId: 'l' }], fallback: { kind: 'human' } } }), dependsOn: ['start'] }, step('left', ['pick'], { via: { pick: ['l'] } }), step('right', ['pick'], { via: { pick: ['r'] } }));
  each = await card(); before(writes('choose'), () => event(each.seq, 'pick', null, 'choose', ben.id, { value: { optionId: 'r', label: 'Right' } })); await done(amy, each, 'start'); assert.equal(await chosen(each), 1, '人先選了，平台不再選');

  // ==================== 唯讀：別的專案能寫，這個專案不能 ====================
  await flow(step('own', [], { assignee: who(vic), pass: [check('c', 'link'), approve('a', [who(vic)])] })); const mine = await card();
  await flow(step('plan', [], { actions: [{ id: 'q', type: 'ask', who: [who(vic)], mode: 'any', restate: false }] })); const quiz = await card(); await ok(...act(amy, quiz, 'steps/plan/qa', { actionId: 'q', op: 'ask', questions: [{ text: 'Why?' }] }));
  const page = '/api/flow-qa/' + (await stepOf(quiz, 'plan')).actions[0].openId, answer = by => [by, page + '/answer', 'POST', { answers: [{ id: 'a1', text: 'x' }] }];
  await access([{ id: vic.id, readOnlyIn: [A] }]); await refresh();
  for (const [path, body] of [['steps', { stepId: 'own', status: 'done' }], ['steps/own/report', { conditionId: 'c', items: [{ key: 'link', value: 'x' }] }], ['steps/own/decide', { conditionId: 'a', result: 'approve' }]]) await is('403 READ_ONLY', ...act(vic, mine, path, body));
  await is('403 READ_ONLY', ...answer(vic)); await access([{ id: vic.id, readOnlyIn: [] }]); await refresh();

  // ==================== 問題：別人剛好先答、先鎖、先說不對 ====================
  const qaEvent = (seq, ev, about) => () => event(seq, 'plan', 'q', ev, cat.id, { round: about, value: { to: about, items: [] } });
  const about = Number(page.split('q_')[1]); before(writes('answer'), qaEvent(quiz.seq, 'answer', about)); await is('409 CLOSED', ...answer(vic));
  await flow(step('plan', [], { actions: [{ id: 'q', type: 'intake', confirm: [who(ben), who(cat)] }] }));
  for (const [path, mineEv, otherEv, body] of [['confirm', 'confirm', 'fix', {}], ['fix', 'fix', 'lock', { reason: 'x' }]]) {
    each = await card(); await ok(...act(amy, each, 'steps/plan/qa', { actionId: 'q', op: 'draft', text: 'Plan' })); const { openId } = (await stepOf(each, 'plan')).actions[0];
    before(writes(mineEv), qaEvent(each.seq, otherEv, Number(openId.slice(2)))); await is('409 CLOSED', ben, `/api/flow-qa/${openId}/${path}`, 'POST', body);
  }

  // ==================== 整張卡 ====================
  await flow(step('dev'), step('look', ['dev'], { pass: [approve('a', [who(ben)])] }));
  each = await card(); before((sql, args) => /insert into card_step_events/i.test(sql) && args.includes('jump'), () => db.run('UPDATE cards SET version = version + 1 WHERE seq = ?', each.seq));
  await is('409 CONFLICT', ...act(lead, each, 'flow-jump', { stepId: '__close__', reason: 'x' })); assert.equal((await db.get('SELECT status FROM cards WHERE seq = ?', each.seq)).status, '待處理');
  // 人直接改過狀態：流程不再叫人
  const setStatus = async (next, status) => ok(lead, '/api/cards/' + next.id, 'PATCH', { status, statusReason: 'x', version: (await ok(lead, '/api/cards/' + next.id)).version }), askedBen = ({ seq }) => count("card_step_events WHERE card_seq = ? AND ev = 'ask' AND condition_id = 'a'", seq);
  each = await card(); await setStatus(each, '受阻'); await done(amy, each, 'dev'); await ok(amy, '/api/cards/' + each.id); assert.equal(await askedBen(each), 0);
  const normal = await card(); await done(amy, normal, 'dev'); assert.equal(await askedBen(normal), 1, '沒改過的照樣叫');
  // 同時叫醒只叫一次
  await flow(step('dev', [], { assignee: who(pga) })); each = await card({ ownerId: pga.id }); await setStatus(each, '受阻'); await setStatus(each, '進行中');
  before(writes('manualWake'), () => event(each.seq, '__flow__', null, 'manualWake', cat.id)); await is('409 NOT_WAITING_FOR_WAKE', ...act(ben, each, 'flow-wake'));

  // ---------- 存欄和那一句話 ----------
  const stateOf = async ({ seq }) => (await db.get('SELECT state FROM card_flows WHERE card_seq = ?', seq)).state;
  await flow(step('dev'), step('end', ['dev'])); each = await card(); const newer = '{"kind":"doing","column":"進行中","newer":true}', put = text => db.run('UPDATE card_flows SET state = ? WHERE card_seq = ?', text, each.seq);
  await put('{"kind":"old"}'); before((sql, args) => /update card_flows set state/i.test(sql) && args.includes(each.seq), () => put(newer)); await ok(boss, '/api/cards/' + each.id); assert.equal(await stateOf(each), newer, '晚算完的舊結果不能蓋掉新的');
  each = await card(); await done(amy, each, 'dev'); before((sql, args) => /update cards set status/i.test(sql) && args.includes(each.seq), () => db.run("UPDATE cards SET verified_by = ?, verified_at = '2026-01-01T00:00:00.000Z' WHERE seq = ?", cat.id, each.seq)); await done(amy, each, 'end');
  assert.deepEqual([first, (await db.get('SELECT verified_by FROM cards WHERE seq = ?', each.seq)).verified_by], [null, cat.id], '剛好有人驗收了，自動結案不能蓋掉');
  // 鎖版：別人剛好先鎖，用他的
  await ok(boss, P + '/flow-v2', 'PUT', { on: false }); each = await card(); await ok(boss, P + '/flow-v2', 'PUT', { on: true }); await db.run('DELETE FROM card_flows WHERE card_seq = ?', each.seq);
  const locked = await db.get('SELECT * FROM card_flows ORDER BY card_seq DESC LIMIT 1');
  before(sql => /insert into card_flows/i.test(sql), () => db.run('INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, set_by, at) VALUES (?,?,?,?,?,?)', each.seq, locked.flow_id, locked.revision, locked.snapshot, cat.id, locked.at)); await ok(boss, '/api/cards/' + each.id);
  assert.equal((await db.get('SELECT set_by FROM card_flows WHERE card_seq = ?', each.seq)).set_by, cat.id);
  // 套流程之前就完成的卡不動
  await ok(boss, P + '/flow-v2', 'PUT', { on: false }); each = await card(); await db.run("UPDATE cards SET status = '已完成' WHERE seq = ?", each.seq); await ok(boss, P + '/flow-v2', 'PUT', { on: true });
  await db.run('INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, set_by, at) VALUES (?,?,?,?,?,?)', each.seq, locked.flow_id, locked.revision, locked.snapshot, 'system', locked.at); await ok(boss, '/api/cards/' + each.id);
  assert.deepEqual([(await db.get('SELECT status FROM cards WHERE seq = ?', each.seq)).status, await stateOf(each)], ['已完成', null]);

  // ---------- 派工、提醒 ----------
  await db.run('UPDATE participants SET last_seen_at = ?, standby_at = 0 WHERE id = ANY(?)', clock, [pga.id, pgb.id]); await refresh();
  await flow(step('dev'), step('build', ['dev'], { assignee: { kind: 'role', id: 'PG' } })); each = await card(); const assigned = ({ seq }) => count("card_step_events WHERE card_seq = ? AND ev = 'assign' AND step_id = 'build'", seq);
  await db.run("INSERT INTO card_steps (card_seq, flow_id, step_id, name, status, revision, by_id, at) SELECT card_seq, flow_id, 'dev', 'DEV', 'done', 1, ?, ? FROM card_flows WHERE card_seq = ?", amy.id, new Date().toISOString(), each.seq);
  before(writes('assign'), () => event(each.seq, 'build', null, 'assign', lead.id, { value: { to: pgb.id, how: 'picked' } })); await ok(boss, '/api/cards/' + each.id); assert.equal(await assigned(each), 1, '人先指定了，平台不再挑');
  await db.run("UPDATE cards SET status = '已封存'"); await flow(step('dev', [], { trouble: { timeout: { hours: 2, notify: who(ben) } } })); each = await card(); later(3 * HOUR); const timeouts = ({ seq }) => count("card_step_events WHERE card_seq = ? AND ev = 'timeout'", seq);
  before(writes('timeout'), () => event(each.seq, 'dev', null, 'timeout', 'system', { round: 1 })); await app.runScheduled({ force: true }); assert.deepEqual([await timeouts(each), first], [1, null], '兩份排程同時跑，只提醒一次');

  // 檢查項目叫 AI 判、問題沒人回答找負責人：同時跑也只做一次
  await db.run('UPDATE participants SET last_seen_at = ?, standby_at = 0 WHERE id = ANY(?)', clock, [pga.id, pgb.id]); await refresh();
  await flow(step('work', [], { pass: [{ id: 'j', type: 'judge', text: 'Good', judge: { mode: 'ai' } }] })); each = await card(); const called = ({ seq }) => count("card_step_events WHERE card_seq = ? AND ev = 'judgeDispatch'", seq);
  before(writes('judgeDispatch'), () => event(each.seq, 'work', 'j', 'judgeDispatch', 'system', { value: { to: pgb.id, reason: 'online' } })); await done(amy, each, 'work'); assert.deepEqual([await called(each), first], [1, null]);
  await db.run("UPDATE cards SET status = '已封存'"); await flow(step('plan', [], { actions: [{ id: 'q', type: 'ask', who: [who(ben)], mode: 'any', restate: false, noAnswer: 'escalate' }] })); each = await card(); await ok(...act(amy, each, 'steps/plan/qa', { actionId: 'q', op: 'ask', questions: [{ text: 'Why?' }] }));
  const question = Number((await stepOf(each, 'plan')).actions[0].openId.slice(2)), escalated = ({ seq }) => count("card_step_events WHERE card_seq = ? AND ev = 'escalate'", seq); later(49 * HOUR);
  before(writes('escalate'), () => event(each.seq, 'plan', 'q', 'escalate', 'system', { round: question, value: { why: 'noAnswer', to: question } })); await app.runScheduled({ force: true }); assert.deepEqual([await escalated(each), first], [1, null]);

  // ---------- 審查退件：寫的人另外會收到，不重複叫 ----------
  await flow(step('dev', [], { assignee: who(pga), review: { skipWhen: 'never', who: 'any', need: 1, needHuman: false, differ: 'any' }, pass: [{ id: 'r', type: 'review' }] }), step('end', ['dev']));
  each = await card({ ownerId: pga.id }); await done(pga, each, 'dev'); const round = await ok(...act(pga, each, 'review-request', { reviewerId: ben.id, version: SHA('a'), note: 'Look' }));
  await ok(...act(ben, each, 'review', { version: SHA('a'), roundId: round.messageId, result: 'changes', comment: 'Fix it' }));
  assert.deepEqual([await count("card_step_events WHERE card_seq = ? AND ev = 'back'", each.seq), await count("messages WHERE request_id LIKE 'flowv2_back_' || ? || '_%'", String(each.seq))], [1, 0]);
  // ---------- 一步設了提醒，旁邊平行的那一步按同意（這種事件沒有內容） ----------
  await flow(step('wait', [], { trouble: { timeout: { hours: 2, notify: who(ben) } } }), step('look', [], { pass: [approve('a', [who(ben)])] }), step('end', ['wait', 'look']));
  each = await card(); await done(amy, each, 'look'); await ok(...act(ben, each, 'steps/look/decide', { conditionId: 'a', result: 'approve' }));
  assert.deepEqual([(await stepOf(each, 'look')).status, (await stepOf(each, 'wait')).status, (await condOf(each, 'look', 'a')).state, await count("card_step_events WHERE card_seq = ? AND ev = 'approve'", each.seq)], ['done', 'ready', 'passed', 1]);
  console.log('flow-card-guards-test：全部通過');
} finally { await kit.close(); }
process.exit(0);
