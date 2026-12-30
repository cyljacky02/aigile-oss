// AI 建議的 5 支 API：提建議、清單、採用、略過、批次。回應內容、錯誤代碼、檢查順序、留下的卡片紀錄和通知。
// 用法：node scripts/suggestions-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('suggestions-contract');
const { db, call, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案', S = '/api/suggestions';
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), viewer = await person('Viewer', [A]), out = await person('Out', []);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A, B] }] });
  const bot = await ai(lead, 'Bot', [A]), wide = await ai(lead, 'Wide', [A, B]), stuck = await ai(viewer, 'Stuck', [A]);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }] });
  let made = 0;
  const newCard = async (who = lead, more = {}) => (await ok(who, '/api/cards', 'POST', { project: A, type: '工作', title: `Card ${++made}`, requestId: `card-${made}`, ownerId: lead.id, ...more })).cardId;
  const one = await newCard(), two = await newCard(), far = await newCard(lead, { project: B }), mine = await newCard(bot, { ownerId: bot.id });
  const diary = await newCard(lead, { type: '人類紀錄', ownerId: undefined }), decision = await newCard(bot, { type: '決策', ownerId: undefined, deciderId: lead.id, question: 'Which?', options: ['X', 'Y'], recommendation: 'X' });
  const message = await ok(lead, '/api/messages', 'POST', { project: A, text: 'Basis', requestId: 'basis' });

  // 提建議：守門（唯讀、密鑰）→ 身分 → requestId → 重複 → 原因 → 依據 → 內容
  let n = 0;
  const create = { kind: 'create', project: A, title: 'New work', ownerId: amy.id, why: 'Because' };
  const suggest = (body, who = bot) => [who, S, 'POST', { requestId: `s${++n}`, ...body }];
  await fails(401, 'INVALID_TOKEN', null, S, 'POST', {});
  await fails(400, 'INVALID_REQUEST', ...suggest({}, lead));
  await call(...suggest(create, stuck));
  await call(...suggest({ ...create, project: undefined }, stuck));
  await call(...suggest({ ...create, why: `Token ${bot.token}` }));
  await fails(400, 'READ_ONLY_MEMBER', ...suggest({ ...create, ownerId: viewer.id }));
  for (const requestId of [undefined, ' ', 5, 'x'.repeat(129)]) await fails(400, 'INVALID_REQUEST', ...suggest({ ...create, requestId }));
  for (const more of [{ why: ' ' }, { why: 'x'.repeat(301) }, { basisMessageId: 'nope' }, { kind: 'x' }, { title: undefined }, { title: ' ' }, { title: 'x'.repeat(101) }, { type: 'x' }, { type: '決策' }, { ownerId: 'nope' }, { waitForId: 'nope' }, { project: 'nope' }, { reason: 'x'.repeat(501) }]) await fails(400, 'INVALID_REQUEST', ...suggest({ ...create, ...more }));
  await fails(403, 'HUMAN_ONLY', ...suggest({ ...create, type: '人類紀錄' }));
  for (const ownerId of [undefined, bot.id]) await fails(400, 'USE_POST', ...suggest({ ...create, ownerId }));
  await fails(400, 'INVALID_REQUEST', ...suggest({ ...create, project: undefined }, wide));
  const plain = await ok(...suggest({ ...create, project: undefined, requestId: 'same' }));
  assert.equal((await ok(...suggest({ requestId: 'same' }))).duplicate, true, '同一個 requestId 不重複');
  const full = await ok(...suggest({ ...create, type: '阻塞', reason: ' R ', next: 'N', blocker: 'B', criteria: 'C', waitForId: lead.id, basisMessageId: message.messageId }));

  const status = (cardId, to, more = {}, who = bot) => suggest({ kind: 'status', cardId, status: to, why: 'Done already', ...more }, who);
  await fails(404, 'NOT_FOUND', ...status('nope', '已完成'));
  await fails(404, 'NOT_FOUND', ...status(undefined, '已完成'));
  await fails(403, 'CARD_FORBIDDEN', ...status(far, '已完成'));
  await fails(403, 'HUMAN_NOTE_READONLY', ...status(diary, '已完成'));
  await fails(400, 'INVALID_REQUEST', ...status(one, 'x'));
  await fails(400, 'USE_PATCH', ...status(mine, '已完成'));
  await fails(400, 'NO_CHANGE', ...status(one, (await ok(lead, `/api/cards/${one}`)).status));
  await call(...status(decision, '已完成', {}, wide));
  await fails(400, 'INVALID_REQUEST', ...status(one, '已完成', { waitForId: 'nope' }));
  const done = await ok(...status(one, '已完成'));
  assert.equal((await ok(...status(one, '已完成'))).duplicate, true, '一樣的建議還在等，就不重複');
  const waiting = await ok(...status(one, '受阻', { waitForId: amy.id }));
  const other = await ok(...status(two, '進行中', {}, wide));
  await ok(...status(far, '進行中', {}, wide));

  // 清單
  await fails(400, 'INVALID_REQUEST', lead, `${S}?state=x`);
  await call(lead, `${S}?limit=0`);
  for (const who of [bot, wide, lead, amy, admin, viewer, out]) await ok(who, S);
  await ok(lead, `${S}?limit=2`);
  assert.ok(JSON.stringify(await ok(lead, '/api/response-items')).includes(done.suggestionId), '收件匣也列得到');
  await ok(lead, `/api/response-items?project=${B}`);

  // 採用
  const apply = (id, body = {}, who = lead) => [who, `${S}/${id}/apply`, 'POST', body];
  await fails(403, 'FORBIDDEN', ...apply(done.suggestionId, {}, bot));
  await call(...apply(done.suggestionId, {}, viewer));
  for (const id of ['nope', 'S-0', 'S-999', '1']) await fails(404, 'NOT_FOUND', ...apply(id));
  await fails(404, 'NOT_FOUND', ...apply(`S-${n}`, {}, out));
  await ok(...apply(done.suggestionId));
  await fails(409, 'NOT_PENDING', ...apply(done.suggestionId));
  await fails(409, 'EXPIRED', ...apply(waiting.suggestionId));
  await ok(lead, S);
  await fails(400, 'INVALID_REQUEST', ...apply(full.suggestionId, { title: '' }));
  await fails(400, 'INVALID_REQUEST', ...apply(full.suggestionId, { type: '決策' }));
  await fails(400, 'INVALID_REQUEST', ...apply(full.suggestionId, { project: 'nope' }));
  await fails(400, 'INVALID_REQUEST', ...apply(full.suggestionId, { ownerId: 'nope' }));
  await fails(400, 'READ_ONLY_MEMBER', ...apply(full.suggestionId, { ownerId: viewer.id, project: A }));
  await ok(...apply(full.suggestionId));
  await ok(...apply(plain.suggestionId, { title: 'Edited', type: '工作', project: B, ownerId: lead.id, waitForId: null, next: 'Soon' }));
  const same = await ok(...status(two, '待確認', { waitForId: amy.id }));
  await ok(...apply(same.suggestionId));

  // 略過
  const skip = (id, who = lead) => [who, `${S}/${id}/skip`, 'POST', {}];
  await fails(403, 'FORBIDDEN', ...skip(waiting.suggestionId, bot));
  await fails(404, 'NOT_FOUND', ...skip('nope'));
  await ok(...skip(waiting.suggestionId));
  await fails(409, 'NOT_PENDING', ...skip(waiting.suggestionId));

  // 批次：部分失敗不中斷，通知合併
  const batch = (body, who = lead) => [who, `${S}/batch`, 'POST', body];
  await fails(403, 'FORBIDDEN', ...batch({}, bot));
  for (const body of [{}, { action: 'x' }, { action: 'apply' }, { action: 'apply', ids: 'x' }, { action: 'apply', ids: Array.from({ length: 51 }, (_, i) => `S-${i}`) }]) await fails(400, 'INVALID_REQUEST', ...batch(body));
  const ids = [];
  for (const title of ['B1', 'B2']) ids.push((await ok(...suggest({ ...create, title }))).suggestionId);
  ids.push((await ok(...suggest({ ...create, title: 'B3', project: B, ownerId: lead.id }, wide))).suggestionId);
  const three = await newCard();
  ids.push((await ok(...status(three, '進行中', { waitForId: amy.id }))).suggestionId);
  const applied = await ok(...batch({ action: 'apply', ids: [...ids, other.suggestionId, 'S-999', ids[0]] }));
  assert.deepEqual([applied.done, applied.failed], [4, 2]);
  const last = [(await ok(...suggest({ ...create, title: 'K1' }))).suggestionId, (await ok(...suggest({ ...create, title: 'K2' }))).suggestionId];
  await ok(...batch({ action: 'skip', ids: [...last, last[0], 'nope'] }));
  for (const state of ['applied', 'skipped', 'pending']) for (const who of [lead, bot]) await ok(who, `${S}?state=${state}`);

  // 一隻 AI 最多 20 則還沒處理
  const { n: open } = await db.get("SELECT COUNT(*) AS n FROM suggestions WHERE from_id = ? AND state = 'pending'", bot.id);
  for (let i = Number(open); i < 20; i++) await ok(...suggest({ ...create, title: `Q${i}` }));
  await fails(429, 'TOO_MANY_SUGGESTIONS', ...suggest(create));

  // 結案的連動：採用建議把前置卡做完，等它的卡會收到通知
  const [before, after] = [await newCard(), await newCard(lead, { ownerId: wide.id })];
  await ok(lead, `/api/cards/${after}/links`, 'POST', { kind: 'blockedBy', cardId: before });
  const finish = await ok(...status(before, '已完成', {}, wide));
  await ok(...apply(finish.suggestionId));
  await ok(lead, `/api/cards/${after}`);

  for (const [table, columns, order] of [['suggestions', 'id, kind, from_id, card_seq, payload, basis_message_id, why, request_id, state, resolved_by, result_card_seq', 'id'], ['cards', 'seq, project, proj_no, type, title, reason, owner_id, status, next, blocker, wait_for_id, criteria, created_by, request_id, done_by, verified_by, version', 'seq'],
    ['card_log', 'card_seq, by_id, via, text', 'id'], ['card_msgs', 'card_seq, message_id', 'rowid'], ['messages', 'author_id, project, text', 'seq'], ['message_recipients', 'message_id, participant_id', 'rowid']])
    for (const row of await db.all(`SELECT ${columns} FROM ${table} ORDER BY ${order}`)) kit.note(table, row);
  console.log('suggestions-contract-test：全部通過');
} catch (error) {
  console.error('suggestions-contract-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await kit.close();
}
