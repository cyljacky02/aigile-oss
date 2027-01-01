// 流程步驟裡的「先問問題」和「收件整理」：出題、回答頁、先存著、送出、整理重點、確認、說不對、鎖版、開新版、次數用完找負責人、
// 代理確認、一天提醒和兩天沒人理。每個動作都看：誰可以做、順序錯了回什麼、被拒絕時資料庫一個字都沒動、兩個人同時做、寫到一半斷掉、
// 留下哪些步驟事件和紀錄、通知了誰、兩台伺服器同時提醒。標「現況」的是看起來怪、但搬的時候要先照舊的行為。
// 對應 src/flow-question*.ts。已經有別的測試、這裡不重測的：確認到一半的舊資料怎麼補鎖版（flow-qa-atomic）、通知的字怎麼截短（flow-qa-notice）、
// AI 的工具（flow-v2）。
// 用法：node scripts/flow-questions-contract-test.js
import assert from 'node:assert/strict';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';

const A = '預設專案', MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
// 時鐘停住，每次呼叫走 1 毫秒，later() 才會跳，才測得到剛好到期的那一刻
const RealDate = Date; let clock = RealDate.now(); const later = ms => { clock += ms; };
globalThis.Date = class extends RealDate { constructor(...args) { if (args.length) super(...args); else super(clock); } static now() { return clock; } };
const kit = await contractKit('flow-questions', { peopleCheckMs: '1', authFailLimit: '100000' }), { db, person, ai } = kit;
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

try {
  const boss = await person('Boss', [A]), lead = await person('Lead', [A]), amy = await person('Amy', [A]), ben = await person('Ben', [A]), cat = await person('Cat', [A]);
  const viewer = await person('Viewer', [A]), out = await person('Out', []), pga = await ai(amy, 'Pga', [A]), bot = await ai(ben, 'Bot', [A]);
  await db.run('UPDATE participants SET token_expires_at = ?', clock + 365 * DAY); // 後面會把時間往後跳好幾天
  for (const each of [boss, lead, amy, ben, cat, viewer, out, pga, bot]) names.set(each.id, each.name);
  await ok(boss, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A] }, { id: viewer.id, readOnlyIn: [A] }] });
  const P = `/api/projects/${A}`; await ok(boss, P + '/flow-v2', 'PUT', { on: true });

  // ---------- 流程和卡片 ----------
  const who = each => ({ kind: 'person', id: each.id });
  const step = (id, dependsOn = [], { pass = [], ...more } = {}) => ({ version: 2, id, name: id.toUpperCase(), action: 'custom', scope: 'card', completion: 'manual', skipWhen: 'never', dependsOn, assignee: who(pga), approval: { required: false, count: 1, allowAuthor: true, eligibleIds: [] }, conditions: { before: [], pass }, ...more });
  let made = 0, born; // born：剛開好的卡留下的事件、紀錄、通知
  const flow = async (...steps) => { const id = 'f' + ++made, { revision } = await ok(boss, P + '/workflow'); await ok(boss, P + '/workflow', 'PUT', { mode: 'configured', baseRevision: revision, repositories: [], flows: [{ id, name: 'Flow', cardTypes: [], isDefault: true, emergency: false, steps }] }); };
  /** 第一步要先問問題或收件，做的人是 AI Pga；後面接一步 */
  const asking = (more = {}) => flow(step('plan', [], { actions: [{ id: 'q', type: 'ask', who: [who(ben), who(cat)], ...more }] }), step('end', ['plan'], { assignee: who(amy) }));
  const intake = (more = {}) => flow(step('plan', [], { actions: [{ id: 'q', type: 'intake', confirm: [who(ben)], ...more }] }), step('end', ['plan'], { assignee: who(amy) }));
  const card = async (more = {}, by = boss) => { await sent(); const id = (await ok(by, '/api/cards', 'POST', { project: A, type: '工作', title: 'T' + ++made, reason: 'Need a report', requestId: 'r' + made, ownerId: pga.id, status: '待處理', ...more })).cardId; born = [await events(id), await logs(id), await sent()]; return id; };
  const view = async (id, by = boss) => (await ok(by, '/api/cards/' + id)).workflow, action = async (id, by) => (await view(id, by)).steps[0].actions[0];
  const steps = async id => (await view(id)).steps.map(each => `${each.stepId}:${each.status}`).join(' ');
  const drain = async id => { await events(id); await logs(id); await sent(); };

  const qa = (by, id, op, more = {}) => act(by, id, 'steps/plan/qa', { actionId: 'q', op, ...more }), Q = (...list) => ({ questions: list.map(text => ({ text, options: ['Left', 'Right'], suggest: 1 })) }), points = (...list) => ({ points: list.map(text => ({ text })) });
  const page = (by, q, path = '', body = {}) => [by, `/api/flow-qa/${q}${path && '/' + path}`, ...(path ? [path === 'draft' ? 'PUT' : 'POST', body] : [])];
  const answer = (by, q, ...choices) => page(by, q, 'answer', { answers: choices.map((choice, i) => ({ id: 'a' + (i + 1), ...(typeof choice === 'number' ? { choice } : { text: choice }) })) });
  const decide = (by, id, choice, more = {}) => act(by, id, 'steps/plan/qa/escalation', { actionId: 'q', choice, ...more }), renew = (by, id, reason = 'Changed') => act(by, id, 'steps/plan/qa/new-version', { actionId: 'q', reason });
  /** 出好題（或整理好、草稿）的卡：[卡號, 那一則的代號] */
  const opened = async (op, body) => { const id = await card(); await ok(...qa(pga, id, op, body)); await drain(id); return [id, (await action(id)).openId]; };
  const pair = async (...calls) => { later(1); return (await Promise.all(calls.map(each => kit.call(...each)))).map(said); };
  const mine = async by => (await ok(by, '/api/flow-qa')).items.map(({ kind, cardId, count, why, round, maxRounds }) => ({ kind, cardId, ...(count ? { count } : {}), ...(why ? { why } : {}), round, maxRounds }));

  // ==================== 出題 ====================
  await asking({ mode: 'all', maxRounds: 2, confirm: [who(ben), who(lead)], noAnswer: 'escalate' }); let id = await card(); is([born, await steps(id), await action(id).then(({ state, canWrite, roundsUsed, maxRounds }) => ({ state, canWrite, roundsUsed, maxRounds }))], [
    [
      [ 'plan/doer ask {to:Pga} by 平台' ],
      [ 'Boss（網頁）建立卡片（類型：工作）' ],
      [ 'Boss→Pga [通知] 【預設專案】這張卡 T：建立卡片，負責人 Pga', 'Boss→Pga! [通知] 這張卡「PLAN」輪到你做。 ／ 先做「先問問題／收件整理」（aigile_step_ask，做法看 work' ]
    ],
    'plan:ready end:pending',
    { state: 'todo', canWrite: true, roundsUsed: 0, maxRounds: 2 }
  ]);
  for (const [path, body] of [['steps/plan/qa', { actionId: 'q', op: 'ask' }], ['steps/plan/qa/new-version', { actionId: 'q' }], ['steps/plan/qa/escalation', { actionId: 'q' }]]) { await no('401 INVALID_TOKEN', ...act(null, id, path, body)); await no('403 READ_ONLY', ...act(viewer, id, path, body)); for (const args of [act(boss, 'MAIN-999', path, body)]) await no('404 NOT_FOUND', ...args); }
  await no('404 NOT_FOUND', ...qa(out, id, 'ask', Q('x'))); await no('403 HUMAN_ONLY', ...renew(pga, id)); await no('403 HUMAN_ONLY', ...decide(pga, id, 'retry')); await no('409 NOT_LOCKED', ...renew(boss, id)); await no('409 NOT_ESCALATED', ...decide(boss, id, 'retry'));
  for (const body of [{}, { actionId: 'x', op: 'ask' }, { actionId: 'q', op: 'draft', text: 'x' }]) await no('400 INVALID_REQUEST', ...act(pga, id, 'steps/plan/qa', body)); await no('400 INVALID_REQUEST', ...act(pga, id, 'steps/end/qa', { actionId: 'q', op: 'ask' })); for (const by of [ben, bot]) await no('403 FORBIDDEN', ...qa(by, id, 'ask', Q('x')));
  for (const questions of [undefined, [], Array(11).fill({ text: 'x' }), [{ text: ' ' }], [{ text: 'x'.repeat(301) }], [{ text: 'x', why: 'x'.repeat(201) }], [{ text: 'x', options: Array(7).fill('a') }], [{ text: 'x', options: [' '] }], [{ text: 'x', suggest: 0 }], [{ text: 'x', optional: 'yes' }]]) await no('400 INVALID_REQUEST', ...qa(pga, id, 'ask', { questions }));
  await no('409 ACTIONS_PENDING', ...act(pga, id, 'steps', { stepId: 'plan', status: 'done' })); assert.deepEqual([await mine(ben), (await ok(bot, '/api/flow-qa')).items], [[], []]);
  await interrupted('card_step_events', "NEW.ev = 'ask' AND NEW.condition_id = 'q'", ...qa(pga, id, 'ask', { questions: [{ text: ' Which way?\n[x] ', why: 'It matters', options: [' Left ', 'Right'], suggest: 1 }, { text: 'Anything else?', optional: true }] })); let q = (await action(id)).openId;
  is([await events(id), await logs(id), await sent(300), await steps(id)].map(each => (Array.isArray(each) ? each.map(line => line.replace(/q_\d+/, 'q_…')) : each)), [
    [
      'plan/q ask#1 {questions:[{id:a1,text:Which way?\\n[x],why:It matters,options:[Left,Right],suggest:1},{id:a2,text:Anything else?,options:[],optional:true}]} by Pga'
    ],
    [ 'Pga（API）流程「PLAN」出了 2 題（第 1 輪）', '平台（系統）狀態 待處理 → 待確認（流程）' ],
    [ 'Pga→Ben、Cat [通知] 這張卡「T」有 2 個問題想請你回答（第 1 輪，最多 2 輪）（Which way? x）。請開回答頁：/ask/q_…' ],
    'plan:ready end:pending'
  ]); assert.equal((await db.all("SELECT 1 FROM card_msgs c JOIN messages m ON m.id = c.message_id WHERE c.card_seq = ? AND m.request_id LIKE 'flowqa%'", await seqOf(id))).length, 1, '通知掛在卡片上');
  await no('409 WAITING_ANSWER', ...qa(pga, id, 'ask', Q('x'))); await no('409 WAITING_ANSWER', ...qa(ben, id, 'restate', points('x')));

  // ==================== 回答 ====================
  is([await mine(ben), await mine(cat), await mine(boss), await mine(out)].map(tidy), [ [ { kind: 'ask', cardId: '這張卡', count: 2, round: 1, maxRounds: 2 } ], [ { kind: 'ask', cardId: '這張卡', count: 2, round: 1, maxRounds: 2 } ], [], [] ]);
  is([tidy(await ok(...page(ben, q))), await ok(...page(viewer, q)).then(({ canAnswer, mine }) => [canAnswer, mine])].map(each => JSON.parse(JSON.stringify(each).replace(/q_\d+/g, 'q_…').replace(/\d{4}-[\d:T.-]+Z/g, '<time>'))), [
    {
      id: 'q_…',
      kind: 'ask',
      state: 'open',
      project: '預設專案',
      askedBy: { participantId: 'Pga', name: 'Pga' },
      round: 1,
      maxRounds: 2,
      at: '<time>',
      request: { title: 'T', text: 'Need a report' },
      questions: [
        { id: 'a1', text: 'Which way?\n[x]', why: 'It matters', options: [ 'Left', 'Right' ], suggest: 1 },
        { id: 'a2', text: 'Anything else?', options: [], optional: true }
      ],
      answeredBy: [],
      mine: { answered: false, answers: [], draft: [] },
      canAnswer: true,
      canConfirm: false
    },
    [ false, { answered: false, answers: [], draft: [] } ]
  ], '看得到專案的人都能看題目');
  await no('401 INVALID_TOKEN', ...page(null, q)); for (const args of [page(out, q), page(ben, 'q_999999'), page(ben, 'x')]) await no('404 NOT_FOUND', ...args); for (const path of ['draft', 'answer', 'confirm', 'fix']) { await no('403 HUMAN_ONLY', ...page(pga, q, path)); await no('403 FORBIDDEN', ...page(amy, q, path)); await no('401 INVALID_TOKEN', ...page(null, q, path)); await no('403 READ_ONLY', ...page(viewer, q, path)); await no('404 NOT_FOUND', ...page(out, q, path)); }
  for (const answers of [undefined, [{ id: 'zz', choice: 0 }], [{ id: 'a1', choice: 2 }], [{ id: 'a1', choice: 0 }, { id: 'a1', choice: 1 }], [{ id: 'a1', text: 'x'.repeat(1001) }], [{ id: 'a1' }, { id: 'a2' }, { id: 'a2' }]]) { await no('400 INVALID_REQUEST', ...page(ben, q, 'answer', { answers })); await no('400 INVALID_REQUEST', ...page(ben, q, 'draft', { answers })); } await no('400 INVALID_REQUEST', ...page(ben, q, 'answer', { answers: [{ id: 'a2', text: 'only optional' }] }));
  // 先存著：不檢查必答，一人一份，蓋掉舊的，別人看不到；送出就清掉
  await ok(...page(ben, q, 'draft', { answers: [{ id: 'a2', text: 'maybe' }] })); await ok(...page(ben, q, 'draft', { answers: [{ id: 'a1', choice: 0 }] })); is([await events(id), await logs(id), await sent(), (await ok(...page(ben, q))).mine, (await ok(...page(cat, q))).mine], [
    [ 'plan/q qdraft#<ask> {to:<ask>,items:[{id:a1,choice:0}]} by Ben' ],
    [],
    [],
    { answered: false, answers: [], draft: [ { id: 'a1', choice: 0 } ] },
    { answered: false, answers: [], draft: [] }
  ]);
  await interrupted('card_log', "NEW.text LIKE '%回答了%'", ...page(ben, q, 'answer', { answers: [{ id: 'a1', choice: 0, text: ' because ' }] })); is([await events(id), await logs(id), await sent(), await steps(id), (await db.all("SELECT 1 FROM card_step_events WHERE ev = 'qdraft'")).length, await mine(ben)], [ [ 'plan/q answer#<ask> {to:<ask>,items:[{id:a1,choice:0,text:because}]} by Ben' ], [ 'Ben（網頁）流程「PLAN」回答了第 1 輪的問題' ], [], 'plan:ready end:pending', 0, [] ], '還差 Cat，先不叫做的人'); await no('409 CLOSED', ...answer(ben, q, 1)); await no('409 CLOSED', ...page(ben, q, 'draft', { answers: [] }));
  await ok(...answer(cat, q, 'Neither')); is([await events(id), await sent(100), await action(id, pga).then(({ state, canWrite, canAsk }) => ({ state, canWrite, canAsk }))], [
    [ 'plan/q answer#<ask> {to:<ask>,items:[{id:a1,text:Neither}]} by Cat' ],
    [ 'Cat→Pga! [通知] 這張卡 第 1 輪的問題答好了，請看 card_get 的 next 接著做。' ],
    { state: 'answered', canWrite: true, canAsk: true }
  ]);
  // 同一個人同時送兩次、其中一位就算的時候兩個人同時送
  [id, q] = await opened('ask', Q('One?')); assert.deepEqual((await pair(answer(ben, q, 0), answer(ben, q, 1))).toSorted(), ['409 CLOSED', 'ok']); assert.equal((await events(id)).length, 1); assert.deepEqual(await pair(answer(cat, q, 0)), ['ok']);
  await asking(); [id, q] = await opened('ask', Q('One?')); assert.deepEqual((await pair(answer(ben, q, 0), answer(cat, q, 1))).toSorted(), ['409 CLOSED', 'ok']); assert.equal((await events(id)).length, 1);

  // ==================== 整理重點、確認、說不對、鎖版 ====================
  await asking({ mode: 'all', maxRounds: 2, confirm: [who(ben), who(lead)], noAnswer: 'escalate' }); id = await card(); for (const bad of [undefined, [], Array(21).fill({ text: 'x' }), [{ text: '' }], [{ text: 'x', assumed: 1 }]]) await no('400 INVALID_REQUEST', ...qa(pga, id, 'restate', { points: bad }));
  await ok(...qa(pga, id, 'restate', { points: [{ text: ' Do it left ' }, { text: 'Blue', assumed: true }] })); q = (await action(id)).openId; is([await events(id), await logs(id), (await sent(200)).map(line => line.replace(/q_\d+/, 'q_…')), await action(id).then(each => [each.state, each.roundsUsed])], [
    [ 'plan/q restate#1 {points:[{text:Do it left},{text:Blue,assumed:true}]} by Pga' ],
    [ 'Pga（API）流程「PLAN」整理成 2 點請人確認', '平台（系統）狀態 待處理 → 待確認（流程）' ],
    [ 'Pga→Ben、Lead [通知] 這張卡「T」需求整理成幾點了，請你確認（Do it left）。請開：/ask/q_…' ],
    [ 'confirming', 0 ]
  ], '沒問就直接整理');
  await no('403 FORBIDDEN', ...page(cat, q, 'confirm')); await no('400 INVALID_REQUEST', ...page(ben, q, 'fix')); await no('403 FORBIDDEN', ...page(cat, q, 'fix', { reason: 'x' })); await no('409 CLOSED', ...answer(ben, q, 0)); await no('409 WAITING_ANSWER', ...qa(pga, id, 'restate', points('x')));
  await ok(...page(ben, q, 'confirm')); is([await events(id), await logs(id), await sent(), await steps(id)], [ [ 'plan/q confirm#<restate> {to:<restate>} by Ben' ], [ 'Ben（網頁）流程「PLAN」確認整理的重點' ], [], 'plan:ready end:pending' ]); await no('409 CLOSED', ...page(ben, q, 'confirm'));
  // 現況：確認過的人不能再說不對；別人可以，這一則就作廢
  await no('409 CLOSED', ...page(ben, q, 'fix', { reason: 'x' })); await interrupted('card_log', "NEW.text LIKE '%說整理得不對%'", ...page(lead, q, 'fix', { reason: ' Not blue ' })); is([await events(id), await logs(id), await sent(120), await action(id, pga).then(each => [each.state, each.roundsUsed, each.openId, each.canWrite])], [
    [ 'plan/q fix#<restate> {to:<restate>}「Not blue」 by Lead' ],
    [ 'Lead（網頁）流程「PLAN」說整理得不對：Not blue', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Lead→Pga! [通知] 這張卡 有人說整理得不對，意見在卡上（card_get 的 actions），請改好再送。' ],
    [ 'fix', 1, null, true ]
  ]); await no('409 CLOSED', ...page(lead, q, 'confirm'));
  await ok(...qa(pga, id, 'restate', points('Left', 'Red'))); await drain(id); const old = q; q = (await action(id)).openId; await no('409 CLOSED', ...page(ben, old, 'confirm')); assert.equal((await ok(...page(ben, old))).state, 'closed'); await ok(...page(ben, q, 'confirm')); await drain(id);
  await interrupted('card_step_events', "NEW.ev = 'lock'", ...page(lead, q, 'confirm')); is([await events(id), await logs(id), await sent(120), await steps(id), tidy((await view(id)).flowV2.requirement).version], [
    [ 'plan/q confirm#<restate> {to:<restate>} by Lead', 'plan/q lock#<restate> {to:<restate>,by:[Ben,Lead],version:1,points:[{text:Left},{text:Red}]} by Lead' ],
    [ 'Lead（網頁）流程「PLAN」確認整理的重點', 'Lead（網頁）流程「PLAN」需求鎖版：第 1 版', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Lead→Pga! [通知] 這張卡 整理的重點確認好了，請看 card_get 的 next 接著做。' ],
    'plan:ready end:pending',
    1
  ]); await no('409 CLOSED', ...page(lead, q, 'confirm')); await no('409 CLOSED', ...page(lead, q, 'fix', { reason: 'x' })); await no('409 ACTION_DONE', ...qa(pga, id, 'restate', points('x')));
  // 同時確認：兩位都算、只鎖一次；一個確認一個說不對：先到的算
  const restated = () => opened('restate', points('Left')); [id, q] = await restated(); assert.deepEqual(await pair(page(ben, q, 'confirm'), page(lead, q, 'confirm')), ['ok', 'ok']); is((await events(id)).map(each => each.replace(/by:\[[^\]]+\]/, 'by:[…]').replace(/ by \w+$/, '')), [
    'plan/q confirm#<restate> {to:<restate>}',
    'plan/q confirm#<restate> {to:<restate>}',
    'plan/q lock#<restate> {to:<restate>,by:[…],version:1,points:[{text:Left}]}'
  ]);
  [id, q] = await restated(); assert.deepEqual((await pair(page(ben, q, 'confirm'), page(ben, q, 'confirm'))).toSorted(), ['409 CLOSED', 'ok']); assert.equal((await events(id)).length, 1); [id, q] = await restated(); assert.deepEqual((await pair(page(ben, q, 'fix', { reason: 'a' }), page(lead, q, 'fix', { reason: 'b' }))).toSorted(), ['409 CLOSED', 'ok']); assert.equal((await events(id)).length, 1);

  // ==================== 次數用完、負責人決定 ====================
  id = await card(); for (let i = 0; i < 3; i++) { await ok(...qa(pga, id, 'restate', points('Try ' + i))); q = (await action(id)).openId; await drain(id); await ok(...page(ben, q, 'fix', { reason: 'No ' + i })); } is([await events(id), await logs(id), await sent(200), await action(id).then(each => [each.state, each.escalated, each.roundsUsed]), await mine(lead).then(tidy), await mine(ben)], [
    [ 'plan/q fix#<restate> {to:<restate>}「No 2」 by Ben', 'plan/q escalate#<restate> {why:rounds,to:<restate>}「說不對的次數用完了」 by Ben' ],
    [ 'Ben（網頁）流程「PLAN」說整理得不對：No 2', '平台（系統）狀態 待確認 → 進行中（流程）', 'Ben（網頁）流程「PLAN」說不對的次數用完了，找專案負責人決定', '平台（系統）狀態 進行中 → 待確認（流程）' ],
    [ 'Pga→Boss、Lead [通知] 這張卡「PLAN」說不對的次數用完了，停在這一步，請打開卡片決定：再給一次、放行，或整張停掉。 ／ （平台自動提醒）' ],
    [ 'escalated', 'rounds', 3 ],
    [ { kind: 'escalated', cardId: '這張卡', why: 'rounds', round: 2, maxRounds: 2 }, { kind: 'restate', cardId: '這張卡', round: 1, maxRounds: 2 } ],
    []
  ]);
  await no('409 ESCALATED', ...qa(pga, id, 'restate', points('x'))); for (const by of [amy, ben]) await no('403 FORBIDDEN', ...decide(by, id, 'retry')); await no('400 INVALID_REQUEST', ...decide(lead, id, 'x')); for (const choice of ['release', 'stop']) await no('400 INVALID_REQUEST', ...decide(lead, id, choice));
  await interrupted('card_log', "NEW.text LIKE '%負責人決定%'", ...decide(lead, id, 'retry')); is([await events(id), await logs(id), await sent(120), await action(id).then(each => [each.state, each.maxRounds])], [
    [ 'plan/q retry {why:rounds,to:<restate>} by Lead' ],
    [ 'Lead（網頁）流程「PLAN」負責人決定：再給一次', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Lead→Pga! [通知] 這張卡 負責人決定好了，請看 card_get 的 next 接著做。' ],
    [ 'fix', 3 ]
  ]); await no('409 NOT_ESCALATED', ...decide(lead, id, 'retry'));
  await ok(...qa(pga, id, 'restate', points('Four'))); await ok(...page(ben, (await action(id)).openId, 'fix', { reason: 'No' })); await drain(id); assert.deepEqual((await pair(decide(lead, id, 'release', { reason: 'Enough' }), decide(boss, id, 'release', { reason: 'Enough' }))).toSorted(), ['409 NOT_ESCALATED', 'ok']); is([(await events(id)).map(each => each.replace(/Lead|Boss/g, '負責人')), await steps(id), (await view(id)).flowV2.requirement.points], [
    [
      'plan/q release {why:rounds,to:<restate>}「Enough」 by 負責人',
      'plan/q lock#<restate> {to:<restate>,by:[負責人],version:1,points:[{text:Four}],release:true}「Enough」 by 負責人'
    ],
    'plan:ready end:pending',
    [ { text: 'Four' } ]
  ]);
  id = await card(); for (let i = 0; i < 3; i++) { await ok(...qa(pga, id, 'restate', points('Try'))); await ok(...page(ben, (await action(id)).openId, 'fix', { reason: 'No' })); } await drain(id); await ok(...decide(lead, id, 'stop', { reason: 'Drop it' })); is([await events(id), await sent(), await steps(id)], [ [ 'plan/q stop {why:rounds,to:<restate>}「Drop it」 by Lead' ], [], 'plan:stuck end:pending' ], '停掉不通知任何人'); await no('403 FORBIDDEN', ...qa(pga, id, 'restate', points('x')));
  // 問題的輪數：問兩輪就只能整理
  await asking({ maxRounds: 1 }); [id, q] = await opened('ask', Q('One?')); await ok(...answer(ben, q, 0)); await no('409 ROUNDS_USED', ...qa(pga, id, 'ask', Q('Two?'))); await asking({ maxRounds: 2, restate: false }); [id, q] = await opened('ask', Q('One?')); await no('400 INVALID_REQUEST', ...qa(pga, id, 'restate', points('x'))); await ok(...answer(ben, q, 0)); is([await steps(id), await action(id, pga).then(each => [each.state, each.canAsk, each.confirmers.length])], [ 'plan:ready end:pending', [ 'done', true, 0 ] ], '不用整理：答完就算做完，還能再問'); await ok(...qa(pga, id, 'ask', Q('Two?'))); assert.equal((await action(id)).state, 'waiting');

  // ==================== 開新版 ====================
  await intake(); [id, q] = await opened('draft', { text: ' The draft ' }); for (const body of [{ text: '' }, { text: 'x'.repeat(4001) }, {}]) await no('409 WAITING_ANSWER', ...qa(pga, id, 'draft', body)); await ok(...page(ben, q, 'confirm')); is([await events(id), await logs(id), await sent(120), await steps(id)], [
    [
      'plan/q confirm#<draft> {to:<draft>} by Ben',
      'plan/q lock#<draft> {to:<draft>,by:[Ben],version:1,text:The draft} by Ben',
      'end/owner ask {to:Amy}「Pga」 by 平台',
      'end/doer ask {to:Amy} by 平台'
    ],
    [ 'Ben（網頁）流程「PLAN」確認收件草稿', 'Ben（網頁）流程「PLAN」需求鎖版：第 1 版', '平台（系統）流程轉給 Amy（輪到「END」）', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Ben→Amy! [通知] 這張卡「END」輪到你做。 ／ 做完打開這張卡，在流程那一步按「標完成」。 ／ 交齊、標完成就算做完。 ／ （平台自動發）' ],
    'plan:done end:ready'
  ], '只有收件的步驟，確認完就完成');
  for (const by of [amy, cat]) await no('403 FORBIDDEN', ...renew(by, id)); await no('400 INVALID_REQUEST', ...renew(ben, id, ' ')); await interrupted('card_log', "NEW.text LIKE '%需求開新版%'", ...renew(ben, id)); is([await events(id), await logs(id), await sent(120), await steps(id), (await view(id)).flowV2.versions.map(each => [each.version, each.void === true])], [
    [ 'plan/- version {requirement:1,range:[plan,end]}「Changed」 by Ben', 'plan/owner ask {to:Pga}「Amy」 by 平台', 'plan/doer ask {to:Pga} by 平台' ],
    [ 'Ben（網頁）需求開新版（第 1 版之後）：從「PLAN」重來，後面的點頭作廢：Changed', '平台（系統）流程轉給 Pga（輪到「PLAN」）' ],
    [
      'Ben→Pga! [通知] 這張卡 需求要開新版，原因在卡上，請看 card_get 的 next 重新整理給人確認。',
      'Ben→Pga! [通知] 這張卡「PLAN」輪到你做。 ／ 先做「先問問題／收件整理」（aigile_step_ask，做法看 workflow.next 這一步的 actions），人回答、確認完才標完成。 ／ 做完標完成：aigile_step_don'
    ],
    'plan:ready end:pending',
    [ [ 1, true ] ]
  ]); await no('409 NOT_LOCKED', ...renew(ben, id));
  await ok(...qa(pga, id, 'draft', { text: 'Second' })); await ok(...page(ben, (await action(id)).openId, 'confirm')); is((await view(id)).flowV2.versions.map(each => [each.version, each.text, each.void === true]), [ [ 1, 'The draft', true ], [ 2, 'Second', false ] ]); await ok(...act(amy, id, 'steps', { stepId: 'end', status: 'done' })); await no('403 FORBIDDEN', ...renew(ben, id)); await drain(id); await ok(...renew(lead, id)); is([await steps(id), (await db.get('SELECT status FROM cards WHERE seq = ?', await seqOf(id))).status], [ 'plan:ready end:pending', '進行中' ], '後面做過之後只有負責人能開，結案的卡重新打開');
  // 不想要草稿：說不對就重寫；草稿長度
  id = await card(); for (const text of ['', ' ', 'x'.repeat(4001), 5]) await no('400 INVALID_REQUEST', ...qa(pga, id, 'draft', { text })); await ok(...qa(boss, id, 'draft', { text: 'By a person' })); await drain(id); await ok(...page(ben, (await action(id)).openId, 'fix', { reason: 'No' })); is([await events(id), await sent(100)], [ [ 'plan/q fix#<draft> {to:<draft>}「No」 by Ben' ], [ 'Ben→Pga! [通知] 這張卡 有人說整理得不對，意見在卡上（card_get 的 actions），請改好再送。' ] ], '人出的題：通知卡片負責人');

  // ==================== 代理確認 ====================
  const delegate = (by, to, hours) => ok(by, '/api/me/delegation', 'PUT', to ? { toId: to.id, until: new Date(clock + hours * HOUR).toISOString() } : { end: true });
  const archive = () => db.run("UPDATE cards SET status = '已封存'"); await archive(); await asking({ mode: 'all', confirm: [who(ben), who(lead)], noAnswer: 'escalate' }); await delegate(ben, cat, 100); [id, q] = await opened('restate', points('Left')); is([await ok(...page(cat, q)).then(({ canConfirm, delegated }) => [canConfirm, delegated.ownerName]), (await mine(cat)).length], [ [ true, 'Ben' ], 1 ]); await ok(...page(cat, q, 'confirm')); is([(await events(id)).map(each => each.replace(/delegation_\w+/, 'delegation_…')), await logs(id)], [ [ 'plan/q confirm#<restate> {to:<restate>,onBehalf:Ben,delegationId:delegation_…} by Cat' ], [ 'Cat（網頁）流程「PLAN」確認整理的重點（Cat 代 Ben）' ] ]); await no('409 CLOSED', ...page(ben, q, 'confirm')); await no('409 CLOSED', ...page(cat, q, 'confirm'));
  later(DAY); await kit.app.runScheduled({ force: true }); is([await events(id), (await sent(200)).map(line => line.replace(/q_\d+/, 'q_…'))], [ [ 'plan/q qaRemind#<restate> by 平台' ], [ 'Pga→Ben、Lead [通知] 這張卡「T」還在等你確認（Need a report）。請開：/ask/q_… ／ （平台自動提醒）' ] ], '現況：Cat 已經替 Ben 確認，還是又提醒 Ben'); await ok(...page(lead, q, 'confirm')); is([(await events(id)).at(-1), await steps(id)], [ 'plan/q lock#<restate> {to:<restate>,by:[Ben,Lead],version:1,points:[{text:Left}]} by Lead', 'plan:ready end:pending' ]); await delegate(ben);

  // ==================== 提醒 ====================
  const second = createApp({ db, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0' } });
  const remind = async (...apps) => { later(1); return (await Promise.all((apps.length ? apps : [kit.app]).map(app => app.runScheduled({ force: true })))).reduce((sum, { flowQa }) => sum + flowQa, 0); }, clean = lines => lines.map(line => line.replace(/q_\d+/, 'q_…'));
  await archive(); await asking({ mode: 'all', confirm: [who(lead)], noAnswer: 'escalate' }); [id, q] = await opened('ask', Q('One?')); await ok(...answer(ben, q, 0)); await drain(id); later(DAY - MINUTE); assert.equal(await remind(), 0); later(MINUTE); assert.equal(await remind(kit.app, second), 1, '兩台同時只提醒一次'); is([await events(id), await logs(id), clean(await sent(200))], [ [ 'plan/q qaRemind#<ask> by 平台' ], [ '平台（系統）流程「PLAN」1 天沒人回答，提醒一次' ], [ 'Pga→Cat [通知] 這張卡「T」還在等你回答問題（Need a report）。請開：/ask/q_… ／ （平台自動提醒）' ] ], '答過的不提醒'); assert.equal(await remind(), 0);
  later(DAY - MINUTE); assert.equal(await remind(), 0); later(MINUTE); assert.equal(await remind(kit.app, second), 1); is([await events(id), await logs(id), await sent(200)], [
    [ 'plan/q escalate#<ask> {why:noAnswer,to:<ask>}「問題 2 天沒人回答」 by 平台' ],
    [ '平台（系統）流程「PLAN」問題 2 天沒人回答，找專案負責人決定' ],
    [ 'Pga→Boss、Lead [通知] 這張卡「PLAN」問題 2 天沒人回答，停在這一步，請打開卡片決定：再給一次、放行，或整張停掉。 ／ （平台自動提醒）' ]
  ]); assert.equal(await remind(), 0); await no('409 CLOSED', ...answer(cat, q, 0)); await ok(...decide(lead, id, 'retry')); is([await events(id), clean(await sent(200)), await action(id).then(each => [each.state, each.maxRounds])], [ [ 'plan/q retry {why:noAnswer,to:<ask>} by Lead' ], [ 'Lead→Ben、Cat [通知] 這張卡「T」還在等你回答（Need a report）。請開：/ask/q_…' ], [ 'waiting', null ] ], '現況：已經答過的 Ben 也收到「還在等你回答」'); later(DAY); assert.equal(await remind(), 1, '再給一次就重新算'); await drain(id); later(DAY); await remind(); await drain(id);
  await ok(...decide(lead, id, 'release', { reason: 'Use the suggestion' })); is([await events(id), clean(await sent(150)), await action(id).then(each => [each.state, each.rounds[0].assumed])], [
    [ 'plan/q release {why:noAnswer,to:<ask>}「Use the suggestion」 by Lead', 'plan/q assume#<ask> {to:<ask>}「Use the suggestion」 by Lead' ],
    [ 'Lead→Pga! [通知] 這張卡 負責人決定好了，請看 card_get 的 next 接著做。' ],
    [ 'answered', true ]
  ]);
  // 整理好的沒人確認：也是一天提醒、兩天找負責人；放行就鎖版
  await drain(id); await ok(...qa(pga, id, 'restate', points('Left'))); await drain(id); later(DAY); assert.equal(await remind(), 1); is(clean(await sent(100)), [ 'Pga→Lead [通知] 這張卡「T」還在等你確認（Need a report）。請開：/ask/q_… ／ （平台自動提醒）' ]); await drain(id); later(DAY); assert.equal(await remind(), 1); is([await events(id), (await action(id)).escalated], [ [ 'plan/q escalate#<restate> {why:noConfirm,to:<restate>}「整理好的內容 2 天沒人確認」 by 平台' ], 'noConfirm' ]); await ok(...decide(lead, id, 'release', { reason: 'Fine' })); is([await events(id), await steps(id)], [
    [
      'plan/q release {why:noConfirm,to:<restate>}「Fine」 by Lead',
      'plan/q lock#<restate> {to:<restate>,by:[Lead],version:1,points:[{text:Left}],release:true}「Fine」 by Lead'
    ],
    'plan:ready end:pending'
  ]);
  // 先照建議做：兩天後自動標成假設，兩台同時只做一次；沒設就一直等
  await archive(); await asking({ noAnswer: 'assume' }); [id, q] = await opened('ask', Q('One?')); await asking(); const [silent] = await opened('ask', Q('Two?')); later(2 * DAY); assert.equal(await remind(kit.app, second), 1); is([await events(id), await logs(id), await sent(150), (await action(id, pga)).state], [
    [ 'plan/q assume#<ask> {to:<ask>}「2 天沒人回答，先照建議做」 by 平台' ],
    [ '平台（系統）流程「PLAN」2 天沒人回答，先照建議做，標成假設', '平台（系統）狀態 待確認 → 進行中（流程）' ],
    [ 'Boss→Pga! [通知] 這張卡 問題 2 天沒人回答，先照建議做；請看 card_get 的 next 整理重點，照建議的那幾點標 assumed。 ／ （平台自動提醒）' ],
    'answered'
  ], '超過兩天就不先提醒'); assert.deepEqual([await events(silent), await remind()], [[], 0]);
  await ok(...qa(pga, id, 'restate', points('Left'))); await drain(id); later(3 * DAY); assert.equal(await remind(), 0, '整理好的沒人確認：這種設定不提醒');
  // 結案的不提醒；現況：暫停中、人工改過狀態的卡照樣提醒，也照樣能回答
  await archive(); await asking({ noAnswer: 'escalate' }); const [paused, pausedQ] = await opened('ask', Q('One?')), [manual] = await opened('ask', Q('One?')), [gone] = await opened('ask', Q('One?')); await ok(...act(lead, paused, 'flow-pause', { paused: true, reason: 'Wait', notifyIds: [] })); await ok(lead, '/api/cards/' + manual, 'PATCH', { status: '受阻', statusReason: 'Manual', version: (await ok(lead, '/api/cards/' + manual)).version }); await ok(...act(lead, gone, 'flow-jump', { stepId: '__close__', reason: 'Done' })); for (const each of [paused, manual, gone]) await drain(each);
  later(DAY); assert.equal(await remind(), 2); is([await events(paused), await events(manual), await events(gone)], [ [ 'plan/q qaRemind#<ask> by 平台' ], [ 'plan/q qaRemind#<ask> by 平台' ], [] ]); await ok(...answer(ben, pausedQ, 0)); is([(await events(paused)).length, (await sent(100)).filter(line => /答好了/.test(line))], [ 1, [ 'Ben→Pga! [通知] 這張卡 第 1 輪的問題答好了，請看 card_get 的 next 接著做。' ] ]);
  // 上游改版、等人選的時候：出題擋住；現況：已經出的題照樣能回答
  await archive(); const [waiting, waitingQ] = await opened('ask', Q('One?')); for (const [ev, value] of [['stage', { from: await seqOf(manual), flow: 'Flow' }], ['revise', { from: await seqOf(manual), n: 1, kind: 'content', note: 'New', state: 'doing' }]]) await db.run("INSERT INTO card_step_events (card_seq, step_id, ev, value, by_id, at) VALUES (?, '_stage', ?, ?, ?, ?)", await seqOf(waiting), ev, JSON.stringify(value), boss.id, new Date().toISOString());
  await no('409 UPSTREAM_CHANGED', ...qa(pga, waiting, 'restate', points('x'))); await drain(waiting); await ok(...answer(ben, waitingQ, 0)); is(await events(waiting), [ 'plan/q answer#<ask> {to:<ask>,items:[{id:a1,choice:0}]} by Ben' ]);
  // 一張壞掉，別張照樣
  await archive(); const [bad] = await opened('ask', Q('One?')), [good] = await opened('ask', Q('One?')); await db.run("UPDATE card_flows SET snapshot = '{\"actions\":[{' WHERE card_seq = ?", await seqOf(bad)); later(DAY); const printed = [], { error } = console; console.error = (...args) => printed.push(String(args[0])); try { assert.equal(await remind(), 1); } finally { console.error = error; } is([printed, (await events(good)).length], [ [ 'flow qa reminder failed:' ], 1 ]);

  console.log('flow-questions-contract-test：全部通過');
} finally { await kit.close(); }
