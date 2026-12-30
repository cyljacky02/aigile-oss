// 建卡、改卡、批次改狀態、看板搬移、自動封存：回應內容、錯誤代碼、檢查順序、紀錄、訊息。
// 用法：node scripts/card-writing-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('card-writing-contract', { archiveEveryMs: '0' });
const { db, call, ok, fails, note, person, ai } = kit;
const A = '預設專案', B = '第二專案', NOTE = '人類紀錄';
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), viewer = await person('Viewer', [A]), out = await person('Out', []);
  const bot = await ai(lead, 'Bot', [A]), other = await ai(amy, 'Other', [A]), far = await ai(lead, 'Far', [B]);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }] });
  let made = 0;
  const create = (more = {}, who = lead) => [who, '/api/cards', 'POST', { project: A, title: `Card ${++made}`, requestId: `card-${made}`, ...more }];
  const newCard = async (...args) => (await ok(...create(...args))).cardId;
  const at = (id, path = '') => `/api/cards/${id}${path}`;
  const version = async id => (await ok(lead, at(id))).version;
  const edit = (id, body, who = lead) => [who, at(id), 'PATCH', body];
  const rowOf = async id => db.get('SELECT * FROM cards WHERE project = ? AND proj_no = ?', id.startsWith('SEC') ? B : (await ok(lead, at(id))).project, Number(id.split('-').at(-1)));
  /** 資料庫裡的卡、紀錄、送出的訊息 */
  const saved = async (what, id) => {
    const { seq, uid, board_order: _, request_id: __, ...card } = await rowOf(id);
    note(what, { card, log: await db.all('SELECT by_id, via, text FROM card_log WHERE card_seq = ? ORDER BY id', seq), messages: await db.all('SELECT m.text, m.author_id, m.project FROM card_msgs cm JOIN messages m ON m.id = cm.message_id WHERE cm.card_seq = ? ORDER BY m.seq', seq) });
  };

  // ---------- 建卡：檢查順序 ----------
  for (const body of [{}, { requestId: '' }, { requestId: 5 }, { requestId: 'x'.repeat(129) }]) await fails(400, 'INVALID_REQUEST', lead, '/api/cards', 'POST', body);
  await fails(400, 'INVALID_REQUEST', lead, '/api/cards', 'POST', { requestId: 'p1', title: 'No project' });
  await ok(amy, '/api/cards', 'POST', { requestId: 'p2', title: 'Default project' });
  await call(out, '/api/cards', 'POST', { requestId: 'p3', title: 'No project' });
  for (const project of ['Nope', 5]) await call(...create({ project }));
  await call(...create({ project: B }, amy));
  await call(...create({}, out));
  await call(...create({}, viewer));
  for (const more of [{ type: 'Bug' }, { type: null }, { title: undefined }, { title: '  ' }, { title: 'x'.repeat(101) }, { reason: 'x'.repeat(501) }, { criteria: 'x'.repeat(501) }, { next: 'x'.repeat(301) }, { blocker: 'x'.repeat(301) }, { ownerId: 'nobody' }, { ownerId: 'system' }, { status: 'Open' }, { status: '已完成' }, { status: '已封存' }, { waitForId: 'nobody' }, { deciderId: lead.id }, { question: 'Why?' }, { options: ['a'] }, { ownerId: out.id }, { waitForId: out.id }, { ownerId: far.id }, { messageIds: ['msg_nope'] }]) await call(...create(more));
  await call(...create({ type: NOTE }, bot));
  await call(...create({ ownerId: other.id }, bot));
  await call(...create({ type: NOTE, ownerId: bot.id }));
  await call(...create({ type: NOTE, waitForId: bot.id }));
  // 每種類型、每個欄位
  const talk = await ok(lead, '/api/messages', 'POST', { project: A, text: 'Please fix it', requestId: 'talk' });
  const full = await newCard({ type: '工作', reason: ' why ', next: ' next ', blocker: ' stuck ', criteria: ' done when ', ownerId: bot.id, waitForId: amy.id, status: '進行中', messageIds: [talk.messageId, talk.messageId] });
  await saved('full', full);
  for (const [type, more] of [['工作', {}], ['阻塞', {}], [NOTE, {}], ['工作', { status: '待確認', waitForId: lead.id }], ['阻塞', { ownerId: amy.id }]]) await saved(type, await newCard({ type, ...more }));
  await ok(...create({ ownerId: null, waitForId: '' }));
  // 重送
  const again = { project: A, title: 'Again', requestId: 'again' };
  await ok(lead, '/api/cards', 'POST', again);
  await ok(lead, '/api/cards', 'POST', { ...again, title: 'Changed' });
  await ok(amy, '/api/cards', 'POST', again);
  // AI：自己負責、同標題 30 分鐘內回原卡、錯字提醒
  const own = await newCard({ title: 'By the bot', ownerId: bot.id }, bot);
  await ok(bot, '/api/cards', 'POST', { project: A, title: 'By the bot', requestId: 'twin' });
  await ok(bot, '/api/cards', 'POST', { project: A, title: 'By the bot', requestId: 'twin' });
  await ok(...create({ title: '修正登陸頁面？？？？ \\n \\n', reason: '測試\\n測試', next: 'ï¿½' }, bot));
  await saved('by the bot', own);

  // ---------- 決策卡 ----------
  const decide = (more = {}, who = lead) => create({ type: '決策', question: 'Which one?', ...more }, who);
  for (const more of [{ status: '待處理' }, { deciderId: bot.id }, { deciderId: 'nobody' }, { question: ' ' }, { question: 'x'.repeat(201) }, { recommendation: 'x'.repeat(501) }, { impact: 'x'.repeat(201) }, { afterNext: 'x'.repeat(301) }, { options: ['a', 'b', 'c', 'd', 'e'] }, { options: ['x'.repeat(41)] }, { options: ['不同意'] }, { options: ['要求補充'] }]) await call(...decide(more));
  const choice = await newCard({ type: '決策', question: ' Which? ', recommendation: ' A ', impact: ' big ', afterNext: ' go ', options: 'A\nB\n\nA', deciderId: amy.id });
  await saved('decision', choice);
  await saved('decision by an AI', (await ok(...decide({ deciderId: undefined }, bot))).cardId);
  await saved('decision without a question', (await ok(...decide({ question: undefined, options: undefined, waitForId: out.id }))).cardId);

  // ---------- 範本 ----------
  const templates = `/api/projects/${A}/card-templates`;
  const listed = await ok(lead, templates);
  for (const tpl of listed.items ?? listed.templates ?? []) {
    await ok(...create({ templateId: tpl.id, title: `From ${tpl.id}` }));
    await ok(...create({ template: tpl.name, title: `From ${tpl.name}`.slice(0, 90), reason: 'Mine', criteria: 'Mine' }, bot));
  }
  await ok(...create({ template: 'No such template' }));
  await ok(...create({ template: 'No such template', templateId: ' ' }, bot));
  note('template use', (await ok(lead, templates)));

  // ---------- 改卡：身分、版本、每個欄位 ----------
  const plainCard = await newCard({ status: '待處理' });
  await fails(404, 'NOT_FOUND', ...edit('MAIN-9999', { title: 'x' }));
  await fails(404, 'NOT_FOUND', ...edit('nope', { title: 'x' }));
  for (const who of [out, viewer, bot]) await call(...edit(plainCard, { title: 'x' }, who));
  await fails(409, 'CONFLICT', ...edit(plainCard, { title: 'x', version: 99 }));
  for (const body of [{ title: '' }, { title: null }, { title: 'x'.repeat(101) }, { reason: 'x'.repeat(501) }, { next: 'x'.repeat(301) }, { blocker: 'x'.repeat(301) }, { criteria: 'x'.repeat(501) }, { project: 'Nope' }, { type: 'Bug' }, { type: '決策' }, { ownerId: 'nobody' }, { ownerId: out.id }, { waitForId: 'nobody' }, { waitForId: out.id }, { status: 'Open' }, { status: 'Open', title: 'x' }, { statusReason: 5, status: '進行中' }, { statusReason: 'x'.repeat(501), status: '進行中' }, { question: 'x' }, { options: ['a'] }, { deciderId: lead.id }]) await call(...edit(plainCard, body));
  await ok(...edit(plainCard, {}));
  await ok(...edit(plainCard, { title: `Card ${made}`, version: await version(plainCard) }));
  await ok(...edit(plainCard, { title: ' New title ', reason: 'r', next: 'n', blocker: 'b', criteria: 'c', version: await version(plainCard) }));
  await ok(...edit(plainCard, { reason: null, criteria: '' }));
  await ok(...edit(plainCard, { ownerId: amy.id }));
  await ok(...edit(plainCard, { ownerId: amy.id, waitForId: lead.id, blocker: 'Waiting for a key' }));
  await ok(...edit(plainCard, { ownerId: bot.id, waitForId: null }));
  await ok(...edit(plainCard, { ownerId: null, waitForId: amy.id }));
  await ok(...edit(plainCard, { type: '阻塞' }));
  await saved('edited', plainCard);
  // AI：認領、改自己的、不能轉給別人
  const free = await newCard({ status: '待處理' }), busy = await newCard({ status: '進行中' }), diary = await newCard({ type: NOTE });
  await call(...edit(free, { ownerId: other.id }, bot));
  await call(...edit(busy, { ownerId: bot.id }, bot));
  await call(...edit(choice, { ownerId: bot.id }, bot));
  await ok(...edit(free, { ownerId: bot.id, status: '進行中', next: 'On it' }, bot));
  await call(...edit(free, { title: 'x' }, other));
  await call(...edit(free, { ownerId: other.id }, bot));
  await call(...edit(free, { project: B }, bot));
  await call(...edit(free, { type: NOTE }, bot));
  await ok(...edit(free, { next: '測試\\n換行', blocker: 'ï¿½' }, bot));
  await ok(...edit(free, { status: '待確認' }, bot));
  await fails(403, 'ASSIGN_OTHERS', ...edit(free, { ownerId: null }, bot));
  await ok(...edit(free, { ownerId: null }));
  await call(...edit(free, { status: '進行中' }, bot));
  await saved('claimed', free);
  const drafted = await newCard({ status: '待處理' }, bot); // AI 建的、沒人負責
  await ok(...edit(drafted, { next: 'Mine to edit' }, bot));
  await fails(403, 'NOT_CARD_OWNER', ...edit(drafted, { status: '進行中' }, bot));
  await fails(403, 'NOT_CARD_OWNER', ...edit(drafted, { status: '進行中', next: 'Both' }, bot));

  // ---------- 狀態 ----------
  const states = ['待整理', '待處理', '進行中', '待確認', '受阻', '已完成', '已封存'];
  const walk = await newCard({ ownerId: bot.id }), pair = await newCard({ ownerId: bot.id });
  for (const from of states) for (const to of states) { // 每一種換法；單獨改和跟別的欄位一起改
    await call(...edit(walk, { status: from }));
    await call(...edit(walk, { status: to, statusReason: ' because ' }));
    await call(...edit(pair, { status: from }, bot));
    await call(...edit(pair, { status: to, next: `${from} to ${to}` }, bot));
  }
  await saved('every status, human', walk);
  await saved('every status, AI', pair);
  // 決策卡：不能直接完成；重開會撤回決定
  await fails(400, 'USE_DECIDE', ...edit(choice, { status: '已完成' }));
  await fails(400, 'TYPE_LOCKED', ...edit(choice, { type: '工作' }));
  for (const body of [{ question: '' }, { question: 'x'.repeat(201) }, { options: ['不同意'] }, { deciderId: bot.id }, { waitForId: out.id }]) await call(...edit(choice, body));
  await ok(...edit(choice, { question: 'Which now?', recommendation: 'B', impact: 'small', afterNext: 'stop', options: ['B', 'C'] }));
  await ok(...edit(choice, { question: 'Which now?', options: ['B', 'C'] }));
  await ok(...edit(choice, { deciderId: lead.id }));
  await ok(...edit(choice, { waitForId: amy.id }));
  await ok(...edit(choice, { waitForId: lead.id, deciderId: amy.id }));
  const asked = (await ok(...decide({ deciderId: amy.id }, bot))).cardId;
  await fails(403, 'FORBIDDEN', ...edit(asked, { deciderId: lead.id }, bot));
  await call(amy, at(asked, '/decide'), 'POST', { result: '要求補充', note: 'More please' });
  await ok(...edit(asked, { recommendation: 'Here is more' }, bot));
  await ok(amy, at(asked, '/decide'), 'POST', { result: '不同意', note: 'No' });
  await fails(409, 'DECIDED', ...edit(asked, { question: 'Again?' }));
  await ok(...edit(asked, { status: '待確認' }));
  await saved('decision reopened', asked);

  // ---------- 換專案 ----------
  const mover = await newCard({ ownerId: amy.id });
  await fails(400, 'PROJECT_MISMATCH', ...edit(mover, { project: B }));
  const moved = await ok(...edit(mover, { project: B, ownerId: lead.id }));
  await ok(lead, at(mover)); // 舊卡號還找得到
  await newCard(); // 用過的號不回收
  await ok(...edit(moved.cardId, { project: A }));
  await ok(lead, at(moved.cardId));
  const waits = await newCard({ waitForId: amy.id });
  await fails(400, 'PROJECT_MISMATCH', ...edit(waits, { project: B }));
  await ok(...edit(waits, { project: B, waitForId: lead.id }));
  await call(...edit(await newCard({ ownerId: amy.id }, amy), { project: B, ownerId: null }, amy));
  note('moved numbers', await db.all("SELECT key, value FROM app_settings WHERE key LIKE 'cardmoved:%' OR key LIKE 'pnomax:%' ORDER BY key"));

  // ---------- 人類紀錄 ----------
  const target = await newCard(), elsewhere = await newCard({ project: B });
  for (const body of [{ title: 'x' }, { status: '已完成' }, { status: '已完成', mergedInto: 'nope' }, { status: '已完成', mergedInto: diary }, { status: '已完成', mergedInto: elsewhere }, { status: '已完成', mergedInto: target, next: 'x' }, { status: '進行中', mergedInto: target }]) await call(...edit(diary, body, bot));
  await call(...edit(diary, { ownerId: bot.id }));
  await ok(...edit(diary, { status: '已完成', mergedInto: target, version: 1 }, bot));
  await fails(409, 'ALREADY_DONE', ...edit(diary, { status: '已完成', mergedInto: target }, bot));
  await saved('note merged', diary);
  for (const publishNotes of [undefined, true, false]) {
    const id = await newCard({ type: NOTE });
    await ok(lead, at(id, '/notes'), 'POST', { text: 'Private thought', requestId: `thought-${publishNotes}` });
    await ok(...edit(id, { type: '工作', ...(publishNotes === undefined ? {} : { publishNotes }) }));
    await ok(lead, at(id));
    await saved(`publishNotes ${publishNotes}`, id);
  }
  await fails(400, 'HUMAN_NOTE_HUMANS', ...edit(await newCard({ ownerId: bot.id }), { type: NOTE }));
  await ok(...edit(await newCard({ ownerId: amy.id }), { type: NOTE }));

  // ---------- 批次改狀態 ----------
  const batch = (body, who = lead) => [who, '/api/cards/batch-status', 'POST', body];
  const [b1, b2, b3] = [await newCard(), await newCard({ type: '決策', question: 'Q?' }), await newCard()];
  const one = [{ id: b1, version: await version(b1) }];
  await fails(403, 'HUMAN_ONLY', ...batch({ cards: one, status: '進行中' }, bot));
  for (const body of [{ cards: one }, { cards: one, status: 'Open' }, { cards: one, status: '已完成' }, { cards: one, status: '進行中', statusReason: 5 }, { status: '進行中' }, { cards: [], status: '進行中' }, { cards: Array(51).fill(one[0]), status: '進行中' }]) await fails(400, 'INVALID_REQUEST', ...batch(body));
  await call(...batch({ cards: one, status: '進行中' }, viewer));
  await ok(...batch({ cards: [...one, { id: b2, version: await version(b2) }, { id: b3, version: 99 }, { id: b3 }, { id: 5, version: 1 }, { id: 'nope', version: 1 }, null], status: '已完成', statusReason: ' Shipped ' }));
  await ok(...batch({ cards: [{ id: b1, version: await version(b1) }], status: '已完成', statusReason: 'Same status' }));
  await ok(...batch({ cards: [{ id: b1, version: await version(b1) }], status: '進行中' }));
  await saved('batch', b1);

  // ---------- 看板：換欄、排順序 ----------
  const statuses = await ok(lead, `/api/projects/${A}/statuses`).catch(() => null);
  const column = (id, statusId, who = lead) => [who, at(id, '/board-status'), 'PUT', { statusId }];
  for (const statusId of [undefined, 0, -1, 1.5, 'x', 99999]) await call(...column(b3, statusId));
  for (const who of [out, viewer, bot]) await call(...column(b3, 1, who));
  await call(...column(diary, 1, bot));
  for (const { id } of statuses?.items ?? []) await call(...column(b3, id));
  const order = (id, body, who = lead) => [who, at(id, '/board-order'), 'PUT', body];
  await fails(403, 'HUMAN_ONLY', ...order(b3, {}, bot));
  for (const who of [out, viewer]) await call(...order(b3, {}, who));
  for (const body of [{ before: b1, after: b1 }, { before: b3 }, { before: waits }, { before: 'nope' }]) await call(...order(b3, body));
  const gone = await newCard(), finished = await newCard();
  await ok(...edit(gone, { status: '已封存' })); await ok(...edit(finished, { status: '已完成' }));
  await fails(409, 'CARD_CLOSED', ...order(finished, {}));
  await fails(409, 'CONFLICT', ...order(b3, { before: gone }));
  for (const body of [{}, { before: b1 }, { after: b1 }]) await ok(...order(b3, body));

  // ---------- 7 天後自動封存 ----------
  const old = new Date(Date.now() - 8 * 86400_000).toISOString(), recent = new Date(Date.now() - 6 * 86400_000).toISOString();
  async function archive(when) {
    const keep = {};
    for (const [name, set] of [['verified long ago', { verified_by: lead.id, verified_at: old }], ['verified lately', { verified_by: lead.id, verified_at: recent }], ['not verified', { verified_by: null, verified_at: null }], ['no verify time', { verified_by: lead.id, verified_at: null }]]) {
      const id = await newCard({ type: '阻塞' });
      await ok(...edit(id, { status: '已完成', statusReason: 'Done' }));
      await db.run('UPDATE cards SET done_at = ?, verified_by = ?, verified_at = ? WHERE project = ? AND proj_no = ?', old, set.verified_by, set.verified_at, A, Number(id.split('-')[1]));
      keep[name] = id;
    }
    await ok(lead, '/api/cards?limit=1');
    for (const [name, id] of Object.entries(keep)) await saved(`archive, ${when}: ${name}`, id);
    return keep;
  }
  const kept = await archive('flow off');
  assert.equal((await rowOf(kept['verified long ago'])).status, '已封存');
  assert.equal((await rowOf(kept['not verified'])).status, '已完成');

  // ---------- 流程管的卡 ----------
  const step = (id, who, dependsOn) => ({ id, name: id, scope: 'card', version: 2, action: 'custom', skipWhen: 'never', dependsOn, assignee: { kind: 'person', id: who.id }, approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] } });
  const project = `/api/projects/${A}`;
  await ok(admin, `${project}/flow-v2`, 'PUT', { on: true });
  await ok(...create({ ownerId: bot.id })); // 開了但還沒設流程
  await ok(admin, `${project}/workflow`, 'PUT', { mode: 'configured', baseRevision: (await ok(admin, `${project}/workflow`)).revision, repositories: [], flows: [{ id: 'main', name: 'Main', cardTypes: ['工作'], isDefault: true, emergency: false, steps: [step('build', bot, []), step('check', lead, ['build'])] }] });
  const flowing = await newCard({ ownerId: bot.id }), byBot = (await ok(...create({ ownerId: bot.id }, bot))).cardId;
  await call(...create({ flowId: 'nope' }));
  await ok(...create({ flowId: 'main' }));
  await ok(...create({ flowId: null }));
  await fails(403, 'HUMAN_ONLY', ...create({ flowId: 'main' }, bot));
  await call(...create({ type: '阻塞', flowId: 'main' }));
  await saved('with a flow', flowing);
  await fails(409, 'FLOW_OWNS_STATUS', ...edit(byBot, { status: '已完成' }, bot));
  await call(...edit(flowing, { status: '進行中', next: 'x' }));
  await ok(...edit(flowing, { next: 'Only the text' }));
  await ok(...edit(flowing, { ownerId: amy.id }));
  for (const status of ['進行中', '待確認', '已完成', '待處理', '已封存', '待處理', '受阻']) { await call(...edit(flowing, { status, statusReason: 'By hand' })); await call(...edit(flowing, { status })); }
  await call(...batch({ cards: [{ id: byBot, version: await version(byBot) }], status: '已完成', statusReason: 'Done by hand' }));
  await saved('flow card by hand', flowing);
  await saved('flow card in a batch', byBot);
  await ok(lead, at(flowing));

  // 流程走完的卡不用驗收，也會自動封存
  await archive('flow on');
  const flowDone = await newCard();
  await db.run(`UPDATE cards SET status = '已完成', done_at = ?, done_by = ?, verified_by = NULL WHERE project = ? AND proj_no = ?`, old, bot.id, A, Number(flowDone.split('-')[1]));
  await db.run(`UPDATE card_flows SET state = '{"column":"已完成","kind":"done"}' WHERE card_seq = (SELECT seq FROM cards WHERE project = ? AND proj_no = ?)`, A, Number(flowDone.split('-')[1]));
  await ok(lead, '/api/cards?limit=1');
  await saved('archive: flow finished', flowDone);
  await ok(lead, '/api/team-status');
  await ok(lead, '/api/cards?limit=200&include=archived&counts=1');
  console.log('card-writing-contract-test：全部通過');
} finally {
  await kit.close();
}
