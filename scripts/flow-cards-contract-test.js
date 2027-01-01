// 流程上的卡片：交東西、標完成、點頭和退回、平台保護、在訊息上同意、檢查項目和審核單、決策點、轉交和代理、暫停、跳步、直接結案、
// 下一步給誰、缺件、要先符合、自動步驟失敗、卡片大小、換流程版本、叫醒 AI、上一階段和上游改版、逾時提醒。
// 每個動作都看：誰可以做、順序錯了回什麼、被拒絕時資料庫一個字都沒動、同一個動作做兩次、兩個人同時做、寫到一半斷掉、
// 留下哪些步驟事件和紀錄、通知了誰、沒變的時候不再通知。標「現況」的是看起來怪、但搬的時候要先照舊的行為。
// 對應 src/flow/cards/flow-cards.ts 接起來的模組、src/approval-*.ts、src/flow/cards/flow-delegation.ts。
// 已經有別的測試、這裡不重測的：請示的寫法和版本怎麼比（commit-approval-gate、project-approvals、protect-approver、message-card-approve）、審查退件（flow-v2）、
// 不用先問的設定（commit-waiver、flow-close-waiver）、換流程時步驟怎麼對應（switch-flow）、跳到另一條分支（flow-jump-branch）、技能回報（workflow-skill）、
// 母卡一起結案（card-parents）、外面觸發（flow-trigger）、收掉過期的通知（flow-ask-clear）。
// 用法：node scripts/flow-cards-contract-test.js
import assert from 'node:assert/strict';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';

const A = '預設專案', SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
// 時鐘停住，每次呼叫走 1 毫秒，later() 才會跳，才測得到剛好到期的那一刻
const RealDate = Date; let clock = RealDate.now(); const later = ms => { clock += ms; };
globalThis.Date = class extends RealDate { constructor(...args) { if (args.length) super(...args); else super(clock); } static now() { return clock; } };
const kit = await contractKit('flow-cards', { peopleCheckMs: '1', authFailLimit: '100000' }), { db, person, ai } = kit;
const is = assert.deepEqual;
const call = (...args) => { later(1); return kit.call(...args); }, ok = (...args) => { later(1); return kit.ok(...args); };
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error?.code}`);

// ---------- 把留下來的東西寫成看得懂的字 ----------
const names = new Map([['system', '平台']]);
const plain = text => String(text ?? '').replace(/\b(?:p|ai)_[\w-]{8,}/g, id => names.get(id) ?? id).replace(/\bMAIN-\d+/g, '這張卡').replace(/\bT\d+\b/g, 'T').replace(/([0-9a-f])\1{39}/g, '$1…').replaceAll('\n', ' ／ ');
/** 整個物件裡的代號換成名字 */
const tidy = value => JSON.parse(plain(JSON.stringify(value ?? null)));
const seqOf = async id => (await db.get('SELECT seq FROM cards WHERE proj_no = ?', Number(id.split('-')[1]))).seq;
const seen = { ev: new Map(), log: new Map(), msg: 0 };
/** 這張卡上次之後多了哪些步驟事件：步驟/條件 事件#次數 內容「原因」 誰。內容裡的 to 是另一筆事件時寫成那筆的名稱 */
const events = async id => {
  const seq = await seqOf(id), rows = await db.all('SELECT * FROM card_step_events WHERE card_seq = ? ORDER BY seq', seq), from = seen.ev.get(id) ?? 0;
  seen.ev.set(id, rows.at(-1)?.seq ?? 0);
  const nameOf = number => { const row = rows.find(each => each.seq === number); return row ? `<${row.ev}>` : number; };
  return rows.filter(row => row.seq > from).map(row => {
    const value = (row.ev === 'version' || row.step_id === '_stage' && row.ev !== 'reviseKind' && row.ev !== 'reviseChoice' ? plain(row.value).replace(/"(from|to)":\d+(?=.*"(?:n|step)")/g, '"$1":<card>') : plain(row.value).replace(/"(to|of)":(\d+)/g, (_, key, number) => `"${key}":${nameOf(Number(number))}`)).replace(/"card":\d+/, '"card":<card>').replaceAll('"', '');
    const about = ['qdraft', 'qaRemind'].includes(row.ev) || (row.value ?? '').includes(`"to":${row.round}`) && row.ev !== 'ask'; // 問答的 round 放的是哪一則題目，不是次數
    return `${row.step_id}/${row.condition_id ?? '-'} ${row.ev}${row.round === null ? '' : '#' + (about ? nameOf(row.round) : row.round)}${value ? ' ' + value : ''}${row.reason === null ? '' : `「${plain(row.reason)}」`} by ${names.get(row.by_id) ?? row.by_id}`;
  });
};
/** 這張卡上次之後多了哪些紀錄 */
const logs = async id => {
  const rows = await db.all('SELECT * FROM card_log WHERE card_seq = ? ORDER BY id', await seqOf(id)), from = seen.log.get(id) ?? 0;
  seen.log.set(id, rows.at(-1)?.id ?? 0);
  return rows.filter(row => row.id > from).map(row => `${names.get(row.by_id) ?? row.by_id}（${row.via}）${plain(row.text)}`);
};
/** 上次之後發了哪些訊息：誰→給誰（! 是要他回覆）第一段 */
const sent = async (size = 60) => {
  const rows = await db.all('SELECT * FROM messages WHERE seq > ? ORDER BY seq', seen.msg); if (rows.length) seen.msg = rows.at(-1).seq;
  const to = await db.all('SELECT r.message_id, r.participant_id FROM message_recipients r WHERE r.message_id = ANY(?)', rows.map(row => row.id));
  return rows.map(row => { const asked = JSON.parse(row.reply_from || '[]'); return `${names.get(row.author_id)}→${to.filter(each => each.message_id === row.id).map(({ participant_id: id }) => names.get(id) + (asked.includes(id) ? '!' : '')).toSorted().join('、')} ${plain(row.text).slice(0, size)}`; });
};
const pending = async (who, id) => (await db.all("SELECT m.text FROM notifications n JOIN messages m ON m.id = n.message_id WHERE n.status = 'pending' AND n.recipient_id = ? AND m.text LIKE ? AND m.request_id LIKE 'flow%' ORDER BY m.seq", who.id, `%${id}%`)).map(row => plain(row.text).slice(0, 40));
const TABLES = ['cards', 'card_flows', 'card_steps', 'card_step_events', 'card_log', 'card_sizes', 'card_msgs', 'approvals', 'messages', 'message_recipients', 'notifications'];
/** 每張表現在內容的指紋 */
const snapshot = () => db.get('SELECT ' + TABLES.map(table => `(SELECT md5(string_agg(x::text, '' ORDER BY rowid)) FROM ${table} x) AS ${table}`).join(', '));
/** 被拒絕：代碼要對，而且資料庫一個字都沒動 */
const no = async (code, ...args) => { const before = await snapshot(), answer = await call(...args); assert.equal(said(answer), code, `${args[0]?.name} ${args[1]} ${JSON.stringify(args[3] ?? '')}：${JSON.stringify(answer.body).slice(0, 300)}`); assert.deepEqual(await snapshot(), before, `${args[1]} ${code} 之後資料變了`); return answer.body.error; };
/** 寫到一半斷掉：回 500，什麼都沒留下；修好再做一次要成功 */
const interrupted = async (table, when, ...args) => {
  await db.run("CREATE OR REPLACE FUNCTION test_broken() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'interrupted'; END $$ LANGUAGE plpgsql");
  await db.run(`CREATE TRIGGER broken BEFORE INSERT ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION test_broken()`);
  const { error } = console; console.error = () => {};
  try { const before = await snapshot(); assert.equal((await call(...args)).status, 500, `${args[1]} 要失敗`); assert.deepEqual(await snapshot(), before, `${args[1]} 只寫了一半`); } finally { console.error = error; await db.run(`DROP TRIGGER broken ON ${table}`); }
  return ok(...args);
};
const act = (who, id, path, body = {}) => [who, `/api/cards/${id}/${path}`, 'POST', body];
const refresh = async () => { later(10); await db.run("UPDATE app_settings SET value = value || 'x' WHERE key IN ('people_ver', 'projects_ver')"); };
/** 剛上線過，寫在前面的比較晚；在線才會被平台挑到 */
const online = async (...list) => { for (const [i, each] of list.entries()) await db.run('UPDATE participants SET last_seen_at = ?, standby_at = 0 WHERE id = ?', clock - i, each.id); await refresh(); };
const offline = async (...list) => { for (const each of list) await db.run('UPDATE participants SET last_seen_at = ?, standby_at = 0 WHERE id = ?', clock - 2 * DAY, each.id); await refresh(); };

try {
  const boss = await person('Boss', [A]), lead = await person('Lead', [A]), amy = await person('Amy', [A]), ben = await person('Ben', [A]), cat = await person('Cat', [A]);
  const viewer = await person('Viewer', [A]), out = await person('Out', []);
  const pga = await ai(amy, 'Pga', [A]), pgb = await ai(amy, 'Pgb', [A]), bot = await ai(ben, 'Bot', [A]);
  await db.run("UPDATE participants SET role_key = 'QA', role = 'QA' WHERE id = ?", bot.id); await refresh();
  for (const each of [boss, lead, amy, ben, cat, viewer, out, pga, pgb, bot]) names.set(each.id, each.name);
  await ok(boss, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A] }, { id: viewer.id, readOnlyIn: [A] }] });
  const P = `/api/projects/${A}`; await ok(boss, P + '/flow-v2', 'PUT', { on: true });

  // ---------- 流程和卡片 ----------
  const who = each => ({ kind: 'person', id: each.id }), LEAD = { kind: 'lead' }, PG = { kind: 'role', id: 'PG' }, NO_ASK = { required: false, count: 1, allowAuthor: true, eligibleIds: [] }, MUST_ASK = { ...NO_ASK, required: true };
  /** 步驟：代號小寫、名稱大寫；沒寫誰做就是 Amy */
  const step = (id, dependsOn = [], { pass = [], before = [], trouble, ...more } = {}) => ({ version: 2, id, name: id.toUpperCase(), action: 'custom', scope: 'card', completion: 'manual', skipWhen: 'never', dependsOn, assignee: who(amy), approval: NO_ASK, conditions: { before, pass, ...(trouble ? { trouble } : {}) }, ...more });
  const approve = (id, people, more = {}) => ({ id, type: 'approve', who: people, ...more }), check = (id, ...items) => ({ id, type: 'check', items: items.map(key => (typeof key === 'string' ? { key } : key)) });
  let made = 0, born; // born：剛開好的卡留下的事件、紀錄、通知
  const readFlow = () => ok(boss, P + '/workflow');
  const save = async flows => ok(boss, P + '/workflow', 'PUT', { mode: 'configured', baseRevision: (await readFlow()).revision, repositories: [], flows: flows.map(({ steps, ...more }, i) => ({ name: 'Flow', cardTypes: [], isDefault: i === 0, emergency: false, steps, ...more })) });
  /** 換成這條流程；之後開的卡都走它 */
  const flow = async (...steps) => { const id = 'f' + ++made; await save([{ id, steps }]); return id; };
  const card = async (more = {}, by = boss) => { await sent(); const id = (await ok(by, '/api/cards', 'POST', { project: A, type: '工作', title: 'T' + ++made, requestId: 'r' + made, ownerId: amy.id, status: '待處理', ...more })).cardId; born = [await events(id), await logs(id), await sent()]; return id; };
  const view = async (id, by = boss) => (await ok(by, '/api/cards/' + id)).workflow;
  const stepOf = async (id, stepId, by) => (await view(id, by)).steps.find(each => each.stepId === stepId), condOf = async (id, stepId, condId, by) => (await stepOf(id, stepId, by)).conditions.find(each => each.id === condId);
  /** 每一步現在的狀態，@ 後面是誰在做 */
  const steps = async (id, by) => (await view(id, by)).steps.map(each => `${each.stepId}:${each.status}${each.doer ? '@' + each.doer.name : ''}`).join(' ');
  const done = (by, id, stepId, more = {}) => ok(...act(by, id, 'steps', { stepId, status: 'done', ...more }));
  /** 看板上那一句話（card_flows.state） */
  const state = async id => tidy(JSON.parse((await db.get('SELECT state FROM card_flows WHERE card_seq = ?', await seqOf(id))).state));
  const drain = async id => { await events(id); await logs(id); await sent(); };
  const SHA = letter => letter.repeat(40);

  // ==================== 每一支都一樣的檢查 ====================
  await flow(step('spec', [], { pass: [check('c1', { key: 'written', label: 'Plan' })] }), step('look', ['spec'], { pass: [approve('a1', [who(ben), who(cat)], { mode: 'all', back: { to: 'spec', max: 1 } })] }), step('end', ['look']));
  const base = await card();
  const every = ['steps', 'steps/spec/report', 'steps/look/decide', 'steps/look/transfer', 'steps/spec/choose', 'steps/spec/suggest', 'steps/spec/auto', 'steps/look/judge', 'steps/look/sheet', 'steps/look/protect', 'steps/look/escalation', 'flow-version', 'flow-pause', 'flow-wake', 'flow-jump', 'collection-upgrade-ack', 'steps/spec/assign', 'stage-back', 'revise', 'revise-kind', 'revise-choice'];
  for (const path of every) {
    await no('401 INVALID_TOKEN', ...act(null, base, path)); await no('403 READ_ONLY', ...act(viewer, base, path));
    for (const by of [out]) await no('404 NOT_FOUND', ...act(by, base, path)); await no('404 NOT_FOUND', ...act(boss, 'MAIN-999', path));
  }
  await no('401 INVALID_TOKEN', null, `/api/cards/${base}/size`, 'PUT', {}); await no('403 READ_ONLY', viewer, `/api/cards/${base}/size`, 'PUT', {}); await no('404 NOT_FOUND', out, `/api/cards/${base}/size`, 'PUT', {});
  // 不走流程的卡、關掉新版的專案
  const plainCard = await card({ flowId: null }); is(await view(plainCard), { flowId: null, manual: true, canAttach: true }); is(await view(plainCard, amy), { flowId: null, manual: true, canAttach: false });
  const onPlain = []; for (const path of every.filter(each => each !== 'flow-version')) onPlain.push(`${path} ${said(await call(...act(boss, plainCard, path, { stepId: 'spec', reason: 'x', paused: true, note: 'x', kind: 'text', result: 'approve', choice: 'retry' })))}`); is(onPlain, [
    'steps 409 NO_WORKFLOW',
    'steps/spec/report 409 FLOW_V2_OFF',
    'steps/look/decide 409 FLOW_V2_OFF',
    'steps/look/transfer 409 FLOW_V2_OFF',
    'steps/spec/choose 409 FLOW_V2_OFF',
    'steps/spec/suggest 403 AI_ONLY',
    'steps/spec/auto 409 FLOW_V2_OFF',
    'steps/look/judge 409 FLOW_V2_OFF',
    'steps/look/sheet 409 FLOW_V2_OFF',
    'steps/look/protect 400 INVALID_REQUEST',
    'steps/look/escalation 409 FLOW_V2_OFF',
    'flow-pause 409 FLOW_V2_OFF',
    'flow-wake 409 FLOW_V2_OFF',
    'flow-jump 409 FLOW_V2_OFF',
    'collection-upgrade-ack 409 FLOW_V2_OFF',
    'steps/spec/assign 409 FLOW_V2_OFF',
    'stage-back 409 NO_STAGE',
    'revise 409 NO_STAGE',
    'revise-kind 409 NO_STAGE',
    'revise-choice 409 NO_REVISION'
  ]);
  await ok(...act(boss, plainCard, 'flow-version', { revision: (await readFlow()).revision })); is([await steps(plainCard), await events(plainCard), await logs(plainCard), await sent()], [
    'spec:ready@Amy look:pending@Amy end:pending@Amy',
    [ 'spec/- version {from:1,to:1,fromStepId:spec,range:[spec,look,end]} by Boss', 'spec/doer ask {to:Amy} by 平台' ],
    [ 'Boss（網頁）流程版本 v1 → v1，換流程「已刪除」→「Flow」，從「SPEC」重走' ],
    [ 'Boss→Amy! [通知] 這張卡「SPEC」輪到你做。 ／ 要交 「Plan」 ／ 交齊之後打開這張卡，在流程那一步按「標完成」。 ／ ' ]
  ], '專案負責人可以替它套上流程');
  await ok(boss, P + '/flow-v2', 'PUT', { on: false }); for (const path of ['steps/spec/report', 'flow-pause', 'flow-jump', 'flow-wake', 'collection-upgrade-ack', 'steps/spec/assign']) await no('409 FLOW_V2_OFF', ...act(boss, base, path)); await no('409 FLOW_V2_OFF', boss, `/api/cards/${base}/size`, 'PUT', { size: 'major', touchesDb: true }); await no('409 FLOW_V2_OFF', ...act(boss, base, 'flow-version', { revision: 1 }));
  await ok(boss, P + '/flow-v2', 'PUT', { on: true }); is([await steps(base), await events(base), await sent()], [ 'spec:ready@Amy look:pending@Amy end:pending@Amy', [], [] ]);

  // ==================== 交東西、標完成 ====================
  const report = (by, id, stepId, conditionId, items) => act(by, id, `steps/${stepId}/report`, { conditionId, items }), plan = [{ key: 'written:1', value: ' my plan ' }];
  for (const by of [ben, bot, pga]) await no('403 FORBIDDEN', ...report(by, base, 'spec', 'c1', plan)); // 不是負責人
  for (const [conditionId, items] of [['nope', plan], ['c1', []], ['c1', 'x'], ['c1', [{ key: 'written', value: 'x' }]], ['c1', [{ key: 'written:1', value: ' ' }]], ['c1', [{ key: 'written:1', value: 'x', docIds: 'x' }]], ['c1', [{ key: 'written:1', value: 'x', docIds: ['../x'] }]], ['c1', [{ key: 'written:1', docIds: [1, 2, 3, 4, 5].map(i => 'doc_' + i) }]], ['c1', Array(21).fill(plan[0])]]) await no('400 INVALID_REQUEST', ...report(amy, base, 'spec', conditionId, items));
  await no('404 DOC_NOT_FOUND', ...report(amy, base, 'spec', 'c1', [{ key: 'written:1', docIds: ['doc_nope'] }]));
  await no('400 INVALID_REQUEST', ...report(amy, base, 'nope', 'c1', plan)); await no('400 INVALID_REQUEST', ...report(amy, base, 'look', 'a1', plan));
  const mark = (by, id, stepId, more = {}) => act(by, id, 'steps', { stepId, status: 'done', ...more });
  await no('409 CONDITIONS_PENDING', ...mark(amy, base, 'spec')); await no('409 STEP_NOT_READY', ...mark(amy, base, 'look')); await no('403 FORBIDDEN', ...mark(ben, base, 'spec')); await no('403 FORBIDDEN', ...mark(ben, base, 'look')); await no('403 FORBIDDEN', ...mark(pga, base, 'spec'));
  for (const body of [{}, { stepId: 'nope' }, { stepId: 'spec', status: 'x' }, { stepId: 'spec', status: 'done', sha: 'abc' }, { stepId: 'spec', status: 'skipped', reason: 'x' }, { stepId: 'spec', status: 'skipped', sha: SHA('a') }, { stepId: 'spec', status: 'done', noReview: 1 }, { stepId: 'spec', status: 'done', noReview: true, reason: 'x' }]) await no('400 INVALID_REQUEST', ...act(amy, base, 'steps', body));
  // 先看內容再看權限
  await no('400 INVALID_REQUEST', ...act(ben, base, 'steps', { stepId: 'spec', status: 'x' }));
  await interrupted('card_log', "NEW.text LIKE '%回報%'", ...report(amy, base, 'spec', 'c1', plan));
  await ok(...report(boss, base, 'spec', 'c1', [{ key: 'written:1', value: 'x'.repeat(600) }])); is((await condOf(base, 'spec', 'c1')).reported.map(each => [each.by.name, each.value.length]), [['Amy', 7], ['Boss', 500]], '再交一次是多一筆，不是取代；太長直接截斷');
  is([await events(base), await logs(base), await sent()].map(list => list.map(each => each.replace(/x{99,}/, 'x…'))), [
    [ 'spec/c1 report {ref:written:1,key:written,label:Plan,value:my plan} by Amy', 'spec/c1 report {ref:written:1,key:written,label:Plan,value:x…} by Boss' ],
    [ 'Boss（系統）流程新版已關，改照舊版走', 'Amy（網頁）流程「SPEC」回報 written:1', '平台（系統）狀態 待處理 → 進行中（流程）', 'Boss（網頁）流程「SPEC」回報 written:1' ],
    []
  ]);
  await interrupted('card_log', "NEW.text LIKE '%完成（%'", ...mark(amy, base, 'spec'));
  is([await steps(base), await events(base), await logs(base), await sent(200)], [
    'spec:done@Amy look:review@Amy end:pending@Amy',
    [ 'look/a1 ask {to:Ben} by Amy', 'look/a1 ask {to:Cat} by Amy' ],
    [ 'Amy（API）流程「SPEC」完成（v1）', '平台（系統）狀態 進行中 → 待確認（流程）' ],
    [ 'Amy→Ben! [通知] 這張卡「LOOK」輪到你點頭：打開這張卡，在流程那一步按同意或退回。', 'Amy→Cat! [通知] 這張卡「LOOK」輪到你點頭：打開這張卡，在流程那一步按同意或退回。' ]
  ]);
  // 標過再標一次：照樣寫，時間換新、紀錄多一筆
  const markRow = async (id, stepId) => db.get('SELECT status, revision, reason, sha, by_id, at FROM card_steps WHERE card_seq = ? AND step_id = ?', await seqOf(id), stepId), firstMark = await markRow(base, 'spec');
  await done(lead, base, 'spec'); const secondMark = await markRow(base, 'spec'); assert.deepEqual([secondMark.by_id, secondMark.at > firstMark.at], [lead.id, true]); is([await events(base), await logs(base), await sent()], [ [], [ 'Lead（API）流程「SPEC」完成（v1）' ], [] ]);
  await no('409 STEP_CLOSED', ...report(amy, base, 'spec', 'c1', plan));

  // ==================== 點頭、退回 ====================
  const decide = (by, id, stepId, conditionId, result, more = {}) => act(by, id, `steps/${stepId}/decide`, { conditionId, result, ...more });
  // 只有點頭的步驟不用先標完成；標了也不影響點頭
  await done(amy, base, 'look'); is([await steps(base), await events(base), await logs(base), await sent()], [ 'spec:done@Amy look:review@Amy end:pending@Amy', [], [ 'Amy（API）流程「LOOK」完成（v1）' ], [] ]);
  await no('400 INVALID_REQUEST', ...decide(boss, base, 'look', 'nope', 'approve')); await no('403 HUMAN_ONLY', ...decide(bot, base, 'look', 'a1', 'x')); await no('400 INVALID_REQUEST', ...decide(amy, base, 'look', 'a1', 'x'));
  for (const by of [amy, boss, lead]) { await no('403 NOT_APPROVER', ...decide(by, base, 'look', 'a1', 'approve')); await no('403 NOT_APPROVER', ...decide(by, base, 'look', 'a1', 'reject', { reason: 'x' })); }
  await no('403 NOT_APPROVER', ...decide(ben, base, 'look', 'a1', 'approve', { onBehalf: cat.id })); await no('400 INVALID_REQUEST', ...decide(ben, base, 'look', 'a1', 'reject', { reason: '  ' }));
  await interrupted('card_log', "NEW.text LIKE '%點頭%'", ...decide(ben, base, 'look', 'a1', 'approve', { reason: ' fine ' }));
  is([await events(base), await logs(base), await sent(), await pending(ben, base), await pending(cat, base)], [ [ 'look/a1 approve「fine」 by Ben' ], [ 'Ben（網頁）流程「LOOK」點頭（a1）' ], [], [], [ '[通知] 這張卡「LOOK」輪到你點頭：打開這張卡，在流程那一步按同意或退回。' ] ]);
  // 同一個人再按一次：當成功，什麼都不多寫；按過同意就不能再退回
  const before = await snapshot(); await ok(...decide(ben, base, 'look', 'a1', 'approve')); assert.deepEqual(await snapshot(), before); await no('403 NOT_APPROVER', ...decide(ben, base, 'look', 'a1', 'reject', { reason: 'x' }));
  await interrupted('card_step_events', "NEW.ev = 'back'", ...decide(cat, base, 'look', 'a1', 'reject', { reason: 'Not yet' }));
  is([await steps(base), await events(base), await logs(base), await sent(200)], [
    'spec:ready@Amy look:pending@Amy end:pending@Amy',
    [ 'look/a1 reject#1「Not yet」 by Cat', 'look/- back#1 {to:spec,range:[spec,look,end],from:look}「Not yet」 by Cat', 'spec/doer ask {to:Amy} by 平台' ],
    [ 'Cat（網頁）流程「LOOK」退回到「SPEC」（第 1 次）：Not yet', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [
      'Cat→Amy! [通知] 這張卡 流程「LOOK」退回到「SPEC」（第 1 次）：Not yet ／ 要重做的步驟：SPEC、LOOK、END；之前的點頭作廢、要重簽。',
      'Cat→Amy! [通知] 這張卡「SPEC」輪到你做（退回重做）。 ／ 這是退回重做，原因：「Not yet」 ／ 要交 「Plan」 ／ 交齊之後打開這張卡，在流程那一步按「標完成」。 ／ 交齊、標完成就算做完。 ／ （平台自動發）'
    ]
  ]); is([await pending(amy, base), await pending(ben, base), await pending(cat, base)], [ [ '[通知] 這張卡 流程「LOOK」退回到「SPEC」（第 1 次）：Not ye', '[通知] 這張卡「SPEC」輪到你做（退回重做）。 ／ 這是退回重做，原因：「N' ], [], [ '[通知] 這張卡「LOOK」輪到你點頭：打開這張卡，在流程那一步按同意或退回。' ] ]);
  assert.equal((await markRow(base, 'spec')).status, 'done', '退回不刪標記，只看時間作廢'); await no('409 STEP_NOT_READY', ...mark(amy, base, 'look')); await no('409 CONDITIONS_PENDING', ...mark(amy, base, 'spec'));
  const again = async (id = base) => { await ok(...report(amy, id, 'spec', 'c1', plan)); await done(amy, id, 'spec'); await events(id); await logs(id); await sent(); };
  // 超過上限：不退，找人
  await again(); await ok(...decide(ben, base, 'look', 'a1', 'reject', { reason: 'Still no' })); is([await steps(base), await events(base), await logs(base), await sent()], [
    'spec:done@Amy look:review@Amy end:pending@Amy',
    [ 'look/a1 reject「Still no」 by Ben', 'look/a1 escalate#2「Still no」 by Ben' ],
    [ 'Ben（網頁）流程「LOOK」不同意，退回已到上限 1 次，升級找人：Still no' ],
    [ 'Ben→Boss!、Lead [需確認] 這張卡「LOOK」退回超過上限（1 次），要你決定。 ／ 選項： ／ - 再給一次 ／ - 放行（寫原因） ' ]
  ]); is(await state(base), { column: '待確認', kind: 'overLimit', round: 1, max: 1, reason: 'Still no', stepId: 'look', stepName: 'LOOK', waits: [ 'Boss', 'Lead' ], ownerId: 'Amy' });
  await no('409 CONDITION_NOT_READY', ...decide(ben, base, 'look', 'a1', 'approve'));
  const escalate = (by, id, choice, more = {}) => act(by, id, 'steps/look/escalation', { conditionId: 'a1', choice, ...more });
  for (const by of [amy, ben, bot]) await no('403 FORBIDDEN', ...escalate(by, base, 'release', { reason: 'x' })); await no('400 INVALID_REQUEST', ...escalate(lead, base, 'x')); for (const choice of ['release', 'stop']) await no('400 INVALID_REQUEST', ...escalate(lead, base, choice)); await no('409 NOT_ESCALATED', ...act(lead, base, 'steps/look/escalation', { conditionId: 'x', choice: 'retry' }));
  await ok(...escalate(lead, base, 'retry')); is([await steps(base), await events(base), await logs(base), await sent()], [
    'spec:ready@Amy look:pending@Amy end:pending@Amy',
    [ 'look/a1 retry by Lead', 'look/- back#2 {to:spec,range:[spec,look,end],from:look}「再給一次」 by Lead', 'spec/doer ask {to:Amy} by 平台' ],
    [ 'Lead（網頁）流程「LOOK」升級處理：再給一次', 'Lead（網頁）流程「LOOK」退回到「SPEC」（第 2 次）：再給一次', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Lead→Amy! [通知] 這張卡 流程「LOOK」退回到「SPEC」（第 2 次）：再給一次 ／ 要重做的步驟：SPEC、LOOK、EN', 'Lead→Amy! [通知] 這張卡「SPEC」輪到你做（退回重做）。 ／ 這是退回重做，原因：「再給一次」 ／ 要交 「Plan」 ／ 交' ]
  ]); await no('409 NOT_ESCALATED', ...escalate(lead, base, 'retry'));
  await again(); await ok(...decide(ben, base, 'look', 'a1', 'reject', { reason: 'No again' })); const limit = await condOf(base, 'look', 'a1'); is([limit.state, limit.backCount, limit.back], [ 'escalated', 2, { to: 'spec', max: 2, baseMax: 1 } ]);
  await ok(...escalate(lead, base, 'stop', { reason: 'Give up' })); is([await steps(base), await events(base), await sent(), (await state(base)).kind], [
    'spec:done@Amy look:stuck@Amy end:pending@Amy',
    [ 'look/a1 reject「No again」 by Ben', 'look/a1 escalate#3「No again」 by Ben', 'look/a1 stop「Give up」 by Lead' ],
    [ 'Ben→Boss!、Lead [需確認] 這張卡「LOOK」退回超過上限（2 次），要你決定。 ／ 選項： ／ - 再給一次 ／ - 放行（寫原因） ' ],
    'stopped'
  ]);
  // 整張停掉：每個動作都擋，換流程版本才解得開
  await no('409 STEP_STOPPED', ...mark(amy, base, 'look')); await no('409 CARD_STOPPED', ...mark(amy, base, 'end')); await no('409 CARD_STOPPED', ...report(amy, base, 'spec', 'c1', plan)); await no('409 NOT_ESCALATED', ...escalate(lead, base, 'retry'));
  // 現況：停在哪一步，那一步的點頭還是按得進去（狀態不變，但事件和紀錄都寫了）
  await ok(...decide(ben, base, 'look', 'a1', 'approve')); is([await steps(base), await events(base), await logs(base), await sent()], [
    'spec:done@Amy look:stuck@Amy end:pending@Amy',
    [ 'look/a1 approve by Ben' ],
    [ 'Ben（網頁）流程「LOOK」不同意，退回已到上限 2 次，升級找人：No again', 'Lead（網頁）流程「LOOK」升級處理：整張停掉：Give up', '平台（系統）狀態 待確認 → 受阻（流程）', 'Ben（網頁）流程「LOOK」點頭（a1）' ],
    []
  ]);
  await no('409 STEP_STOPPED', ...mark(boss, base, 'look'));
  await ok(...act(boss, base, 'flow-version', { revision: (await readFlow()).revision })); is([await steps(base), await events(base), await logs(base), await sent()], [
    'spec:ready@Amy look:pending@Amy end:pending@Amy',
    [ 'spec/- version {from:1,to:1,fromStepId:spec,range:[spec,look,end]} by Boss', 'spec/doer ask {to:Amy} by 平台' ],
    [ 'Boss（網頁）流程版本 v1 → v1，從「SPEC」重走', '平台（系統）狀態 受阻 → 進行中（流程）' ],
    [ 'Boss→Amy! [通知] 這張卡「SPEC」輪到你做（退回重做）。 ／ 這是退回重做，原因：「再給一次」 ／ 要交 「Plan」 ／ 交' ]
  ]);
  await again(); await ok(...decide(ben, base, 'look', 'a1', 'reject', { reason: 'Fresh' })); assert.equal((await condOf(base, 'look', 'a1')).backCount, 1, '換版之後次數重新算'); assert.equal(await steps(base), 'spec:ready@Amy look:pending@Amy end:pending@Amy');

  // 兩個人同時按：都算；同一個人同時按兩次：一筆；同時一個同意一個退回：先到的算
  const pair = async (...calls) => { later(1); return (await Promise.all(calls.map(each => kit.call(...each)))).map(said); };
  const ready = async () => { const id = await card(); await again(id); return id; };
  let id = await ready(); assert.deepEqual(await pair(decide(ben, id, 'look', 'a1', 'approve'), decide(cat, id, 'look', 'a1', 'approve')), ['ok', 'ok']); is([await steps(id), (await events(id)).toSorted()], [ 'spec:done@Amy look:done@Amy end:ready@Amy', [ 'end/doer ask {to:Amy} by 平台', 'look/a1 approve by Ben', 'look/a1 approve by Cat' ] ]);
  id = await ready(); assert.deepEqual(await pair(decide(ben, id, 'look', 'a1', 'approve'), decide(ben, id, 'look', 'a1', 'approve')), ['ok', 'ok']); is(await events(id), [ 'look/a1 approve by Ben' ]);
  id = await ready(); const mixed = await pair(decide(ben, id, 'look', 'a1', 'reject', { reason: 'x' }), decide(cat, id, 'look', 'a1', 'reject', { reason: 'y' })); is(mixed.toSorted(), ['409 CONDITION_NOT_READY', 'ok']); assert.equal((await events(id)).filter(each => /reject|back/.test(each)).length, 2, '只退一次');
  id = await card(); assert.deepEqual(await pair(report(amy, id, 'spec', 'c1', plan), report(boss, id, 'spec', 'c1', plan)), ['ok', 'ok']); assert.deepEqual(await pair(mark(amy, id, 'spec'), mark(boss, id, 'spec')), ['ok', 'ok']); assert.equal((await logs(id)).filter(each => /完成（/.test(each)).length, 2, '兩個人都標：兩筆紀錄');

  // 現況：原因寫 @名字·代碼 會多通知那個人
  const code = (await db.get('SELECT code FROM participants WHERE id = ?', lead.id)).code, hide = lines => lines.map(line => line.replaceAll(code, '<代碼>')), told = [];
  for (const reason of [`Ask @Lead·${code}`]) { id = await ready(); await ok(...decide(ben, id, 'look', 'a1', 'reject', { reason })); told.push([hide(await sent(200)).map(line => line.slice(0, 75)), hide(await logs(id))[0]]); } is(told, [
    [
      [
        'Ben→Amy!、Lead [通知] 這張卡 流程「LOOK」退回到「SPEC」（第 1 次）：Ask @Lead·<代碼> ／ 要重做的步驟：SPE',
        'Ben→Amy! [通知] 這張卡「SPEC」輪到你做（退回重做）。 ／ 這是退回重做，原因：「Ask @Lead·<代碼>」 ／ 要交 「Plan」'
      ],
      'Ben（網頁）流程「LOOK」退回到「SPEC」（第 1 次）：Ask @Lead·<代碼>'
    ]
  ]);
  // 帶著 AI Token 的內容一律不收，什麼都不寫
  id = await ready(); await events(id); await logs(id); await sent(); const leak = { reason: `Use ${pga.token}` }; await no('400 SECRET_IN_TEXT', ...decide(ben, id, 'look', 'a1', 'reject', leak)); is([await events(id), await logs(id), await sent()], [[], [], []]);

  // 任一位、幾位；同一步兩關照順序；人不夠
  await flow(step('one', [], { pass: [approve('a1', [who(ben), who(cat)])] }), step('two', ['one'], { pass: [approve('a1', [who(ben), who(cat), who(lead)], { mode: 'count', count: 2 }), approve('a2', [LEAD, { kind: 'requester' }], { back: { to: 'prev', max: 5 } })] }));
  id = await card({}, cat); is([await steps(id), born], [
    'one:review@Amy two:pending@Amy',
    [
      [ 'one/a1 ask {to:Ben} by Cat' ],
      [ 'Cat（網頁）建立卡片（類型：工作）', '平台（系統）狀態 待處理 → 待確認（流程）' ],
      [ 'Cat→Amy [通知] 【預設專案】這張卡 T：建立卡片，負責人 Amy', 'Cat→Ben! [通知] 這張卡「ONE」輪到你點頭：打開這張卡，在流程那一步按同意或退回。' ]
    ]
  ], '開卡的人自己就是能點頭的人：先不通知他');
  is([(await stepOf(id, 'one')).noDoer, await steps(id)], [ true, 'one:review@Amy two:pending@Amy' ]); await ok(...decide(cat, id, 'one', 'a1', 'approve')); is([await steps(id), await events(id), await sent(), await pending(ben, id)], [
    'one:done@Amy two:review@Amy',
    [ 'one/a1 approve by Cat', 'two/a1 ask {to:Ben} by Cat', 'two/a1 ask {to:Lead} by Cat' ],
    [ 'Cat→Ben! [通知] 這張卡「TWO」輪到你點頭：打開這張卡，在流程那一步按同意或退回。', 'Cat→Lead! [通知] 這張卡「TWO」輪到你點頭：打開這張卡，在流程那一步按同意或退回。' ],
    [ '[通知] 這張卡「TWO」輪到你點頭：打開這張卡，在流程那一步按同意或退回。' ]
  ]);
  await no('409 CONDITION_NOT_READY', ...decide(lead, id, 'two', 'a2', 'approve')); await ok(...decide(lead, id, 'two', 'a1', 'approve')); await ok(...decide(ben, id, 'two', 'a1', 'approve')); is([await events(id), await sent()], [
    [
      'two/a1 approve by Lead',
      'two/a1 ask {to:Cat} by Lead',
      'two/a1 approve by Ben',
      'two/a2 ask {to:Boss} by Ben',
      'two/a2 ask {to:Lead} by Ben',
      'two/a2 ask {to:Cat} by Ben'
    ],
    [ 'Lead→Cat! [通知] 這張卡「TWO」輪到你點頭：打開這張卡，在流程那一步按同意或退回。', 'Ben→Boss!、Cat、Lead [通知] 這張卡「TWO」輪到你點頭：打開這張卡，在流程那一步按同意或退回。' ]
  ]); await no('409 CONDITION_NOT_READY', ...decide(cat, id, 'two', 'a1', 'approve')); // 人數夠了
  await ok(...decide(cat, id, 'two', 'a2', 'approve')); is([await steps(id), await logs(id), await sent(), await db.get('SELECT status, verified_by, version FROM cards WHERE seq = ?', await seqOf(id))], [
    'one:done@Amy two:done@Amy',
    [ 'Cat（網頁）流程「ONE」點頭（a1）', 'Lead（網頁）流程「TWO」點頭（a1）', 'Ben（網頁）流程「TWO」點頭（a1）', 'Cat（網頁）流程「TWO」點頭（a2）', '平台（系統）流程走完自動結案', '平台（系統）流程走完，負責人回到 Cat' ],
    [],
    { status: '已完成', verified_by: 'system', version: 6 }
  ]); await no('409 CONDITION_NOT_READY', ...decide(lead, id, 'two', 'a2', 'reject', { reason: 'late' }));

  // ==================== 平台保護 ====================
  const protect = (by, id, choice, more = {}, stepId = 'commit') => act(by, id, `steps/${stepId}/protect`, { choice, ...more }), sha = (by, id, value, stepId = 'commit', conditionId = 'sys') => act(by, id, `steps/${stepId}/report`, { conditionId, items: [{ key: 'sha', value }] });
  const guarded = async (...more) => { await flow(step('dev'), step('commit', ['dev'], { action: 'commit', approval: MUST_ASK, pass: [approve('ok', [who(ben), who(cat)])] }), ...more); };
  await guarded(step('end', ['commit'])); id = await card();
  await no('403 HUMAN_ONLY', ...protect(bot, id, 'approve')); await no('400 INVALID_REQUEST', ...protect(ben, id, 'x')); await no('400 INVALID_REQUEST', ...protect(ben, id, 'approve', {}, 'dev')); await no('409 CONDITION_NOT_READY', ...protect(ben, id, 'approve')); await no('409 CONDITION_NOT_READY', ...protect(ben, id, 'hold', { reason: 'x' })); await no('409 CONDITION_NOT_READY', ...protect(ben, id, 'withdraw'));
  await no('409 STEP_NOT_READY', ...sha(amy, id, SHA('a'))); await done(amy, id, 'dev'); is([await steps(id), await events(id), await logs(id), await sent()], [ 'dev:done@Amy commit:ready@Amy end:pending@Amy', [ 'commit/doer ask {to:Amy} by 平台' ], [ 'Amy（API）流程「DEV」完成（v3）', '平台（系統）狀態 待處理 → 進行中（流程）' ], [] ], '還沒交版本，先不請人同意');
  await no('403 FORBIDDEN', ...sha(ben, id, SHA('a'))); await no('403 FORBIDDEN', ...sha(bot, id, SHA('a'))); for (const items of [[], [{ key: 'sha', value: 'abc' }], [{ key: 'tests', value: SHA('a') }], [{ key: 'sha', value: SHA('a') }, { key: 'sha', value: SHA('b') }]]) await no('400 INVALID_REQUEST', ...act(amy, id, 'steps/commit/report', { conditionId: 'sys', items }));
  await no('409 SHA_REQUIRED', ...protect(ben, id, 'approve')); await no('403 NOT_APPROVER', ...protect(amy, id, 'approve')); await no('403 NOT_APPROVER', ...protect(boss, id, 'approve')); await no('409 APPROVAL_REQUIRED', ...mark(amy, id, 'commit'));
  await interrupted('card_step_events', "NEW.ev = 'report'", ...sha(amy, id, SHA('A').toUpperCase())); is([await events(id), await logs(id), await sent(), await pending(ben, id)], [ [ 'commit/sys report {ref:sha,key:sha,value:a…} by Amy' ], [ 'Amy（網頁）流程「COMMIT」回報 sha aaaaaaa', '平台（系統）狀態 進行中 → 待確認（流程）' ], [], [] ]);
  await no('409 SHA_MISMATCH', ...protect(ben, id, 'approve', { sha: SHA('b') }));
  // 先擋著、解除：能同意的人或專案負責人
  for (const by of [ben, cat, boss, lead]) await no('400 INVALID_REQUEST', ...protect(by, id, 'hold')); await no('403 NOT_APPROVER', ...protect(amy, id, 'hold', { reason: 'x' })); await no('409 CONDITION_NOT_READY', ...protect(ben, id, 'unhold', { reason: 'x' }));
  await ok(...protect(cat, id, 'hold', { reason: 'Wait' })); is([await steps(id), await events(id), await logs(id), await sent(), (await state(id)).kind], [
    'dev:done@Amy commit:stuck@Amy end:pending@Amy',
    [ 'commit/sys hold「Wait」 by Cat' ],
    [ 'Cat（網頁）流程「COMMIT」平台保護：先擋著：Wait', '平台（系統）狀態 待確認 → 受阻（流程）' ],
    [ 'Cat→Amy [通知] 這張卡 流程「COMMIT」平台保護：先擋著：Wait' ],
    'held'
  ]);
  await no('409 CONDITION_NOT_READY', ...protect(ben, id, 'approve')); await no('409 CONDITION_NOT_READY', ...protect(ben, id, 'hold', { reason: 'x' })); await no('409 CONDITION_NOT_READY', ...protect(ben, id, 'back', { reason: 'x' })); await no('409 STEP_HELD', ...mark(amy, id, 'commit')); await no('403 NOT_APPROVER', ...protect(amy, id, 'unhold', { reason: 'x' })); await no('409 CONDITION_NOT_READY', ...act(ben, id, 'steps/commit/transfer', { conditionId: 'sys', toId: lead.id, reason: 'x' }));
  await ok(...protect(lead, id, 'unhold', { reason: 'Go' })); is([await events(id), await sent()], [ [ 'commit/sys unhold「Go」 by Lead' ], [ 'Lead→Amy [通知] 這張卡 流程「COMMIT」平台保護：解除擋著，回到等同意：Go' ] ]);
  // 同意綁版本；換了版本要重按；同一個人按兩次只有一筆
  await ok(...protect(ben, id, 'approve', { reason: 'ok' })); is([await events(id), await logs(id), await sent(200), await pending(cat, id)], [
    [ 'commit/sys approve a…「ok」 by Ben', 'commit/agreed:aaaaaaaaaaaaaaaaaaaaaaaaa ask {to:Amy} by 平台' ],
    [ 'Lead（網頁）流程「COMMIT」平台保護：解除擋著，回到等同意：Go', '平台（系統）狀態 受阻 → 待確認（流程）', 'Ben（網頁）流程「COMMIT」同意 commit aaaaaaa（卡片上按）', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Ben→Amy! [通知] 這張卡「COMMIT」人已按同意版本 a…。 ／ 依序做，缺一項流程就停在這一步：① commit（只提交人同意的那一版）；② 標完成：aigile_step_done（cardId=這張卡, stepId=commit）。 ／ （平台自動發）' ],
    []
  ]); const kept = await snapshot(); await ok(...protect(ben, id, 'approve')); assert.deepEqual(await snapshot(), kept);
  await no('409 CONDITION_NOT_READY', ...protect(cat, id, 'approve')); await no('409 CONDITION_NOT_READY', ...protect(cat, id, 'withdraw')); await no('409 CONDITION_NOT_READY', ...protect(cat, id, 'back', { reason: 'x' })); await no('403 FORBIDDEN', ...sha(amy, id, SHA('b')));
  await interrupted('card_log', "NEW.text LIKE '%撤回同意%'", ...protect(ben, id, 'withdraw')); is([await steps(id), await events(id), await logs(id), await sent(), (await condOf(id, 'commit', 'sys')).approval.have], [
    'dev:done@Amy commit:ready@Amy end:pending@Amy',
    [ 'commit/sys withdraw a… by Ben' ],
    [ 'Ben（網頁）流程「COMMIT」撤回同意 commit aaaaaaa', '平台（系統）狀態 進行中 → 待確認（流程）' ],
    [ 'Ben→Amy [通知] 這張卡 流程「COMMIT」撤回同意 commit aaaaaaa：先不要 commit，重新有人同意才能做。' ],
    0
  ]); await no('409 CONDITION_NOT_READY', ...protect(ben, id, 'withdraw'));
  await ok(...sha(amy, id, SHA('b'))); await ok(...protect(ben, id, 'approve', { sha: SHA('b') })); is([await events(id), await sent(200)], [
    [ 'commit/sys report {ref:sha,key:sha,value:b…} by Amy', 'commit/sys approve b… by Ben', 'commit/agreed:bbbbbbbbbbbbbbbbbbbbbbbbb ask {to:Amy} by 平台' ],
    [ 'Ben→Amy! [通知] 這張卡「COMMIT」人已按同意版本 b…。 ／ 依序做，缺一項流程就停在這一步：① commit（只提交人同意的那一版）；② 標完成：aigile_step_done（cardId=這張卡, stepId=commit）。 ／ （平台自動發）' ]
  ]); await no('409 CONDITION_NOT_READY', ...protect(cat, id, 'hold', { reason: 'x' }));
  await done(amy, id, 'commit', { sha: SHA('b') }); is([await steps(id), await events(id), await sent()], [ 'dev:done@Amy commit:done@Amy end:ready@Amy', [ 'end/doer ask {to:Amy} by 平台' ], [] ]); await no('409 CONDITION_NOT_READY', ...protect(ben, id, 'withdraw')); await no('409 CONDITION_NOT_READY', ...protect(cat, id, 'approve'));
  // 退回一步、停掉
  id = await card(); await done(amy, id, 'dev'); await ok(...sha(amy, id, SHA('a'))); await events(id); await sent(); await interrupted('card_step_events', "NEW.ev = 'back'", ...protect(boss, id, 'back', { reason: 'Redo' })); is([await steps(id), await events(id), await sent()], [
    'dev:ready@Amy commit:pending@Amy end:pending@Amy',
    [ 'commit/sys reject#1「Redo」 by Boss', 'commit/- back#1 {to:dev,range:[dev,commit,end],from:commit}「Redo」 by Boss', 'dev/doer ask {to:Amy} by 平台' ],
    [ 'Boss→Amy! [通知] 這張卡 流程「COMMIT」退回到「DEV」（第 1 次）：Redo ／ 要重做的步驟：DEV、COMMIT、', 'Boss→Amy! [通知] 這張卡「DEV」輪到你做（退回重做）。 ／ 這是退回重做，原因：「Redo」 ／ 做完打開這張卡，在流程那一步' ]
  ]);
  await done(amy, id, 'dev'); assert.equal((await condOf(id, 'commit', 'sys')).sha, undefined, '退回之後版本要重交'); await events(id); await sent(); await ok(...protect(ben, id, 'stop', { reason: 'Never' })); is([await steps(id), await events(id), await sent()], [ 'dev:done@Amy commit:stuck@Amy end:pending@Amy', [ 'commit/sys stop「Never」 by Ben' ], [ 'Ben→Amy [通知] 這張卡 流程「COMMIT」平台保護：整張停掉：Never' ] ]); await no('409 CONDITION_NOT_READY', ...protect(ben, id, 'approve')); await no('409 STEP_STOPPED', ...mark(amy, id, 'commit')); await no('409 CARD_STOPPED', ...mark(amy, id, 'end'));
  // 兩個能同意的人同時按：只要一位，後到的人被擋
  id = await card(); await done(amy, id, 'dev'); await ok(...sha(amy, id, SHA('a'))); await events(id); assert.deepEqual((await pair(protect(ben, id, 'approve'), protect(cat, id, 'approve'))).toSorted(), ['409 CONDITION_NOT_READY', 'ok']); assert.equal((await events(id)).filter(each => / approve /.test(each)).length, 1);
  id = await card(); await done(amy, id, 'dev'); await ok(...sha(amy, id, SHA('a'))); await events(id); assert.deepEqual(await pair(protect(ben, id, 'approve'), protect(ben, id, 'approve')), ['ok', 'ok']); assert.equal((await events(id)).filter(each => / approve /.test(each)).length, 1);

  // ==================== 在訊息上同意 ====================
  const ask = async (id, text, by = amy) => { const { messageId } = await ok(by, '/api/messages', 'POST', { project: A, cardId: id, text: `[需確認] ${id} ready\n${text}`, requestId: 'q' + ++made, recipientIds: [ben.id] }); return messageId; };
  const reply = async (by, messageId, text) => ok(by, '/api/messages', 'POST', { project: A, text: '[回覆] ' + text, replyToMessageId: messageId, requestId: 'q' + ++made }), noteOf = answer => JSON.parse(plain(JSON.stringify(answer.flowNote ?? null)));
  const votes = async messageId => (await db.all('SELECT action, target, participant_id, repo FROM approvals WHERE message_id = ? ORDER BY rowid', messageId)).map(row => `${row.action} ${row.repo || '-'} ${/^[0-9a-f]{40}$/.test(row.target) ? row.target[0] : '<reply>'} ${names.get(row.participant_id)}`);
  id = await card(); let message = await ask(id, `請同意 commit：${SHA('a')}`, pga); is([noteOf(await reply(ben, message, `同意 commit：${SHA('a')}`)), await votes(message)], [
    { notCounted: [ { cardId: '這張卡', stepId: 'commit', stepName: 'COMMIT', link: '/#card/這張卡?step=commit', reason: 'early', text: '還沒輪到這一步：前面做完再按才算' } ] },
    [ 'early commit <reply> Ben' ]
  ], '還沒輪到');
  await done(amy, id, 'dev'); await ok(...sha(amy, id, SHA('a'))); await events(id); await sent(); await logs(id); is([noteOf(await reply(ben, message, '同意照辦')), await votes(message)], [
    { notCounted: [ { cardId: '這張卡', stepId: null, stepName: '', link: '/#card/這張卡', reason: 'noMatchingStep', text: '目前沒有能用這則訊息同意的步驟，請查看卡片流程' } ] },
    [ 'early commit <reply> Ben', 'typedOk - <reply> Ben' ]
  ], '打字的不算'); is(noteOf(await reply(lead, message, `同意 commit：${SHA('a')}`)), { notCounted: [ { cardId: '這張卡', stepId: 'commit', stepName: 'COMMIT', link: '/#card/這張卡?step=commit', reason: 'notApprover', text: '你不在這一步能同意的人裡' } ] }, '不能同意的人'); is([await reply(bot, message, `同意 commit：${SHA('a')}`).then(noteOf), await votes(message)], [ null, [ 'early commit <reply> Ben', 'typedOk - <reply> Ben', 'commit - a Lead' ] ], 'AI 不算');
  is([await events(id), await logs(id)], [ [], [] ]); is([noteOf(await reply(ben, message, `同意 commit：${SHA('a')}`)), await votes(message), await steps(id), await events(id), await logs(id), await sent(90)], [
    { recorded: [ { cardId: '這張卡', stepId: 'commit', stepName: 'COMMIT', link: '/#card/這張卡?step=commit' } ] },
    [ 'early commit <reply> Ben', 'typedOk - <reply> Ben', 'commit - a Lead', 'commit - a Ben' ],
    'dev:done@Amy commit:ready@Amy end:pending@Amy',
    [ 'commit/agreed:aaaaaaaaaaaaaaaaaaaaaaaaa ask {to:Amy} by 平台' ],
    [ '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [
      'Ben→Pga! [回覆] 同意照辦',
      'Lead→Pga! [回覆] 同意 commit：a…',
      'Bot→Pga! [回覆] 同意 commit：a…',
      'Ben→Pga! [回覆] 同意 commit：a…',
      'Ben→Amy! [通知] 這張卡「COMMIT」人已按同意版本 a…。 ／ 依序做，缺一項流程就停在這一步：① commit（只提交人同意的那一版）；② 標完成：aigile_step_done（'
    ]
  ]);
  is((await ok(boss, '/api/messages/' + message)).approvals.map(each => JSON.parse(plain(JSON.stringify(each)))), [
    {
      action: 'commit',
      sha: 'a…',
      have: 1,
      need: 1,
      done: true,
      by: [ { participantId: 'Ben', name: 'Ben' } ],
      notCounted: [ { participantId: 'Lead', name: 'Lead' } ],
      missing: [],
      card: { cardId: '這張卡', stepName: 'COMMIT' }
    }
  ]); await ok(...protect(ben, id, 'withdraw')); is([await votes(message), await events(id), (await condOf(id, 'commit', 'sys')).approval.have], [ [ 'early commit <reply> Ben', 'typedOk - <reply> Ben', 'commit - a Lead' ], [ 'commit/sys withdraw a… by Ben' ], 0 ], '卡上撤回，訊息上的同意一起撤');
  // 現況：撤回之後同一版再同意，不會再通知做的人
  await sent(); await ok(...protect(ben, id, 'approve')); is([await events(id), await sent()], [ [ 'commit/sys approve a… by Ben' ], [] ]); await ok(...protect(ben, id, 'withdraw')); await events(id); await sent();
  // 提交跟推、部署一樣比版本：卡上交的是 a，同意 b 不算；重新請示 a 才算
  const other = await ask(id, `請同意 commit：${SHA('b')}`, pga); is(noteOf(await reply(ben, other, `同意 commit：${SHA('b')}`)), { notCounted: [ { cardId: '這張卡', stepId: 'commit', stepName: 'COMMIT', link: '/#card/這張卡?step=commit', reason: 'version', text: '版本對不上：請示的版本跟卡上這一步的不一樣' } ] }); is([(await condOf(id, 'commit', 'sys')).approval.have, (await condOf(id, 'commit', 'sys')).approval.done], [0, false]); is(noteOf(await reply(cat, other, `同意 push：${SHA('b')}`)), null, '沒請的動作');
  const right = await ask(id, `請同意 commit：${SHA('a')}`, pga); await reply(ben, right, `同意 commit：${SHA('a')}`); is([(await condOf(id, 'commit', 'sys')).approval.have, (await condOf(id, 'commit', 'sys')).approval.done], [1, true]); await events(id);
  // 一般的點頭：那張卡只有一關在等你時，回「同意照辦」就替你按
  await flow(step('spec'), step('l1', ['spec'], { pass: [approve('a1', [who(ben)])] }), step('l2', ['spec'], { pass: [approve('a1', [who(ben), who(cat)])] })); id = await card(); message = await ask(id, 'ok?'); is(noteOf(await reply(ben, message, '同意照辦')), { notCounted: [ { cardId: '這張卡', stepId: null, stepName: '', link: '/#card/這張卡', reason: 'noMatchingStep', text: '目前沒有能用這則訊息同意的步驟，請查看卡片流程' } ] }, '兩關都還沒輪到'); await done(amy, id, 'spec'); await events(id); await logs(id); is([noteOf(await reply(ben, message, '同意照辦')), await events(id)], [
    { notCounted: [ { cardId: '這張卡', stepId: null, stepName: 'L1、L2', link: '/#card/這張卡', reason: 'two', text: '這張卡同時有兩關在等你，分不出是哪一關：請到卡片上按' } ] },
    []
  ], '兩關都在等');
  await interrupted('card_log', "NEW.text LIKE '%則訊息按%'", cat, '/api/messages', 'POST', { project: A, text: '[回覆] 同意照辦。thanks', replyToMessageId: message, requestId: 'same-ok' }); is([(await events(id)).map(each => each.replace(/messageId:\w+/, 'messageId:…')), (await logs(id)).map(each => each.replace(/第 \d+ 則/, '第 N 則')), await steps(id)], [ [ 'l2/a1 approve {via:message,messageId:…} by Cat' ], [ 'Cat（網頁）流程「L2」點頭（a1，從第 N 則訊息按）' ], 'spec:done@Amy l1:review@Amy l2:done@Amy' ]); is([noteOf(await reply(ben, message, '同意照辦')), await steps(id)], [
    { counted: [ { cardId: '這張卡', stepId: 'l1', stepName: 'L1', link: '/#card/這張卡?step=l1' } ] },
    'spec:done@Amy l1:done@Amy l2:done@Amy'
  ]); is(noteOf(await reply(ben, message, '同意照辦')), { notCounted: [ { cardId: '這張卡', stepId: null, stepName: '', link: '/#card/這張卡', reason: 'noMatchingStep', text: '目前沒有能用這則訊息同意的步驟，請查看卡片流程' } ] }, '沒有在等的');

  // ==================== 檢查項目、審核單 ====================
  const judge = (by, id, conditionId, result, more = {}) => act(by, id, 'steps/qa/judge', { conditionId, result, ...more }), sheet = (by, id, result, more = {}) => act(by, id, 'steps/qa/sheet', { result, ...more });
  const item = (id, mode, more = {}) => ({ id, type: 'judge', text: 'Check ' + id, judge: { mode, ...more } });
  await online(pga, pgb, bot);
  await flow(step('dev'), step('qa', ['dev'], { pass: [check('c', 'tests'), item('j1', 'human', { human: [who(ben)] }), item('j2', 'aiThenHuman', { ai: [who(bot)], human: [who(ben)] }), item('j3', 'self'), approve('ok', [who(ben)], { back: { to: 'dev', max: 2 } })] })); id = await card();
  await no('409 CONDITION_NOT_READY', ...judge(ben, id, 'j1', 'pass')); await no('409 CONDITION_NOT_READY', ...sheet(ben, id, 'approve')); await done(amy, id, 'dev'); await ok(...report(amy, id, 'qa', 'c', [{ key: 'tests', value: '9/9' }])); await no('400 INVALID_REQUEST', ...judge(ben, id, 'ok', 'pass')); await no('400 INVALID_REQUEST', ...judge(ben, id, 'j1', 'x'));
  await no('409 CONDITION_NOT_READY', ...judge(ben, id, 'j1', 'pass')); await no('403 NOT_JUDGE', ...judge(ben, id, 'j3', 'pass')); await no('400 INVALID_REQUEST', ...judge(amy, id, 'j3', 'fail', { reason: 'x' })); await events(id); await sent();
  await ok(...judge(amy, id, 'j3', 'pass')); await no('409 CONDITION_NOT_READY', ...judge(amy, id, 'j3', 'pass')); await done(amy, id, 'qa'); is([await steps(id), (await events(id)).map(each => each.replace(/requestId:\w+/, 'requestId:…')), await logs(id), await sent(120)], [
    'dev:done@Amy qa:review@Amy',
    [ 'qa/j3 judge {stage:self,result:pass} by Amy', 'qa/j1 ask {to:Ben} by Amy', 'qa/j2 judgeDispatch {to:Bot,reason:online,requestId:…} by 平台' ],
    [
      'Amy（API）流程「DEV」完成（v5）',
      '平台（系統）狀態 待處理 → 進行中（流程）',
      'Amy（網頁）流程「QA」回報 tests',
      'Amy（網頁）流程「QA」檢查項目（j3）自己確認：符合',
      'Amy（API）流程「QA」完成（v5）',
      '平台（系統）狀態 進行中 → 待確認（流程）',
      '平台（系統）流程「QA」檢查項目（j2）請Bot判'
    ],
    [ 'Amy→Ben! [通知] 這張卡「QA」輪到你勾檢查項目：打開這張卡，在流程那一步勾。', 'Amy→Bot! [通知] 這張卡 流程「QA」檢查項目（j2）請Bot判。 ／ 輪到你判檢查項目：用 aigile_step_decide 回報（conditionId=j2，理由必填）。' ]
  ]);
  await no('403 NOT_JUDGE', ...judge(ben, id, 'j2', 'pass')); await no('403 NOT_JUDGE', ...judge(pga, id, 'j2', 'pass', { reason: 'x' })); await no('400 REASON_REQUIRED', ...judge(bot, id, 'j2', 'pass')); await no('403 NOT_JUDGE', ...judge(amy, id, 'j1', 'pass')); await no('400 REASON_REQUIRED', ...judge(ben, id, 'j1', 'fail')); await no('403 NOT_JUDGE', ...judge(cat, id, 'j2', 'pass', { managerOverride: true, reason: 'x' })); await no('403 NOT_JUDGE', ...judge(boss, id, 'j1', 'pass', { managerOverride: true, reason: 'x' })); await no('400 REASON_REQUIRED', ...judge(boss, id, 'j2', 'pass', { managerOverride: true }));
  await no('409 CONDITION_NOT_READY', ...sheet(ben, id, 'approve')); await interrupted('card_step_events', "NEW.ev = 'judge'", ...judge(bot, id, 'j2', 'fail', { reason: 'Bad' })); is([await events(id), await logs(id), await sent(), await pending(bot, id), await pending(ben, id)], [
    [ 'qa/j2 judge {stage:ai,result:fail}「Bad」 by Bot', 'qa/j2 ask {to:Ben} by Bot' ],
    [ 'Bot（API）流程「QA」檢查項目（j2）AI 判：不符合：Bad' ],
    [ 'Bot→Ben! [通知] 這張卡「QA」輪到你勾檢查項目：打開這張卡，在流程那一步勾。' ],
    [],
    [ '[通知] 這張卡「QA」輪到你勾檢查項目：打開這張卡，在流程那一步勾。', '[通知] 這張卡「QA」輪到你勾檢查項目：打開這張卡，在流程那一步勾。' ]
  ]);
  await no('403 HUMAN_ONLY', ...sheet(bot, id, 'approve')); await no('403 NOT_APPROVER', ...sheet(amy, id, 'approve')); await no('400 INVALID_REQUEST', ...sheet(ben, id, 'x')); await no('400 INVALID_REQUEST', ...sheet(ben, id, 'approve', { checks: 'x' })); await no('400 INVALID_REQUEST', ...sheet(ben, id, 'approve', { checks: [{ conditionId: 'j3', result: 'pass' }] })); await no('400 INVALID_REQUEST', ...sheet(ben, id, 'approve', { checks: [{ conditionId: 'j1', result: 'pass' }, { conditionId: 'j1', result: 'pass' }] }));
  await no('409 CHECKS_UNFINISHED', ...sheet(ben, id, 'approve')); await no('409 CHECKS_UNFINISHED', ...sheet(ben, id, 'approve', { checks: [{ conditionId: 'j1', result: 'pass' }] })); await no('400 REASON_REQUIRED', ...sheet(ben, id, 'approve', { checks: [{ conditionId: 'j1', result: 'pass' }, { conditionId: 'j2', result: 'pass' }] })); await no('400 INVALID_REQUEST', ...sheet(ben, id, 'reject'));
  const both = more => ({ checks: [{ conditionId: 'j1', result: 'pass' }, { conditionId: 'j2', result: 'pass', reason: 'It is fine' }], ...more });
  await interrupted('card_step_events', "NEW.ev = 'approve'", ...sheet(ben, id, 'approve', both())); is([await steps(id), await events(id), await logs(id), await sent()], [
    'dev:done@Amy qa:done@Amy',
    [ 'qa/j1 judge {stage:human,result:pass} by Ben', 'qa/j2 judge {stage:human,result:pass,overrode:true}「It is fine」 by Ben', 'qa/ok approve by Ben' ],
    [ 'Ben（網頁）流程「QA」檢查項目（j1）人勾：符合', 'Ben（網頁）流程「QA」檢查項目（j2）人勾：符合（推翻 AI）：It is fine', 'Ben（網頁）流程「QA」點頭（ok）', '平台（系統）流程走完自動結案', '平台（系統）流程走完，負責人回到 Boss' ],
    []
  ]); await no('403 NOT_APPROVER', ...sheet(ben, id, 'approve', both()));
  // 退回的審核單只算一次；兩個人同時判同一條只有一筆
  const toQa = async () => { const id = await card(); await done(amy, id, 'dev'); await ok(...report(amy, id, 'qa', 'c', [{ key: 'tests', value: '9/9' }])); await ok(...judge(amy, id, 'j3', 'pass')); await done(amy, id, 'qa'); await events(id); await logs(id); await sent(); return id; };
  id = await toQa(); assert.deepEqual((await pair(judge(bot, id, 'j2', 'pass', { reason: 'a' }), judge(bot, id, 'j2', 'fail', { reason: 'b' }))).toSorted(), ['403 NOT_JUDGE', 'ok']); await events(id); await logs(id); await sent();
  await interrupted('card_step_events', "NEW.ev = 'back'", ...sheet(ben, id, 'reject', { reason: 'Redo', checks: [{ conditionId: 'j1', result: 'fail' }] })); is([await steps(id), await events(id), await logs(id), await sent()], [
    'dev:ready@Amy qa:pending@Amy',
    [
      'qa/j1 judge {stage:human,result:fail}「Redo」 by Ben',
      'qa/ok reject#1「Redo」 by Ben',
      'qa/- back#1 {to:dev,range:[dev,qa],from:qa}「Redo」 by Ben',
      'dev/doer ask {to:Amy} by 平台'
    ],
    [ 'Ben（網頁）流程「QA」檢查項目（j1）人勾：不符合：Redo', 'Ben（網頁）流程「QA」退回到「DEV」（第 1 次）：Redo', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Ben→Amy! [通知] 這張卡 流程「QA」退回到「DEV」（第 1 次）：Redo ／ 要重做的步驟：DEV、QA；之前的點頭作廢、', 'Ben→Amy! [通知] 這張卡「DEV」輪到你做（退回重做）。 ／ 這是退回重做，原因：「Redo」 ／ 做完打開這張卡，在流程那一步' ]
  ]);
  // 負責人直接判；不符合照這一步的設定退回
  id = await toQa(); await ok(...judge(lead, id, 'j2', 'fail', { managerOverride: true, reason: 'Broken' })); is([await steps(id), await events(id), await logs(id), await sent()], [
    'dev:ready@Amy qa:pending@Amy',
    [
      'qa/j2 judge {stage:human,result:fail}「Broken」 by Lead',
      'qa/j2 reject#1「Broken」 by Lead',
      'qa/- back#1 {to:dev,range:[dev,qa],from:qa}「Broken」 by Lead',
      'dev/doer ask {to:Amy} by 平台'
    ],
    [ 'Lead（網頁）流程「QA」檢查項目（j2）負責人退回：不符合：Broken', 'Lead（網頁）流程「QA」退回到「DEV」（第 1 次）：Broken', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Lead→Amy! [通知] 這張卡 流程「QA」退回到「DEV」（第 1 次）：Broken ／ 要重做的步驟：DEV、QA；之前的點頭作', 'Lead→Amy! [通知] 這張卡「DEV」輪到你做（退回重做）。 ／ 這是退回重做，原因：「Broken」 ／ 做完打開這張卡，在流程那' ]
  ]);

  // ==================== 決策點 ====================
  const choose = (by, id, optionId, more = {}) => act(by, id, 'steps/ask/choose', { optionId, ...more }), suggest = (by, id, more = {}) => act(by, id, 'steps/ask/suggest', more);
  const question = (more = {}, after = []) => step('ask', after, { kind: 'decision', decision: { options: [{ id: 'x', label: 'Left' }, { id: 'y', label: 'Right' }], who: [who(ben), who(cat)], ...more } }), via = (id, option, more = {}) => step(id, ['ask'], { via: { ask: [option] }, ...more });
  await flow(step('spec'), question({ suggest: who(bot) }, ['spec']), via('left', 'x'), via('right', 'y'), step('end', ['left', 'right'])); id = await card();
  await no('409 CONDITION_NOT_READY', ...choose(ben, id, 'x')); await no('409 CONDITION_NOT_READY', ...suggest(bot, id, { optionId: 'x', reason: 'x' })); await done(amy, id, 'spec'); is([await steps(id), await events(id), await sent(200)], [
    'spec:done@Amy ask:ready left:pending@Amy right:pending@Amy end:pending@Amy',
    [ 'ask/choose ask {to:Ben} by Amy', 'ask/choose ask {to:Cat} by Amy', 'ask/suggest ask {to:Bot} by Amy' ],
    [ 'Amy→Ben!、Cat [通知] 這張卡「ASK」輪到你選：打開這張卡，在流程那一題選答案。', 'Amy→Bot! [通知] 這張卡「ASK」請你先建議選哪個：用 aigile_card_get 看這張卡，再用 aigile_step_decide 回（optionId、理由必填），人按了才算。' ]
  ]);
  await no('400 INVALID_REQUEST', ...act(ben, id, 'steps/spec/choose', { optionId: 'x' })); await no('400 INVALID_REQUEST', ...choose(ben, id, 'z')); await no('403 HUMAN_ONLY', ...choose(bot, id, 'x')); await no('403 NOT_CHOOSER', ...choose(amy, id, 'x')); await no('403 NOT_CHOOSER', ...choose(ben, id, 'x', { onBehalf: cat.id })); await no('400 INVALID_REQUEST', ...choose(boss, id, 'x')); await no('409 NOT_MARKABLE', ...mark(boss, id, 'ask')); await no('409 STEP_NOT_READY', ...mark(amy, id, 'left'));
  await no('403 AI_ONLY', ...suggest(ben, id, { optionId: 'x' })); await no('403 NOT_SUGGESTER', ...suggest(pga, id, { optionId: 'x', reason: 'x' })); await no('400 INVALID_REQUEST', ...suggest(bot, id, { optionId: 'z', reason: 'x' })); await no('400 INVALID_REQUEST', ...suggest(bot, id, { optionId: 'x' })); await no('400 INVALID_REQUEST', ...suggest(bot, id, { decline: true, reason: 'x' }));
  await ok(...suggest(bot, id, { optionId: 'x', reason: 'Simpler' })); await ok(...suggest(bot, id, { optionId: 'y', reason: 'Changed my mind' })); is([await events(id), await logs(id), await sent(), (await stepOf(id, 'ask')).decision.suggestion.label], [
    [ 'ask/- suggest {optionId:x,label:Left}「Simpler」 by Bot', 'ask/- suggest {optionId:y,label:Right}「Changed my mind」 by Bot' ],
    [ 'Amy（API）流程「SPEC」完成（v6）', '平台（系統）狀態 待處理 → 待確認（流程）', 'Bot（API）流程「ASK」建議選「Left」：Simpler', 'Bot（API）流程「ASK」建議選「Right」：Changed my mind' ],
    [],
    'Right'
  ], '可以重複建議，看最後一次');
  await ok(...choose(ben, id, 'x')); is([await steps(id), await events(id), await logs(id), await sent(), await pending(cat, id), await pending(bot, id)], [
    'spec:done@Amy ask:done left:ready@Amy right:notRun end:pending@Amy',
    [ 'ask/- choose {optionId:x,label:Left,suggested:Right} by Ben', 'left/doer ask {to:Amy} by 平台' ],
    [ 'Ben（網頁）流程「ASK」選「Left」；AI 建議「Right」', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Ben→Amy! [通知] 這張卡「LEFT」輪到你做。 ／ 做完打開這張卡，在流程那一步按「標完成」。 ／ 交齊、標完成就算做完。 ／ ' ],
    [],
    []
  ]); await no('409 CONDITION_NOT_READY', ...suggest(bot, id, { optionId: 'x', reason: 'x' })); await no('409 STEP_NOT_READY', ...mark(amy, id, 'right'));
  await no('400 INVALID_REQUEST', ...choose(ben, id, 'y')); await no('400 INVALID_REQUEST', ...choose(ben, id, 'x')); await no('409 SAME_CHOICE', ...choose(ben, id, 'x', { reason: 'x' }));
  await done(amy, id, 'left'); await events(id); await logs(id); await sent(); await ok(...choose(lead, id, 'y', { reason: 'Wrong way' })); is([await steps(id), await events(id), await logs(id), await sent()], [
    'spec:done@Amy ask:done left:notRun right:ready@Amy end:pending@Amy',
    [
      'ask/- choose {optionId:y,label:Right,proxy:true,suggested:Right,was:Left}「Wrong way」 by Lead',
      'ask/- back {to:ask,tos:[],range:[left,right,end],from:ask,why:rechoose}「Wrong way」 by Lead',
      'right/doer ask {to:Amy} by 平台'
    ],
    [ 'Lead（網頁）流程「ASK」改選「Right」（原本「Left」），後面重來（專案負責人代選）；AI 建議「Right」：Wrong way' ],
    [ 'Lead→Amy! [通知] 這張卡 流程「ASK」改選「Right」（原本「Left」），後面重來（專案負責人代選）；AI 建議「Righ', 'Lead→Amy! [通知] 這張卡「RIGHT」輪到你做。 ／ 做完打開這張卡，在流程那一步按「標完成」。 ／ 交齊、標完成就算做完。 ／' ]
  ]);
  // 同時選：先到的算
  id = await card(); await done(amy, id, 'spec'); await events(id); assert.deepEqual((await pair(choose(ben, id, 'x'), choose(cat, id, 'y'))).toSorted(), ['400 INVALID_REQUEST', 'ok']); assert.equal((await events(id)).filter(each => / choose /.test(each)).length, 1);
  // AI 直接選：輪到叫 AI、說不確定、時間到、叫不醒
  await flow(question({ ai: { who: who(bot), waitMin: 10 } }), via('left', 'x'), step('end', ['left'])); id = await card(); is([await view(id).then(each => each.flowV2.state.waits.map(({ name }) => name)), born], [
    [ 'Bot' ],
    [
      [ 'ask/aichoose ask {to:Bot} by Boss' ],
      [ 'Boss（網頁）建立卡片（類型：工作）', '平台（系統）狀態 待處理 → 待確認（流程）' ],
      [ 'Boss→Amy [通知] 【預設專案】這張卡 T：建立卡片，負責人 Amy', 'Boss→Bot! [通知] 這張卡「ASK」這個決策點設定由你直接選：用 aigile_card_get 看這張卡，再用 aigile_s' ]
    ]
  ]);
  await no('403 NOT_CHOOSER', ...choose(pga, id, 'x', { reason: 'x' })); await no('400 INVALID_REQUEST', ...choose(bot, id, 'x')); await no('403 NOT_CHOOSER', ...suggest(pga, id, { decline: true, reason: 'x' })); await no('400 INVALID_REQUEST', ...suggest(bot, id, { decline: true }));
  await ok(...suggest(bot, id, { optionId: 'x', reason: 'Obvious' })); is([await steps(id), await events(id), await logs(id), await sent(150)], [
    'ask:done left:ready@Amy end:pending@Amy',
    [ 'ask/- choose {optionId:x,label:Left,ai:true}「Obvious」 by Bot', 'left/doer ask {to:Amy} by 平台' ],
    [ 'Bot（API）流程「ASK」由 AI 直接選「Left」：Obvious：Obvious', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Bot→Amy [通知] 這張卡「ASK」由 Bot（AI）選「Left」：Obvious ／ 人可以在卡片上改選（要寫原因）。', 'Bot→Amy! [通知] 這張卡「LEFT」輪到你做。 ／ 做完打開這張卡，在流程那一步按「標完成」。 ／ 交齊、標完成就算做完。 ／ （平台自動發）' ]
  ]); await no('403 NOT_CHOOSER', ...choose(bot, id, 'y', { reason: 'x' })); await ok(...choose(ben, id, 'y', { reason: 'No' })); is([await steps(id), (await events(id))[0], (await state(id)).kind], [ 'ask:done left:notRun end:notRun', 'ask/- choose {optionId:y,label:Right,was:Left,aiWas:{by:Bot,reason:Obvious}}「No」 by Ben', 'done' ], '人改選到直接結束');
  id = await card(); await ok(...suggest(bot, id, { decline: true, reason: 'Unsure' })); is([await events(id), await logs(id), await sent(120)], [
    [ 'ask/- decline「Unsure」 by Bot', 'ask/choose ask {to:Ben} by Bot', 'ask/choose ask {to:Cat} by Bot' ],
    [ 'Bot（API）流程「ASK」AI 沒有選，交給人選：Unsure' ],
    [ 'Bot→Ben!、Cat [通知] 這張卡「ASK」AI 沒選（AI 說不確定），輪到你選：打開這張卡，在流程那一題選答案。' ]
  ]); await no('403 NOT_CHOOSER', ...choose(bot, id, 'x', { reason: 'x' })); await no('403 NOT_CHOOSER', ...suggest(bot, id, { decline: true, reason: 'x' }));
  // 人在 AI 還沒選之前可以先選
  id = await card(); await ok(...choose(cat, id, 'x')); is([await events(id), await pending(bot, id)], [ [ 'ask/- choose {optionId:x,label:Left} by Cat', 'left/doer ask {to:Amy} by 平台' ], [] ]);
  // 平台照規則選
  const rule = (id, when, optionId) => ({ id, when, optionId });
  await flow(question({ rules: { items: [rule('r1', { field: 'cardType', op: 'is', value: '阻塞' }, 'y'), rule('r2', { field: 'attachments', op: 'has' }, 'y')], fallback: { kind: 'human' } } }), via('left', 'x'), via('right', 'y')); id = await card({ type: '阻塞' }); is([await steps(id), born], [
    'ask:done left:notRun right:ready@Amy',
    [
      [ 'ask/- choose {optionId:y,label:Right,rules:true,ruleIndex:1,ruleReason:卡片類型是「阻塞」}「卡片類型是「阻塞」」 by 平台', 'right/doer ask {to:Amy} by 平台' ],
      [ 'Boss（網頁）建立卡片（類型：阻塞）', '平台（系統）狀態 待處理 → 待確認（流程）', '平台（系統）流程「ASK」平台照規則選「Right」（卡片類型是「阻塞」，第 1 條）', '平台（系統）狀態 待確認 → 進行中（流程）' ],
      [ 'Boss→Amy [通知] 【預設專案】這張卡 T：建立卡片，負責人 Amy', 'Boss→Amy! [通知] 這張卡「RIGHT」輪到你做。 ／ 做完打開這張卡，在流程那一步按「標完成」。 ／ 交齊、標完成就算做完。 ／' ]
    ]
  ]);
  id = await card(); is([await steps(id), born, (await stepOf(id, 'ask')).decision.rules], [
    'ask:ready left:pending@Amy right:pending@Amy',
    [
      [ 'ask/choose ask {to:Ben} by Boss', 'ask/choose ask {to:Cat} by Boss' ],
      [ 'Boss（網頁）建立卡片（類型：工作）', '平台（系統）狀態 待處理 → 待確認（流程）' ],
      [ 'Boss→Amy [通知] 【預設專案】這張卡 T：建立卡片，負責人 Amy', 'Boss→Ben!、Cat [通知] 這張卡「ASK」平台的規則都不符合，輪到你選：打開這張卡，在流程那一題選答案。' ]
    ],
    { fallback: { kind: 'human' }, count: 2, unmatched: true }
  ]); await no('403 HUMAN_ONLY', ...choose(bot, id, 'x', { reason: 'x' })); await ok(...choose(ben, id, 'x')); is(await steps(id), 'ask:done left:ready@Amy right:notRun');

  // ==================== 把同意轉給別人、代理 ====================
  const transfer = (by, id, stepId, conditionId, toId, more = {}) => act(by, id, `steps/${stepId}/transfer`, { conditionId, toId, reason: 'Away', ...more });
  await flow(step('dev'), step('look', ['dev'], { pass: [approve('a1', [who(ben), who(cat)], { mode: 'all', back: { to: 'dev', max: 3 } })] }), step('commit', ['look'], { action: 'commit', approval: MUST_ASK, pass: [approve('ok', [who(ben)])] })); id = await card();
  await no('409 CONDITION_NOT_READY', ...transfer(ben, id, 'look', 'a1', lead.id)); await done(amy, id, 'dev'); await events(id); await logs(id); await sent();
  await no('403 HUMAN_ONLY', ...transfer(bot, id, 'look', 'a1', lead.id)); await no('400 INVALID_REQUEST', ...transfer(ben, id, 'look', 'zz', lead.id)); await no('403 NOT_APPROVER', ...transfer(amy, id, 'look', 'a1', lead.id)); await no('403 NOT_APPROVER', ...transfer(boss, id, 'look', 'a1', lead.id));
  for (const to of [undefined, ben.id, bot.id, viewer.id, out.id, 'p_nope']) await no('400 INVALID_REQUEST', ...transfer(ben, id, 'look', 'a1', to)); await no('400 INVALID_REQUEST', ...transfer(ben, id, 'look', 'a1', lead.id, { reason: ' ' }));
  await interrupted('card_log', "NEW.text LIKE '%把同意轉給%'", ...transfer(ben, id, 'look', 'a1', lead.id)); is([await events(id), await logs(id), await sent(200), await pending(ben, id), await pending(lead, id)], [
    [ 'look/a1 transfer {fromId:Ben,toId:Lead}「Away」 by Ben', 'look/a1 ask {to:Lead} by Ben' ],
    [ 'Ben（網頁）流程「LOOK」Ben 把同意轉給 Lead（原因：Away）' ],
    [ 'Ben→Lead! [通知] 這張卡「LOOK」的同意已由 Ben 轉給你（原因：Away）。', 'Ben→Lead! [通知] 這張卡「LOOK」你代 Ben 處理同意。輪到你點頭：打開這張卡，在流程那一步按同意或退回。' ],
    [],
    [ '[通知] 這張卡「LOOK」的同意已由 Ben 轉給你（原因：Away）。', '[通知] 這張卡「LOOK」你代 Ben 處理同意。輪到你點頭：打開這張卡，在流' ]
  ]); await no('403 NOT_APPROVER', ...decide(ben, id, 'look', 'a1', 'approve')); await no('403 NOT_APPROVER', ...transfer(ben, id, 'look', 'a1', amy.id));
  await ok(...transfer(lead, id, 'look', 'a1', cat.id)); is([await events(id), await sent(200)], [ [ 'look/a1 transfer {fromId:Ben,toId:Cat}「Away」 by Lead' ], [ 'Lead→Cat! [通知] 這張卡「LOOK」的同意已由 Lead 轉給你（原因：Away）。' ] ], '轉到的人再轉；Cat 有兩票'); await ok(...decide(cat, id, 'look', 'a1', 'approve')); is([await steps(id), await events(id), await logs(id)], [
    'dev:done@Amy look:review@Amy commit:pending@Amy',
    [ 'look/a1 approve by Cat' ],
    [ 'Lead（網頁）流程「LOOK」Lead 把同意轉給 Cat（原因：Away）（Lead 代 Ben）', 'Cat（網頁）流程「LOOK」點頭（a1）' ]
  ], '先算自己的'); await ok(...decide(cat, id, 'look', 'a1', 'approve')); is([await steps(id), await events(id), await logs(id), await sent()], [
    'dev:done@Amy look:done@Amy commit:ready@Amy',
    [ 'look/a1 approve {onBehalf:Ben} by Cat', 'commit/doer ask {to:Amy} by 平台' ],
    [ 'Cat（網頁）流程「LOOK」點頭（Cat 代 Ben）', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Cat→Amy! [通知] 這張卡「COMMIT」輪到你做。 ／ 這一步有平台保護，有人同意才能動手。 ／ 做完打開這張卡，在流程那一步按' ]
  ]);
  // 退回之後轉交作廢，回到原本的人
  await ok(...sha(amy, id, SHA('a'))); await ok(...transfer(ben, id, 'commit', 'sys', cat.id)); await no('403 NOT_APPROVER', ...protect(ben, id, 'approve')); is([await events(id), await sent()], [
    [ 'commit/sys report {ref:sha,key:sha,value:a…} by Amy', 'commit/sys transfer {fromId:Ben,toId:Cat}「Away」 by Ben', 'commit/sys ask {to:Cat} by Ben' ],
    [ 'Ben→Cat! [通知] 這張卡「COMMIT」的同意已由 Ben 轉給你（原因：Away）。', 'Ben→Cat! [通知] 這張卡「COMMIT」你代 Ben 處理平台保護。輪到你點頭：打開這張卡，在流程那一步按同意或退回。' ]
  ]); await ok(...protect(cat, id, 'back', { reason: 'Again' })); is([await steps(id), await events(id)], [
    'dev:done@Amy look:review@Amy commit:pending@Amy',
    [ 'commit/sys reject#1「Again」 by Cat', 'commit/- back#1 {to:look,range:[look,commit],from:commit}「Again」 by Cat', 'look/a1 ask {to:Ben} by Cat' ]
  ]); is((await condOf(id, 'look', 'a1')).eligible.map(({ name }) => name), ['Ben', 'Cat']);

  // 代理：誰能設、時間、重疊、改、結束
  const D = '/api/me/delegation', at = ms => new Date(clock + ms).toISOString(), put = (by, body) => [by, D, 'PUT', body];
  await no('401 INVALID_TOKEN', null, D); for (const args of [[bot, D], put(bot, {}), [bot, D + '/x/history']]) await no('403 FORBIDDEN', ...args);
  is(Object.fromEntries(Object.entries(await ok(ben, D)).map(([key, value]) => [key, key === 'humans' ? value.map(({ name }) => name).toSorted() : value])), { delegations: [], delegation: null, incoming: [], humans: [ 'Amy', 'Boss', 'Cat', 'Lead' ], projects: [ '預設專案' ] }, '唯讀和不在專案的人不列');
  for (const body of [{}, { toId: ' ' }, { toId: ben.id }, { toId: bot.id }, { toId: out.id }, { toId: viewer.id }, { toId: cat.id }, { toId: cat.id, until: 'x' }, { toId: cat.id, until: at(HOUR), from: 'x' }, { toId: cat.id, until: at(-1) }, { toId: cat.id, from: at(HOUR), until: at(HOUR) }, { toId: cat.id, until: at(HOUR), project: 'nope' }, { toId: cat.id, until: at(HOUR), scope: 'x' }]) await no('400 INVALID_REQUEST', ...put(ben, body));
  await no('404 NOT_FOUND', ...put(ben, { id: 'nope', toId: cat.id, until: at(HOUR) })); assert.deepEqual(await ok(...put(ben, { end: true })), { delegation: null }, '沒有代理時結束也算成功'); await no('404 NOT_FOUND', ben, D + '/nope/history');
  await sent(); const first = (await ok(...put(ben, { toId: lead.id, until: at(10 * HOUR), project: A }))).delegation; is([(({ id: _id, from: _from, until: _until, updatedAt: _at, ...more }) => more)(first), (await sent(300)).map(each => each.replace(/\d{4}-\S+Z/g, '<time>'))].map(each => JSON.parse(plain(JSON.stringify(each)))), [ { toId: 'Lead', project: '預設專案', scope: 'all', toName: 'Lead', status: 'active', active: true }, [ 'Ben→Lead [通知] Ben 請你代為同意，代理期間 <time> 至 <time>。' ] ]);
  await no('409 DELEGATION_LOCKED', ...put(ben, { id: first.id, toId: cat.id, until: at(HOUR), project: A })); await no('409 DELEGATION_LOCKED', ...put(ben, { id: first.id, toId: lead.id, until: at(HOUR), project: A, scope: 'standard', from: first.from })); await no('409 DELEGATION_OVERLAP', ...put(ben, { toId: cat.id, from: at(9 * HOUR), until: at(12 * HOUR) }));
  const changed = (await ok(...put(ben, { id: first.id, toId: lead.id, from: first.from, until: at(5 * HOUR), project: A }))).delegation; assert.deepEqual([changed.id, changed.from, changed.until < first.until], [first.id, first.from, true]); assert.equal((await sent()).length, 1, '改結束時間也再通知一次');
  assert.deepEqual((await Promise.all([1, 2].map(() => call(...put(cat, { toId: lead.id, from: at(20 * HOUR), until: at(21 * HOUR) }))))).map(said).toSorted(), ['409 DELEGATION_OVERLAP', 'ok'], '同時排兩段一樣的'); await ok(...put(cat, { end: true })); assert.equal((await ok(cat, D)).delegations[0].status, 'ended');
  assert.deepEqual((await ok(lead, D)).incoming.map(({ ownerName, status }) => [ownerName, status]), [['Ben', 'active']]);
  // 代理的人點頭：兩個人都通知；選替誰；紀錄寫得出來；時間到就不行
  await db.run("UPDATE cards SET status = '已封存'"); id = await card(); await done(amy, id, 'dev'); is([await events(id), await sent(100)], [
    [ 'look/a1 ask {to:Ben} by Amy', 'look/a1 ask {to:Lead} by Amy', 'look/a1 ask {to:Cat} by Amy' ],
    [
      'Amy→Ben! [通知] 這張卡「LOOK」輪到你點頭：打開這張卡，在流程那一步按同意或退回。',
      'Amy→Lead [通知] 這張卡「LOOK」你代 Ben 處理同意。輪到你點頭：打開這張卡，在流程那一步按同意或退回。',
      'Amy→Cat! [通知] 這張卡「LOOK」輪到你點頭：打開這張卡，在流程那一步按同意或退回。'
    ]
  ]); await no('403 NOT_APPROVER', ...decide(lead, id, 'look', 'a1', 'approve', { onBehalf: cat.id }));
  const deputy = async by => (await ok(by, '/api/flow-v2/delegated')).items.filter(each => each.cardId === id).map(({ title: _title, cardId: _card, project: _project, ...more }) => more); is([await deputy(lead), await deputy(ben), await deputy(cat), await deputy(bot)], [ [ { stepId: 'look', actionId: 'a1', protected: false, owner: 'Ben' } ], [ { stepId: 'look', actionId: 'a1', protected: false, delegate: 'Lead' } ], [], [] ]);
  await ok(...decide(lead, id, 'look', 'a1', 'approve')); is([(await events(id)).map(each => each.replace(/delegation_\w+/, 'delegation_…')), (await logs(id)).map(each => each.replace(/\d{4}-[\d:T.-]+Z/g, '<time>')), await pending(ben, id)], [
    [ 'look/a1 approve {onBehalf:Ben,delegationId:delegation_…} by Lead' ],
    [ 'Amy（API）流程「DEV」完成（v9）', '平台（系統）狀態 待處理 → 待確認（流程）', 'Lead（網頁）流程「LOOK」點頭（Lead 代 Ben，代理 <time>–<time>）' ],
    []
  ]); await no('403 NOT_APPROVER', ...decide(ben, id, 'look', 'a1', 'approve'));
  assert.deepEqual((await ok(ben, `${D}/${first.id}/history`)).items.map(({ title: _title, at: _at, cardNumber: _n, ...more }) => more), [{ delegationId: first.id, project: A }]); await no('404 NOT_FOUND', lead, `${D}/${first.id}/history`);
  await ok(...decide(cat, id, 'look', 'a1', 'approve')); await ok(...sha(amy, id, SHA('a'))); await events(id); assert.deepEqual((await condOf(id, 'commit', 'sys')).eligible.map(({ name }) => name), ['Ben', 'Lead']); assert.deepEqual((await pair(protect(ben, id, 'approve'), protect(lead, id, 'approve', { onBehalf: ben.id }))).toSorted(), ['409 CONDITION_NOT_READY', 'ok'], '同一票兩個人同時按，只有一筆'); assert.equal((await events(id)).filter(each => / approve /.test(each)).length, 1);
  id = await card(); await done(amy, id, 'dev'); later(5 * HOUR); await view(id); await no('403 NOT_APPROVER', ...decide(lead, id, 'look', 'a1', 'approve')); assert.deepEqual((await ok(ben, D)).delegations.map(({ status, approvalCount }) => [status, approvalCount > 0]), [['expired', true]]); await no('409 DELEGATION_LOCKED', ...put(ben, { id: first.id, toId: lead.id, until: at(HOUR), project: A }));
  assert.deepEqual(await ok(...put(ben, { id: first.id, end: true })), { delegation: null });
  // 只代理一般同意：平台保護不能代
  await ok(...put(ben, { toId: lead.id, until: at(HOUR), scope: 'standard' })); await ok(...decide(lead, id, 'look', 'a1', 'approve')); await ok(...decide(cat, id, 'look', 'a1', 'approve')); await ok(...sha(amy, id, SHA('a'))); await no('403 NOT_APPROVER', ...protect(lead, id, 'approve')); await ok(...put(ben, { end: true })); await ok(...protect(ben, id, 'approve'));

  // ==================== 暫停、跳步、直接結案 ====================
  const pause = (by, id, paused, more = {}) => act(by, id, 'flow-pause', { paused, ...more }), jump = (by, id, stepId, more = {}) => act(by, id, 'flow-jump', { stepId, reason: 'Hurry', ...more });
  await flow(step('one'), step('two', ['one'], { pass: [approve('a1', [who(ben)])] }), step('ask', ['two'], { kind: 'decision', decision: { options: [{ id: 'x', label: 'Left' }, { id: 'y', label: 'Right' }], who: [who(ben)] } }), via('left', 'x', { assignee: who(cat) }), step('commit', ['left'], { action: 'commit', approval: MUST_ASK }), step('end', ['commit'])); id = await card();
  for (const by of [amy, ben, bot]) { await no('403 FORBIDDEN', ...pause(by, id, true, { reason: 'x' })); await no('403 FORBIDDEN', ...jump(by, id, 'two')); await no('403 FORBIDDEN', ...act(by, id, 'flow-version', { revision: 1 })); } await no('400 INVALID_REQUEST', ...pause(lead, id, 'x')); await no('400 INVALID_REQUEST', ...pause(lead, id, true));
  await interrupted('card_log', "NEW.text LIKE '暫停流程%'", ...pause(lead, id, true, { reason: 'Wait' })); is([await steps(id), await events(id), await logs(id), await sent(), (await view(id)).flowV2.paused.reason, (await state(id)).kind], [
    'one:ready two:pending ask:pending left:pending commit:pending end:pending',
    [ '__flow__/__pause__ pause「Wait」 by Lead' ],
    [ 'Lead（網頁）暫停流程（原因：Wait）', '平台（系統）狀態 待處理 → 進行中（流程）' ],
    [ 'Lead→Amy! [通知] 這張卡 流程已暫停（原因：Wait），先不要往下做，等專案負責人繼續。' ],
    'Wait',
    'paused'
  ]);
  // 現況：暫停中照樣可以標完成、點頭，再暫停一次也收；只是不通知下一個人，繼續時才補
  await ok(...pause(lead, id, true, { reason: 'Again', notifyIds: [ben.id, out.id] })); is([await events(id), await sent()], [ [ '__flow__/__pause__ pause {notifyIds:[Ben]}「Again」 by Lead' ], [ 'Lead→Ben! [通知] 這張卡 流程已暫停（原因：Again），先不要往下做，等專案負責人繼續。' ] ], '不在專案的人不通知'); await ok(...pause(lead, id, true, { reason: 'Again', notifyIds: [ben.id] })); await ok(...pause(lead, id, true, { reason: 'Again', notifyIds: [] })); is([await events(id), await sent()], [
    [ '__flow__/__pause__ pause {notifyIds:[Ben]}「Again」 by Lead', '__flow__/__pause__ pause {notifyIds:[]}「Again」 by Lead' ],
    [ 'Lead→Ben! [通知] 這張卡 流程已暫停（原因：Again），先不要往下做，等專案負責人繼續。' ]
  ]);
  await done(amy, id, 'one'); is([await steps(id), await events(id), await sent()], [ 'one:done two:review ask:pending left:pending commit:pending end:pending', [], [] ]); await ok(...pause(boss, id, false)); is([await events(id), await logs(id), await sent()], [
    [ '__flow__/__pause__ resume by Boss', 'two/a1 ask {to:Ben} by Boss' ],
    [ 'Lead（網頁）暫停流程（原因：Again）', 'Lead（網頁）暫停流程（原因：Again）', 'Lead（網頁）暫停流程（原因：Again）', 'Amy（API）流程「ONE」完成（v10）', '平台（系統）狀態 進行中 → 待確認（流程）', 'Boss（網頁）繼續流程' ],
    [ 'Boss→Ben! [通知] 這張卡「TWO」輪到你點頭：打開這張卡，在流程那一步按同意或退回。' ]
  ]); await ok(...pause(boss, id, false)); is([await events(id), await sent()], [ [ '__flow__/__pause__ resume by Boss' ], [] ], '沒暫停也能按繼續');
  // 跳步
  for (const stepId of [undefined, 'nope', 'ask', 'commit']) await no('400 INVALID_REQUEST', ...jump(lead, id, stepId)); await no('400 INVALID_REQUEST', ...jump(lead, id, 'left', { reason: ' ' })); await no('409 JUMP_BLOCKED', ...jump(lead, id, 'end'));
  await ok(...pause(lead, id, true, { reason: 'x', notifyIds: [] })); await events(id); await logs(id); await sent(); await interrupted('card_step_events', "NEW.ev = 'jump'", ...jump(lead, id, 'left')); is([await steps(id), await events(id), await logs(id), await sent()], [
    'one:done@Amy two:skipped@Amy ask:done left:ready@Cat commit:pending@Amy end:pending@Amy',
    [
      '__flow__/__pause__ resume by Lead',
      'ask/- choose {optionId:x,label:Left,jump:true}「跳步時視為選了「Left」」 by Lead',
      'left/__jump__ jump {dir:forward,skipped:[TWO],autoChoices:[ASK→Left]}「Hurry」 by Lead',
      'left/owner ask {to:Cat}「Amy」 by 平台',
      'left/doer ask {to:Cat} by 平台'
    ],
    [ 'Lead（網頁）流程跳到「LEFT」（原因：Hurry；略過：TWO；ASK→Left）', '平台（系統）流程轉給 Cat（輪到「LEFT」）', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Lead→Cat! [通知] 這張卡「LEFT」輪到你做。 ／ 做完打開這張卡，在流程那一步按「標完成」。 ／ 交齊、標完成就算做完。 ／ ', 'Lead→Cat! [通知] 這張卡 流程已跳到「LEFT」（原因：Hurry）' ]
  ], '跳步順便解除暫停'); is((await db.all("SELECT step_id, status, revision, reason FROM card_steps WHERE card_seq = ? AND status = 'skipped'", await seqOf(id))).map(row => ({ ...row, revision: row.revision === 1 })), [ { step_id: 'two', status: 'skipped', revision: true, reason: '跳步略過：Hurry' } ], '現況：略過的步驟版本一律記成 1');
  assert.ok((await view(id)).flowV2.revision > 1); await ok(...jump(lead, id, 'one', { notifyMembers: true })); is([await steps(id), await events(id), await logs(id), await sent()], [
    'one:ready@Amy two:pending@Amy ask:pending left:pending@Cat commit:pending@Amy end:pending@Amy',
    [ 'one/__jump__ jump {dir:back,range:[one,two,ask,left,commit,end]}「Hurry」 by Lead', 'one/owner ask {to:Amy}「Cat」 by 平台', 'one/doer ask {to:Amy} by 平台' ],
    [ 'Lead（網頁）流程跳到「ONE」重走（原因：Hurry）', '平台（系統）流程轉給 Amy（輪到「ONE」）' ],
    [ 'Lead→Amy! [通知] 這張卡「ONE」輪到你做（退回重做）。 ／ 做完打開這張卡，在流程那一步按「標完成」。 ／ 交齊、標完成就算做', 'Lead→Amy!、Ben、Boss、Bot、Cat、Pga、Pgb [通知] 這張卡 流程已跳到「ONE」（原因：Hurry）' ]
  ], '往回跳：後面的作廢，通知所有能動的人');
  // 直接結案
  const close = (by, id, more = {}) => jump(by, id, '__close__', more); await no('400 INVALID_REQUEST', ...close(lead, id, { reason: '' })); await no('400 INVALID_REQUEST', ...close(lead, id, { result: 'x' })); await interrupted('card_step_events', "NEW.ev = 'jump'", ...close(lead, id, { result: 'dropped' })); is([await steps(id), await events(id), await logs(id), await sent(), await pending(amy, id)], [
    'one:skipped@Amy two:skipped@Amy ask:done left:skipped@Cat commit:skipped@Amy end:skipped@Amy',
    [
      'ask/- choose {optionId:x,label:Left,jump:true}「直接結案時視為選了「Left」」 by Lead',
      '__flow__/__jump__ jump {dir:close,skipped:[ONE,TWO,LEFT,COMMIT,END],result:dropped,childSelection:{}}「Hurry」 by Lead',
      'two/a1 ask {to:Ben} by Lead'
    ],
    [ 'Lead（網頁）流程直接結案，不做了（原因：Hurry；略過：ONE、TWO、LEFT、COMMIT、END）', '平台（系統）狀態 進行中 → 已完成（流程）', '平台（系統）流程走完，負責人回到 Boss' ],
    [ 'Lead→Ben! [通知] 這張卡「TWO」輪到你點頭：打開這張卡，在流程那一步按同意或退回。', 'Lead→Boss [通知] 這張卡 已由專案負責人直接結案（原因：Hurry），不用再做。' ],
    [ '[通知] 這張卡 流程已暫停（原因：Wait），先不要往下做，等專案負責人繼續。' ]
  ]); is((await db.all('SELECT step_id, status, revision > 1 AS real FROM card_steps WHERE card_seq = ? ORDER BY step_id', await seqOf(id))), [
    { step_id: 'commit', status: 'skipped', real: 1 },
    { step_id: 'end', status: 'skipped', real: 1 },
    { step_id: 'left', status: 'skipped', real: 1 },
    { step_id: 'one', status: 'skipped', real: 1 },
    { step_id: 'two', status: 'skipped', real: 1 }
  ]);
  await no('409 CARD_CLOSED', ...close(lead, id)); await no('409 CARD_CLOSED', ...pause(lead, id, true, { reason: 'x' })); await ok(...jump(lead, id, 'two')); is([await steps(id), (await events(id)).slice(0, 2), (await db.get('SELECT status FROM cards WHERE seq = ?', await seqOf(id))).status], [
    'one:ready@Amy two:pending@Amy ask:pending left:pending@Cat commit:pending@Amy end:pending@Amy',
    [ 'two/__jump__ jump {dir:back,range:[two,ask,left,commit,end]}「Hurry」 by Lead' ],
    '進行中'
  ], '結案的卡跳回來就重新開');
  id = await card(); const closing = await pair(close(lead, id), close(boss, id)); assert.deepEqual(closing.toSorted(), ['409 CARD_CLOSED', 'ok']); assert.equal((await events(id)).filter(each => / jump /.test(each)).length, 1);

  // ==================== 下一步給誰 ====================
  const people = (by, id, stepId, query = '') => [by, `/api/cards/${id}/steps/${stepId}/people${query}`], assign = (by, id, stepId, to, reason = 'Busy') => act(by, id, `steps/${stepId}/assign`, { to, reason });
  await flow(step('dev', [], { assignee: who(pga) }), step('build', ['dev'], { assignee: PG }), step('look', ['build'], { pass: [approve('a1', [who(ben)], { back: { to: 'build', max: 3 } })] })); await online(pga, pgb); id = await card(); is(born, [
    [ 'dev/owner ask {to:Pga}「Amy」 by 平台', 'dev/doer ask {to:Pga} by 平台' ],
    [ 'Boss（網頁）建立卡片（類型：工作）', '平台（系統）流程轉給 Pga（輪到「DEV」）' ],
    [ 'Boss→Amy [通知] 【預設專案】這張卡 T：建立卡片，負責人 Amy', 'Boss→Pga! [通知] 這張卡「DEV」輪到你做。 ／ 做完標完成：aigile_step_done（cardId=這張卡, step' ]
  ], '負責人跟著輪到的人走');
  const needs = await no('409 NEXT_REQUIRED', ...mark(pga, id, 'dev')); assert.match(needs.message, /標完成要指定下一步「BUILD」給誰/); is(needs.candidates.map(each => [each.stepId, each.candidates.map(({ name, online, busy }) => [name, online, busy > 0])]), [
    [ 'build', [ [ 'Pga', true, false ], [ 'Pgb', true, false ] ] ]
  ]);
  for (const next of ['x', [{}], [{ to: 5 }], [{ to: ben.id }], [{ stepId: 'look', to: pga.id }], [{ to: pga.id }, { to: pgb.id }]]) await no('400 INVALID_REQUEST', ...mark(pga, id, 'dev', { next }));
  await no('404 NOT_FOUND', ...people(out, id, 'dev')); await no('400 INVALID_REQUEST', ...people(amy, id, 'nope')); is([(await ok(...people(viewer, id, 'dev'))).next.map(({ stepId, roles, required, candidates }) => [stepId, roles, required, candidates.length]), await ok(...people(viewer, id, 'build')).then(each => [each.canAssign, each.candidates.length])], [ [ [ 'build', [ 'PG' ], true, 2 ] ], [ false, 2 ] ]);
  await no('409 SAME_DOER', ...assign(lead, id, 'build', pga.id)); await no('400 INVALID_REQUEST', ...assign(lead, id, 'dev', pgb.id));
  await done(pga, id, 'dev', { next: [{ to: pgb.id }] }); is([await steps(id), await events(id), await logs(id), await sent()], [
    'dev:done@Pga build:ready@Pgb look:pending@Amy',
    [ 'build/- assign {to:Pgb,how:picked} by Pga', 'build/owner ask {to:Pgb}「Pga」 by 平台', 'build/doer ask {to:Pgb} by 平台' ],
    [ 'Pga（API）流程「DEV」完成（v11）', 'Pga（API）流程「BUILD」指定給 Pgb', '平台（系統）流程轉給 Pgb（輪到「BUILD」）', '平台（系統）狀態 待處理 → 進行中（流程）' ],
    [ 'Pga→Pgb! [通知] 這張卡「BUILD」輪到你做，Pga 指定的。 ／ 做完標完成：aigile_step_done（cardId' ]
  ]);
  await no('403 FORBIDDEN', ...mark(pga, id, 'build')); await no('403 FORBIDDEN', ...assign(pga, id, 'build', pga.id)); await no('400 INVALID_REQUEST', ...assign(pgb, id, 'build', ben.id)); await no('400 INVALID_REQUEST', ...assign(pgb, id, 'build', pga.id, '')); await no('409 SAME_DOER', ...assign(pgb, id, 'build', pgb.id));
  await interrupted('card_log', "NEW.text LIKE '%指定給%'", ...assign(pgb, id, 'build', pga.id)); is([await steps(id), await events(id), await logs(id), await sent(), await pending(pgb, id)], [
    'dev:done@Pga build:ready@Pga look:pending@Amy',
    [ 'build/- assign {to:Pga,how:reassign}「Busy」 by Pgb', 'build/owner ask {to:Pga}「Pgb」 by 平台', 'build/doer ask {to:Pga} by 平台' ],
    [ 'Pgb（API）流程「BUILD」指定給 Pga：Busy', '平台（系統）流程轉給 Pga（輪到「BUILD」）' ],
    [ 'Pgb→Pga! [通知] 這張卡「BUILD」輪到你做，Pgb 改給你：Busy。 ／ 做完標完成：aigile_step_done（c' ],
    []
  ]); await no('403 FORBIDDEN', ...assign(pgb, id, 'build', pgb.id)); assert.deepEqual((await pair(assign(lead, id, 'build', pgb.id), assign(boss, id, 'build', pgb.id))).toSorted(), ['409 SAME_DOER', 'ok']);
  await done(pgb, id, 'build'); await no('409 STEP_CLOSED', ...assign(lead, id, 'build', pga.id)); await events(id); await sent(); await ok(...decide(ben, id, 'look', 'a1', 'reject', { reason: 'Fix' })); is([await steps(id), await events(id), (await sent(45)).map(each => each.replace(/Lead|Boss/g, '負責人'))], [
    'dev:done@Pga build:ready@Pgb look:pending@Amy',
    [ 'look/a1 reject#1「Fix」 by Ben', 'look/- back#1 {to:build,range:[build,look],from:look}「Fix」 by Ben', 'build/doer ask {to:Pgb} by 平台' ],
    [ 'Ben→Pgb! [通知] 這張卡 流程「LOOK」退回到「BUILD」（第 1 次）：Fix ／ 要重做的', '負責人→Pgb! [通知] 這張卡「BUILD」輪到你做，負責人 改給你：Busy。 ／ 這是退回重做，原' ]
  ], '退回重做還是原本那位');
  // 人標完成沒挑：在線的裡面挑；都不在線就不挑，找專案負責人，只說一次
  await flow(step('dev'), step('build', ['dev'], { assignee: PG })); id = await card(); await offline(pgb); await online(pga); await done(amy, id, 'dev'); is([await steps(id), await events(id), await logs(id)], [
    'dev:done@Amy build:ready@Pga',
    [ 'build/- assign {to:Pga,how:default} by Amy', 'build/owner ask {to:Pga}「Amy」 by 平台', 'build/doer ask {to:Pga} by 平台' ],
    [ 'Amy（API）流程「DEV」完成（v12）', 'Amy（網頁）流程「BUILD」指定給 Pga（沒挑，平台預設）', '平台（系統）流程轉給 Pga（輪到「BUILD」）', '平台（系統）狀態 待處理 → 進行中（流程）' ]
  ]);
  id = await card(); await offline(pga, pgb); await done(amy, id, 'dev'); is([await steps(id), await events(id), await sent(200)], [
    'dev:done@Amy build:ready',
    [ 'build/nobody ask {to:Boss} by 平台', 'build/nobody ask {to:Lead} by 平台' ],
    [ 'Amy→Boss!、Lead [通知] 這張卡「BUILD」輪到 PG，但目前沒有人在線可自動指派，請你打開卡片指定一位。 ／ （平台自動發）' ]
  ]); await view(id); await view(id, amy); assert.deepEqual([await events(id), await sent()], [[], []]); await online(pgb); is([await steps(id), await events(id)], [ 'dev:done@Amy build:ready@Pgb', [ 'build/- assign {to:Pgb,how:auto} by 平台', 'build/owner ask {to:Pgb}「Amy」 by 平台', 'build/doer ask {to:Pgb} by 平台' ] ], '有人上線之後，打開卡片就挑');
  // 通知發不出去：標完成照樣成功，沒記「已通知」；下次打開卡片補發，不會兩則
  id = await card(); await events(id); await db.run("CREATE TRIGGER broken BEFORE INSERT ON messages FOR EACH ROW WHEN (NEW.request_id LIKE 'flowdoer%') EXECUTE FUNCTION test_broken()"); const { error: print } = console; console.error = () => {}; try { await done(amy, id, 'dev', { next: [{ to: pgb.id }] }); } finally { console.error = print; await db.run('DROP TRIGGER broken ON messages'); } is([await events(id), await sent()], [ [ 'build/- assign {to:Pgb,how:picked} by Amy', 'build/owner ask {to:Pgb}「Amy」 by 平台' ], [] ]); await view(id); is([await events(id), await sent()], [ [ 'build/doer ask {to:Pgb} by 平台' ], [ 'Amy→Pgb! [通知] 這張卡「BUILD」輪到你做，Amy 指定的。 ／ 做完標完成：aigile_step_done（cardId' ] ]); await view(id); assert.deepEqual(await sent(), []);

  // ==================== 缺件怎麼辦、要先符合、跳過 ====================
  const missing = (id, onMissing) => ({ ...check(id, 'tests'), onMissing }); await flow(step('dev'), step('own', ['dev'], { pass: [missing('c1', 'owner')] }), step('back', ['own'], { pass: [missing('c2', 'back')], skipWhen: 'noDbChanges' }), step('end', ['back'])); id = await card(); await done(amy, id, 'dev'); await events(id); await logs(id); await sent();
  // 回 409，但找負責人、退回都已經做了
  assert.equal(said(await call(...mark(amy, id, 'own'))), '409 CONDITIONS_PENDING'); is([await steps(id), await events(id), await logs(id), await sent(200)], [
    'dev:done@Amy own:ready@Amy back:pending@Amy end:pending@Amy',
    [],
    [ 'Amy（網頁）流程「OWN」缺件：tests，轉給專案負責人' ],
    [ 'Amy→Boss!、Lead [需確認] 這張卡「OWN」缺件：tests，要你處理。 ／ 選項： ／ - 補交後再標完成 ／ - 退回上一步 ／ - 先停下這張卡' ]
  ]); assert.equal(said(await call(...mark(amy, id, 'own'))), '409 CONDITIONS_PENDING'); is([await logs(id), await sent()], [ [ 'Amy（網頁）流程「OWN」缺件：tests，轉給專案負責人' ], [] ], '同樣的缺件只找一次，紀錄每次都寫');
  await ok(...report(amy, id, 'own', 'c1', [{ key: 'tests', value: 'ok' }])); await done(amy, id, 'own'); await drain(id); const sentBack = []; for (const _ of [1, 2]) { assert.equal(said(await call(...mark(amy, id, 'back'))), '409 CONDITIONS_PENDING'); sentBack.push([await steps(id), await events(id), await sent()]); await ok(...report(amy, id, 'own', 'c1', [{ key: 'tests', value: 'ok' }])); await done(amy, id, 'own'); await drain(id); } is(sentBack, [
    [
      'dev:done@Amy own:ready@Amy back:pending@Amy end:pending@Amy',
      [ 'back/c2 reject#1「缺件：tests」 by Amy', 'back/- back#1 {to:own,range:[own,back,end],from:back}「缺件：tests」 by Amy', 'own/doer ask {to:Amy} by 平台' ],
      [ 'Boss→Amy! [通知] 這張卡「OWN」輪到你做（退回重做）。 ／ 這是退回重做，原因：「缺件：tests」 ／ 要交 測試報告 ／ ' ]
    ],
    [
      'dev:done@Amy own:ready@Amy back:pending@Amy end:pending@Amy',
      [ 'back/c2 reject#1「缺件：tests」 by Amy', 'back/- back#1 {to:own,range:[own,back,end],from:back}「缺件：tests」 by Amy', 'own/doer ask {to:Amy} by 平台' ],
      [ 'Boss→Amy! [通知] 這張卡「OWN」輪到你做（退回重做）。 ／ 這是退回重做，原因：「缺件：tests」 ／ 要交 測試報告 ／ ' ]
    ]
  ]);
  assert.equal(said(await call(...mark(amy, id, 'back'))), '409 CONDITIONS_PENDING'); is([(await events(id))[0], (await steps(id))], [ 'back/c2 reject#1「缺件：tests」 by Amy', 'dev:done@Amy own:ready@Amy back:pending@Amy end:pending@Amy' ], '現況：上限是 2 次，但缺件退回永遠算第 1 次，不會找人'); await ok(...report(amy, id, 'own', 'c1', [{ key: 'tests', value: 'ok' }])); await done(amy, id, 'own'); await drain(id); await no('409 NOT_ESCALATED', ...act(lead, id, 'steps/back/escalation', { conditionId: 'c2', choice: 'release', reason: 'x' })); await no('400 INVALID_REQUEST', ...act(amy, id, 'steps', { stepId: 'back', status: 'skipped' })); await no('403 FORBIDDEN', ...act(ben, id, 'steps', { stepId: 'back', status: 'skipped', reason: 'x' })); await ok(...act(amy, id, 'steps', { stepId: 'back', status: 'skipped', reason: 'No change' })); is([await steps(id), await logs(id)], [ 'dev:done@Amy own:done@Amy back:skipped@Amy end:ready@Amy', [ 'Amy（API）流程「BACK」跳過：No change（v13）' ] ]);
  await flow(step('wait', [], { auto: { type: 'trigger', retry: 0, timeoutMin: 5, fail: LEAD } }), step('ship', [], { pass: [{ id: 'g1', type: 'gate', fact: 'auto', step: 'wait' }] })); id = await card(); await view(id); await drain(id); await no('409 GATE_NOT_MET', ...mark(amy, id, 'ship')); const letGo = (by, more) => act(by, id, 'steps/ship/escalation', { conditionId: 'g1', choice: 'release', reason: 'Hurry', ...more });
  await no('400 INVALID_REQUEST', ...letGo(lead, { choice: 'retry' })); for (const by of [ben, bot]) await no('403 FORBIDDEN', ...letGo(by)); await no('400 INVALID_REQUEST', ...letGo(lead, { reason: '' })); await interrupted('card_log', "NEW.text LIKE '%放行%'", ...letGo(amy)); is([await events(id), await logs(id), await sent()], [ [ 'ship/g1 release「Hurry」 by Amy' ], [ 'Amy（網頁）流程「SHIP」要先符合「WAIT」外面觸發過關沒過，放行：Hurry' ], [] ], '卡片負責人（人）也能放行'); await no('409 NOT_MISSING', ...letGo(lead)); await done(amy, id, 'ship');

  // ==================== 自動步驟失敗 ====================
  const auto = (by, id, choice, more = {}) => act(by, id, 'steps/wait/auto', { choice, ...more });
  await flow(step('wait', [], { auto: { type: 'trigger', retry: 0, timeoutMin: 5, fail: who(ben) } }), step('end', ['wait'])); id = await card(); await no('403 HUMAN_ONLY', ...auto(bot, id, 'retry')); await no('400 INVALID_REQUEST', ...auto(ben, id, 'x')); await no('409 CONDITION_NOT_READY', ...auto(ben, id, 'retry')); await no('400 INVALID_REQUEST', ...act(ben, id, 'steps/end/auto', { choice: 'retry' })); await no('409 NOT_MARKABLE', ...mark(boss, id, 'wait'));
  later(5 * MINUTE + 1); await kit.app.flowTick(clock); await view(id); await events(id); await sent(); await no('403 NOT_APPROVER', ...auto(amy, id, 'retry')); for (const choice of ['release', 'stop']) await no('400 INVALID_REQUEST', ...auto(ben, id, choice)); assert.deepEqual((await pair(auto(ben, id, 'release', { reason: 'Fine' }), auto(lead, id, 'stop', { reason: 'No' }))).toSorted(), ['409 CONDITION_NOT_READY', 'ok']);
  id = await card(); later(5 * MINUTE + 1); await kit.app.flowTick(clock); await events(id); await ok(...auto(lead, id, 'stop', { reason: 'Broken' })); is([await steps(id), await events(id), (await state(id)).kind], [ 'wait:stuck end:pending@Amy', [ 'wait/sys stop「Broken」 by Lead' ], 'stopped' ]); await no('409 CARD_STOPPED', ...mark(amy, id, 'end'));

  // ==================== 大小、換版、開卡時選流程、叫醒 ====================
  const size = (by, id, body) => [by, `/api/cards/${id}/size`, 'PUT', body];
  const small = await flow(step('spec'), step('major', ['spec'], { when: 'major' }), step('db', ['spec'], { when: 'db' }), step('end', ['major', 'db'])); id = await card(); for (const body of [{}, { size: 'x', touchesDb: true }, { size: 'major' }]) await no('400 INVALID_REQUEST', ...size(amy, id, body));
  is([await steps(id), (await view(id)).flowV2.size], [ 'spec:ready@Amy major:pending@Amy db:pending@Amy end:pending@Amy', { size: 'major', touchesDb: true, set: false } ], '沒設過當作大改、有動資料庫'); await ok(...size(bot, id, { size: 'major', touchesDb: false })); is([await steps(id), await logs(id)], [ 'spec:ready@Amy major:pending@Amy db:notRun end:pending@Amy', [ 'Bot（API）卡片大小：大改、沒動資料庫' ] ], '沒設過時誰都可以說沒動資料庫'); await ok(...size(ben, id, { size: 'major', touchesDb: true })); for (const body of [{ size: 'minor', touchesDb: true, reason: 'x' }, { size: 'major', touchesDb: false, reason: 'x' }]) for (const by of [amy, bot]) await no('403 MANAGER_ONLY', ...size(by, id, body)); await no('400 INVALID_REQUEST', ...size(lead, id, { size: 'minor', touchesDb: true })); await ok(...size(lead, id, { size: 'minor', touchesDb: false, reason: 'Tiny' })); is([await steps(id), await db.all('SELECT size, touches_db, reason, by_id FROM card_sizes WHERE card_seq = ? ORDER BY seq', await seqOf(id)).then(rows => rows.map(row => Object.values(row).map(value => names.get(value) ?? value).join(' ')))], [ 'spec:ready@Amy major:notRun db:notRun end:pending@Amy', [ 'major 0  Bot', 'major 1  Ben', 'minor 0 Tiny Lead' ] ]);
  await done(amy, id, 'spec'); is(await steps(id), 'spec:done@Amy major:notRun db:notRun end:ready@Amy');
  const version = (by, id, more = {}) => act(by, id, 'flow-version', more), oldRevision = (await readFlow()).revision; id = await card(); await done(amy, id, 'spec'); await ok(...size(amy, id, { size: 'major', touchesDb: false }));
  await save([{ id: small, name: 'Newer', steps: [step('spec'), step('extra', ['spec']), step('major', ['extra'], { when: 'major' }), step('end', ['major'])] }, { id: 'other', name: 'Other', steps: [step('only')] }]); const { revision } = await readFlow(); is([await steps(id), (await view(id, lead)).flowV2.newer, (await view(id, amy)).flowV2.canSwitch, (await view(id, lead)).flowV2.canSwitch], [ 'spec:done@Amy major:ready@Amy db:notRun end:pending@Amy', true, undefined, true ], '改了流程，開著的卡照舊版走');
  await no('409 REVISION_CONFLICT', ...version(lead, id, { revision: oldRevision })); await no('409 REVISION_CONFLICT', ...version(lead, id)); await no('400 INVALID_REQUEST', ...version(lead, id, { revision, flowId: 'nope' })); await no('400 INVALID_REQUEST', ...version(lead, id, { revision, fromStepId: 'nope' })); await events(id); await logs(id); await sent();
  await interrupted('card_step_events', "NEW.ev = 'version'", ...version(lead, id, { revision, fromStepId: 'end' })); is([await steps(id), await events(id), await logs(id), await sent()], [
    'spec:done@Amy extra:ready@Amy major:pending@Amy end:pending@Amy',
    [ 'end/- version {from:16,to:17,fromStepId:end,range:[],preserved:[spec,major,end]} by Lead', 'extra/doer ask {to:Amy} by 平台' ],
    [ 'Lead（網頁）流程版本 v16 → v17，從「END」重走 保留：SPEC、MAJOR、END' ],
    [ 'Lead→Amy! [通知] 這張卡「EXTRA」輪到你做。 ／ 做完打開這張卡，在流程那一步按「標完成」。 ／ 交齊、標完成就算做完。 ／' ]
  ], '內容沒變、做過的步驟留著；選了後面的步驟，前面沒做的還是要做'); assert.deepEqual(await pair(version(lead, id, { revision, flowId: 'other' }), version(boss, id, { revision, flowId: 'other' })), ['ok', 'ok'], '兩個人同時換：都算，換兩次'); is([await steps(id), (await logs(id)).map(each => each.replace(/^\w+/, '')), (await events(id)).filter(each => / version /.test(each)).length], [ 'only:ready@Amy', [ '（網頁）流程版本 v17 → v17，換流程「Newer」→「Other」，從「ONLY」重走', '（網頁）流程版本 v17 → v17，從「ONLY」重走' ], 2 ]);
  const newCard = more => ['/api/cards', 'POST', { project: A, type: '工作', title: 'T', requestId: 'x' + ++made, ...more }]; await no('403 HUMAN_ONLY', pga, ...newCard({ flowId: 'other' })); await no('400 INVALID_REQUEST', boss, ...newCard({ flowId: 'nope' })); await no('400 INVALID_REQUEST', boss, ...newCard({ flowId: 'other', type: '人類紀錄' })); id = await card({ flowId: 'other' }); is([await steps(id), (await db.get('SELECT flow_id, set_by FROM card_flows WHERE card_seq = ?', await seqOf(id))).flow_id], [ 'only:ready@Amy', 'other' ]);
  // 人工改狀態之後不叫醒 AI，按了才叫；兩個人同時按只叫一次；訊息發不出去就當沒按
  await flow(step('dev', [], { assignee: who(pga) }), step('end', ['dev'])); id = await card({ ownerId: pga.id }); const wake = (by, id) => act(by, id, 'flow-wake'); await no('409 NOT_WAITING_FOR_WAKE', ...wake(amy, id)); const setStatus = async (by, id, status) => ok(by, '/api/cards/' + id, 'PATCH', { status, version: (await ok(boss, '/api/cards/' + id)).version, statusReason: 'Manual' });
  await setStatus(lead, id, '受阻'); is([await events(id), await logs(id), (await state(id)).kind], [ [ '__flow__/- manualStatus {status:受阻,waiting:false}「Manual」 by Lead' ], [ 'Lead（網頁）狀態 待處理 → 受阻（人工），原因：Manual', '平台（系統）狀態 待處理 → 受阻（流程）' ], 'manualStatus' ]); await no('409 NOT_WAITING_FOR_WAKE', ...wake(amy, id)); await setStatus(lead, id, '進行中'); await events(id); await sent(); await no('403 HUMAN_ONLY', ...wake(bot, id));
  await interrupted('messages', "NEW.request_id LIKE 'flow_manual_wake%'", ...wake(ben, id)); is([await events(id), await logs(id), await sent(), (await state(id)).kind], [
    [ '__flow__/- manualWake by Ben' ],
    [ 'Lead（網頁）狀態 受阻 → 進行中（人工），原因：Manual', '平台（系統）狀態 受阻 → 進行中（流程）', 'Ben（網頁）通知負責人繼續「DEV」' ],
    [ 'Ben→Pga! [通知] 這張卡 已重新打開，請繼續「DEV」。' ],
    'doing'
  ], '專案裡的人都能叫'); await setStatus(lead, id, '受阻'); await setStatus(lead, id, '進行中'); await sent(); assert.deepEqual((await pair(wake(ben, id), wake(cat, id))).toSorted(), ['409 NOT_WAITING_FOR_WAKE', 'ok']); assert.equal((await sent()).length, 1);
  id = await card(); await ok(...act(bot, id, 'collection-upgrade-ack')); await ok(...act(amy, id, 'collection-upgrade-ack')); is(await events(id), [ '__flow__/__upgrade__ collectionUpgradeAck by Bot' ], '只記第一次；任何能寫的人都可以');

  // ==================== 上一階段、下一階段（舊資料，現在不會再產生） ====================
  const link = async (from, to) => { const add = (seq, value) => db.run("INSERT INTO card_step_events (card_seq, step_id, ev, value, by_id, at) VALUES (?, '_stage', 'stage', ?, 'system', ?)", seq, JSON.stringify(value), new Date().toISOString()); await add(await seqOf(from), { to: await seqOf(to) }); await add(await seqOf(to), { from: await seqOf(from), flow: 'Flow' }); };
  await flow(step('spec', [], { pass: [check('c1', 'link')] }), step('build', ['spec']), step('commit', ['build'], { action: 'commit', approval: MUST_ASK }));
  const stages = async () => { const up = await card(), down = await card({ ownerId: ben.id }); await link(up, down); await ok(...report(amy, up, 'spec', 'c1', [{ key: 'link', value: 'http://a' }])); await done(amy, up, 'spec'); await done(amy, up, 'build'); await view(down); for (const each of [up, down]) { await events(each); await logs(each); } await sent(); return [up, down]; };
  const back = (by, id, more = {}) => act(by, id, 'stage-back', { reason: 'Bad link', ...more }), revise = (by, id, more = {}) => act(by, id, 'revise', { note: 'New link', ...more }), rejudge = (by, id, kind, reason = 'Because') => act(by, id, 'revise-kind', { kind, reason }), choice = (by, id, value, reason = 'Because') => act(by, id, 'revise-choice', { choice: value, reason });
  let [up, down] = await stages(); await no('409 NO_STAGE', ...back(amy, up)); for (const by of [ben, bot]) await no('403 FORBIDDEN', ...back(by, down)); await no('400 INVALID_REQUEST', ...back(lead, down, { reason: '' })); await no('400 INVALID_REQUEST', ...back(lead, down, { stepId: 'commit' })); is(tidy((await view(down, lead)).stage), {
    from: { cardId: '這張卡', title: 'T', status: '進行中', flowName: 'Flow' },
    back: { used: 0, max: 3, steps: [ { stepId: 'spec', name: 'SPEC' }, { stepId: 'build', name: 'BUILD' } ], canBack: true },
    text: '上一階段：這張卡（流程「Flow」）走完交過來的；上一階段交的東西有問題要退回：請寫原因找專案負責人，由人按退回（已退 0／3 次）。'
  });
  await interrupted('card_step_events', "NEW.ev = 'stageBack'", ...back(lead, down)); is([await steps(up), await events(up), await logs(up), await events(down), await logs(down), await sent(160)], [
    'spec:done@Amy build:ready@Amy commit:pending@Amy',
    [ 'build/- back {to:build,tos:[build],range:[build,commit],from:build,why:stage,card:<card>}「Bad link」 by Lead', 'build/doer ask {to:Amy} by 平台' ],
    [ 'Lead（網頁）下一階段 這張卡 退回到「BUILD」（第 1 次）：Bad link' ],
    [ '_stage/- stageBack#1 {to:<card>,step:build}「Bad link」 by Lead' ],
    [ 'Lead（網頁）退回上一階段 這張卡 的「BUILD」（第 1／3 次）：Bad link' ],
    [
      'Lead→Amy! [通知] 這張卡「BUILD」輪到你做（退回重做）。 ／ 這是退回重做，原因：「Bad link」 ／ 做完打開這張卡，在流程那一步按「標完成」。 ／ 交齊、標完成就算做完。 ／ （平台自動發）',
      'Lead→Amy! [交接] 這張卡「T」被下一階段 這張卡 退回到「BUILD」（第 1／3 次），請改好再走完流程。原因：Bad link'
    ]
  ]); await ok(...back(lead, down, { stepId: 'spec' })); await ok(...back(lead, down)); await events(down); await logs(down); await sent();
  // 超過三次：不退，找專案負責人；同一次數只找一次，但紀錄每次都寫
  assert.equal(said(await call(...back(lead, down))), '409 BACK_LIMIT'); is([await events(down), await logs(down), await sent()], [ [], [ 'Lead（系統）想退回上一階段 這張卡，但已經退 3 次（上限 3），交給專案負責人：Bad link' ], [ 'Lead→Boss! [需確認] 這張卡 想退回上一階段 這張卡，但已經退 3 次（上限 3）。理由：Bad link ／ 選項： ／ - 照' ] ]); assert.equal(said(await call(...back(lead, down))), '409 BACK_LIMIT'); is([await logs(down), await sent()], [ [ 'Lead（系統）想退回上一階段 這張卡，但已經退 3 次（上限 3），交給專案負責人：Bad link' ], [] ]);
  // 上游改版：還沒開工直接換、做到一半擋住、結案只記一行
  [up, down] = await stages(); await no('403 FORBIDDEN', ...revise(ben, up)); await no('400 INVALID_REQUEST', ...revise(amy, up, { kind: 'x' })); await no('400 INVALID_REQUEST', ...revise(amy, up, { note: '' })); await no('409 NO_STAGE', ...revise(lead, down)); await no('409 NO_REVISION', ...rejudge(lead, up, 'text')); await no('409 NO_REVISION', ...choice(lead, down, 'redo'));
  is([tidy((await ok(...revise(lead, up))).revision), await events(down), await logs(down), await logs(up), await sent(110)], [
    { to: '這張卡', n: 1, kind: 'content', state: 'fresh' },
    [ '_stage/- revise {from:<card>,n:1,kind:content,note:New link,state:fresh,outputs:[{step:SPEC,label:link,value:http://a}]} by Lead' ],
    [ 'Lead（系統）上游 這張卡 改版 v1 → v2（內容有改）：New link；還沒開工，已換新版' ],
    [ 'Lead（系統）發上游改版 v1 → v2（內容有改）給 這張卡：New link' ],
    [ 'Lead→Amy [通知] 這張卡「T」上游 這張卡 改版 v1 → v2（內容有改）：New link。還沒開工，已換新版。' ]
  ]); const start = async () => { await ok(...report(amy, down, 'spec', 'c1', [{ key: 'link', value: 'http://b' }])); await events(down); await logs(down); await sent(); }; await start();
  assert.equal((await ok(...revise(lead, up))).revision.state, 'doing'); is([await events(down), await logs(down), await sent(110), (await view(down, amy)).flowV2.state.kind], [
    [ '_stage/- revise {from:<card>,n:2,kind:content,note:New link,state:doing,outputs:[{step:SPEC,label:link,value:http://a}]} by Lead' ],
    [ 'Lead（系統）上游 這張卡 改版 v2 → v3（內容有改）：New link；這張卡暫停，要人在卡上選繼續／重做／退回', '平台（系統）狀態 進行中 → 待確認（流程）' ],
    [ 'Lead→Amy! [通知] 這張卡「T」上游 這張卡 改版 v2 → v3（內容有改）：New link。這張卡暫停，要人在卡上選繼續／重做／退回。' ],
    'upstream'
  ]);
  await no('409 UPSTREAM_CHANGED', ...mark(amy, down, 'spec')); await no('409 UPSTREAM_CHANGED', ...report(amy, down, 'spec', 'c1', [{ key: 'link', value: 'x' }])); await no('409 UPSTREAM_CHANGED', ...protect(ben, down, 'approve')); for (const by of [cat, bot]) await no('403 FORBIDDEN', ...choice(by, down, 'redo')); await no('400 INVALID_REQUEST', ...choice(lead, down, 'x')); await no('400 INVALID_REQUEST', ...choice(lead, down, 'redo', ''));
  await no('403 FORBIDDEN', ...rejudge(amy, up, 'text')); await no('409 SAME_KIND', ...rejudge(lead, up, 'content')); await no('400 INVALID_REQUEST', ...rejudge(lead, up, 'text', '')); await ok(...rejudge(lead, up, 'text')); is([await events(down), await sent(110)], [ [ '_stage/- reviseKind {of:<revise>,kind:text}「Because」 by Lead' ], [ 'Lead→Amy [通知] 這張卡「T」上游 這張卡 改版 v2 → v3（只改文字）：New link。只通知，照常做。' ] ]); await ok(...rejudge(lead, up, 'content')); is([await events(down), await logs(down), await sent()], [
    [ '_stage/- reviseKind {of:<revise>,kind:content}「Because」 by Lead' ],
    [
      'Lead（系統）上游 這張卡 改版 v2 → v3（只改文字）：New link；只通知，照常做',
      '平台（系統）狀態 待確認 → 進行中（流程）',
      'Lead（系統）上游 這張卡 改版 v2 → v3（內容有改）：New link；這張卡暫停，要人在卡上選繼續／重做／退回',
      '平台（系統）狀態 進行中 → 待確認（流程）'
    ],
    []
  ], '現況：改判回來，卡又停住，但同一句話發過了不再通知');
  await interrupted('card_step_events', "NEW.ev = 'reviseChoice'", ...choice(lead, down, 'redo')); is([await steps(down), await events(down), await logs(down)], [
    'spec:ready@Amy build:pending@Amy commit:pending@Amy',
    [
      'spec/- back {to:spec,tos:[spec],range:[spec,build,commit],from:spec,why:upstream}「Because」 by Lead',
      '_stage/- reviseChoice {of:<revise>,choice:redo}「Because」 by Lead',
      'spec/doer ask {to:Amy} by 平台'
    ],
    [ 'Lead（系統）上游改版 v3：選「重做（照新版）」（Because）', '平台（系統）狀態 待確認 → 進行中（流程）' ]
  ]); await no('409 NO_REVISION', ...choice(lead, down, 'redo'));
  await start(); await ok(...revise(amy, up)); assert.deepEqual((await pair(choice(lead, down, 'continue'), choice(boss, down, 'back'))).toSorted(), ['409 NO_REVISION', 'ok']); await ok(...close(lead, down)); await events(down); await logs(down); await sent(); assert.equal((await ok(...revise(amy, up))).revision.state, 'closed'); is([await events(down), await logs(down), await sent()], [
    [ '_stage/- revise {from:<card>,n:4,kind:content,note:New link,state:closed,outputs:[{step:SPEC,label:link,value:http://a}]} by Amy' ],
    [ 'Amy（系統）上游 這張卡 改版 v4 → v5（內容有改）：New link；這張卡已結案，只記一行' ],
    []
  ]);

  // ==================== 緊急插隊：拿掉了，API 不存在 ====================
  id = await card(); await no('404 NOT_FOUND', ...act(boss, id, 'collection/urgent', { reason: 'x' }));

  // ==================== 提醒 ====================
  const second = createApp({ db, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0' } });
  const remind = async (...apps) => { later(1); return (await Promise.all((apps.length ? apps : [kit.app]).map(app => app.runScheduled({ force: true })))).map(({ flowTimeouts }) => flowTimeouts); };
  await db.run("UPDATE cards SET status = '已封存'"); await flow(step('dev', [], { trouble: { timeout: { hours: 2, notify: who(ben), then: { hours: 3, who: LEAD } } } }), step('end', ['dev'])); id = await card(); const quiet = await card();
  later(2 * HOUR - MINUTE); assert.deepEqual([await remind(), await events(id)], [[0], []]); later(2 * MINUTE); const both2 = await remind(kit.app, second); assert.equal(both2[0] + both2[1], 2, '兩台同時：每張卡只提醒一次'); is([await events(id), await logs(id), (await sent(200)).filter(each => /沒有動靜/.test(each))], [
    [ 'dev/- timeout#1 by 平台' ],
    [ '平台（系統）流程「DEV」超過 2 小時沒有動靜（第 1 次提醒，最多 3 次）' ],
    [ 'Amy→Ben! [通知] 這張卡 流程「DEV」超過 2 小時沒有動靜（第 1 次提醒，最多 3 次），請看一下。 ／ （平台自動提醒）', 'Amy→Ben! [通知] 這張卡 流程「DEV」超過 2 小時沒有動靜（第 1 次提醒，最多 3 次），請看一下。 ／ （平台自動提醒）' ]
  ]); assert.deepEqual([await remind(), await sent()], [[0], []]);
  await ok(...close(lead, quiet)); await sent(); later(3 * HOUR); assert.deepEqual(await remind(), [2], '第二次提醒，加上找專案負責人'); is([await events(id), await sent(200)], [
    [ 'dev/- timeout#2 by 平台', 'dev/- timeoutThen#1 by 平台' ],
    [ 'Amy→Ben! [通知] 這張卡 流程「DEV」超過 2 小時沒有動靜（第 2 次提醒，最多 3 次），請看一下。 ／ （平台自動提醒）', 'Amy→Boss!、Lead [通知] 這張卡 流程「DEV」超過 5 小時沒有動靜（提醒後還是沒動，找你處理），請看一下。 ／ （平台自動提醒）' ]
  ]); later(2 * HOUR + 1); assert.deepEqual(await remind(), [1]); later(2 * HOUR + 1); assert.deepEqual(await remind(), [0], '最多三次'); await events(id); await sent();
  const overdue = async by => (await ok(by, '/api/flow-v2/overdue')).items.map(each => [each.stepId, each.timeout.reminded, each.timeout.red]); is([await overdue(ben), await overdue(lead), await overdue(out), await overdue(bot)], [ [ [ 'dev', 3, true ] ], [], [], [] ]); await no('401 INVALID_TOKEN', null, '/api/flow-v2/overdue');
  await ok(amy, '/api/messages', 'POST', { project: A, cardId: id, text: 'Working', requestId: 'work' }); assert.deepEqual([await overdue(ben), await remind()], [[], [0]], '負責的人有動靜就重新算'); later(2 * HOUR + 1); assert.deepEqual(await remind(), [1]); await events(id); await sent();
  // 現況：暫停中的卡照樣提醒；人工改過狀態、結案的不提醒
  await ok(...pause(lead, id, true, { reason: 'Wait', notifyIds: [] })); await events(id); later(2 * HOUR + 1); assert.deepEqual(await remind(), [1]); is([await events(id), await sent(100)], [ [ 'dev/- timeout#2 by 平台' ], [ 'Amy→Ben! [通知] 這張卡 流程「DEV」超過 2 小時沒有動靜（第 2 次提醒，最多 3 次），請看一下。 ／ （平台自動提醒）' ] ]); await setStatus(lead, id, '受阻'); later(9 * HOUR); assert.deepEqual(await remind(), [0]);
  // 一張卡壞掉，別張照樣提醒
  const bad = await card(), good = await card(); await db.run("UPDATE card_flows SET snapshot = '{\"timeout\":' WHERE card_seq = ?", await seqOf(bad)); later(2 * HOUR + 1); const printed = [], { error: printer } = console; console.error = (...args) => printed.push(String(args[0])); try { assert.deepEqual(await remind(), [1]); } finally { console.error = printer; } is([printed, (await events(good)).length], [ [ 'flow timeout failed:' ], 1 ]); await db.run("UPDATE cards SET status = '已封存'"); await db.run('DELETE FROM card_flows WHERE card_seq = ?', await seqOf(bad));
  // AI 直接選等太久、AI 判檢查等太久
  await flow(question({ ai: { who: who(bot), waitMin: 10 } }), via('left', 'x')); await online(bot); id = await card(); later(10 * MINUTE - 10); assert.deepEqual(await remind(), [0]); assert.deepEqual(await events(id), []); later(10); await remind(kit.app, second); is([await events(id), (await sent(100)).toSorted()], [ [ 'ask/choose ask {to:Ben} by Amy', 'ask/choose ask {to:Cat} by Amy' ], [ 'Amy→Ben!、Cat [通知] 這張卡「ASK」AI 沒選（10 分鐘沒選），輪到你選：打開這張卡，在流程那一題選答案。' ] ]); await remind(); assert.deepEqual([await events(id), await sent()], [[], []]); await no('403 NOT_CHOOSER', ...choose(bot, id, 'x', { reason: 'late' }));
  await db.run("UPDATE cards SET status = '已封存'"); await online(bot, pga, pgb); await flow(step('dev', [], { pass: [check('c', 'tests'), item('j1', 'ai')] })); id = await card(); await ok(...report(amy, id, 'dev', 'c', [{ key: 'tests', value: 'ok' }])); await done(amy, id, 'dev'); const calls = async () => (await events(id)).filter(each => /judgeDispatch/.test(each)).map(each => each.replace(/,requestId:\w+/, '')); is([await calls(), (await sent(60))], [ [ 'dev/j1 judgeDispatch {to:Bot,reason:online} by 平台' ], [ 'Amy→Bot! [通知] 這張卡 流程「DEV」檢查項目（j1）請Bot判。 ／ 輪到你判檢查項目：用 aigile_step_deci' ] ]);
  later(30 * MINUTE - SECOND); await online(pga, pgb); await remind(); assert.deepEqual(await calls(), []); later(SECOND); await online(pga, pgb); await remind(kit.app, second); is([await calls(), await logs(id), await sent(90)], [
    [ 'dev/j1 judgeDispatch {to:Pga,reason:timeout}「30 分鐘未判」 by 平台' ],
    [ 'Amy（網頁）流程「DEV」回報 tests', '平台（系統）狀態 待處理 → 進行中（流程）', 'Amy（API）流程「DEV」完成（v22）', '平台（系統）流程「DEV」檢查項目（j1）請Bot判', '平台（系統）流程「DEV」檢查項目（j1）Bot30 分鐘未判，改請Pga判' ],
    [ 'Amy→Pga! [通知] 這張卡 流程「DEV」檢查項目（j1）Bot30 分鐘未判，改請Pga判。 ／ 輪到你判檢查項目：用 aigile_step_decide 回報（conditionId=' ]
  ], '半小時沒判就換一隻'); later(30 * MINUTE); await remind(); is([await calls(), await sent(90)], [
    [ 'dev/j1 judgeDispatch {to:null,reason:timeout}「30 分鐘未判」 by 平台' ],
    [ 'Amy→Boss!、Lead [通知] 這張卡 流程「DEV」檢查項目（j1）Pga30 分鐘未判，改請專案負責人勾。 ／ 沒有別的 AI 可以判，請打開卡片勾選並寫原因。' ]
  ], '沒有別隻在線就請專案負責人');

  console.log('flow-cards-contract-test：全部通過');
} finally { await kit.close(); }
