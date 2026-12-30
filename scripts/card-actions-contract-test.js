// 卡片上的動作：決定、暫緩、恢復、交接、接手、退回、驗證、紀錄、關聯訊息。回應內容、錯誤代碼、檢查順序、紀錄、通知。
// 用法：node scripts/card-actions-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('card-actions-contract');
const { db, call, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案';
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), viewer = await person('Viewer', [A]), out = await person('Out', []);
  const bot = await ai(lead, 'Bot', [A]), other = await ai(amy, 'Other', [A]), away = await ai(lead, 'Away', [B]);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }] });
  let made = 0;
  const create = async (more = {}, who = lead) => (await ok(who, '/api/cards', 'POST', { project: A, type: '工作', title: `[${A}] Card ${++made}`, requestId: `card-${made}`, ...more })).cardId;
  const act = (id, name, body = {}, who = lead) => [who, `/api/cards/${id}/${name}`, 'POST', body];
  const card = (id, who = lead) => ok(who, `/api/cards/${id}`);
  const patch = async (id, body, who = lead) => ok(who, `/api/cards/${id}`, 'PATCH', { ...body, version: (await card(id, who)).version });
  const upload = async (who, name = 'pic.png') => (await ok(who, `/api/files?name=${name}&declared=true&post=false&project=${A}`, 'POST', png)).file?.fileId;
  const file = await upload(lead).catch(error => { kit.note('upload', error.message); return null; });
  const decision = (more = {}, who = bot) => create({ type: '決策', question: 'Which?', deciderId: lead.id, ...more }, who);
  const every = ['decide', 'defer', 'resume', 'handover', 'takeover', 'reject', 'verify', 'notes', 'messages'];

  // 每一支：沒登入、唯讀、密鑰、沒有這張卡、看不到的卡
  const work = await create({ ownerId: lead.id, status: '進行中' }), far = await create({ project: B }), diary = await create({ type: '人類紀錄' });
  for (const name of every) {
    await fails(401, 'INVALID_TOKEN', null, `/api/cards/${work}/${name}`, 'POST', {});
    await fails(403, 'READ_ONLY', ...act(work, name, {}, viewer));
    await call(...act(work, name, { reason: `Token ${bot.token}` }));
    for (const id of ['nope', 'ZZZ-9', 'C-1', 'C-9999']) await call(...act(id, name));
    for (const who of [amy, bot]) await call(...act(far, name, {}, who));
    for (const id of [work, diary]) for (const who of [amy, bot, out]) await call(...act(id, name, {}, who));
  }

  // 決定
  const d1 = await decision({ options: ['X', 'Y'] }), d2 = await decision(), d3 = await decision({}, lead);
  await fails(400, 'INVALID_REQUEST', ...act(work, 'decide'));
  for (const who of [bot, amy]) await fails(403, 'NOT_DECIDER', ...act(d1, 'decide', { result: 'X' }, who));
  await fails(409, 'CONFLICT', ...act(d1, 'decide', { result: 'X', version: 99 }));
  for (const body of [{}, { result: '同意' }, { result: 'X', note: 'x'.repeat(501) }, { result: '不同意' }, { result: '要求補充', note: ' ' }, { result: 'X', fileIds: 'x' }, { result: 'X', fileIds: ['nope'] }]) await call(...act(d1, 'decide', body));
  await ok(...act(d1, 'decide', { result: '要求補充', note: ' More detail ' }));
  await card(d1, bot);
  await ok(...act(d1, 'decide', { result: 'X', note: 'Good', ...(file ? { fileIds: [file] } : {}) }));
  await fails(409, 'DECIDED', ...act(d1, 'decide', { result: 'Y' }));
  await ok(...act(d2, 'decide', { result: '不同意', note: 'No', version: (await card(d2)).version }));
  await ok(...act(d3, 'decide', { result: '同意' }));
  for (const id of [d1, d2, d3]) await card(id);

  // 暫緩、恢復
  const d4 = await decision();
  for (const name of ['defer', 'resume']) { await fails(400, 'INVALID_REQUEST', ...act(work, name)); await fails(403, 'NOT_PARTY', ...act(d4, name, {}, amy)); }
  await fails(409, 'DECIDED', ...act(d1, 'defer'));
  await fails(409, 'NOT_DEFERRED', ...act(d4, 'resume'));
  await fails(409, 'CONFLICT', ...act(d4, 'defer', { version: 99 }));
  await fails(400, 'INVALID_REQUEST', ...act(d4, 'defer', { reason: 'x'.repeat(300) }));
  await ok(...act(d4, 'defer', { reason: 'Later' }));
  await fails(409, 'NOT_PENDING', ...act(d4, 'defer'));
  await fails(409, 'NOT_PENDING', ...act(d4, 'decide', { result: '同意' }));
  await ok(...act(d4, 'resume', {}, bot));
  await ok(...act(d4, 'defer', {}, bot));
  await ok(...act(d4, 'resume'));

  // 交接：狀態跟著誰交給誰變
  const hand = (id, body, who = lead) => act(id, 'handover', body, who);
  const mine = await create({ ownerId: bot.id }, bot);
  await fails(403, 'NOT_CARD_OWNER', ...hand(mine, { toId: lead.id, note: 'x' }, other));
  await fails(400, 'NO_HANDOVER_DECISION', ...hand(d4, {}));
  await fails(400, 'CARD_CLOSED', ...hand(d1, {}).with(1, `/api/cards/${await (async () => { const id = await create(); await patch(id, { status: '已完成' }); return id; })()}/handover`));
  await fails(409, 'CONFLICT', ...hand(mine, { version: 99 }));
  for (const body of [{}, { toId: 'nope' }, { toId: amy.id }, { toId: amy.id, note: 'x'.repeat(301) }, { toId: amy.id, progress: 'x' }, { toId: amy.id, nextStep: 'x' }, { toId: amy.id, progress: 'x'.repeat(301), nextStep: 'x' }, { toId: amy.id, note: 'x', fileIds: 'x' }]) await fails(400, 'INVALID_REQUEST', ...hand(mine, body, bot));
  await fails(400, 'SAME_OWNER', ...hand(mine, { toId: bot.id, note: 'x' }));
  await fails(400, 'SAME_OWNER', ...hand(mine, { toId: lead.id, note: 'x' }));
  await fails(400, 'PROJECT_MISMATCH', ...hand(mine, { toId: away.id, note: 'x' }));
  await call(...hand(mine, { toId: viewer.id, note: 'x' }));
  await ok(...hand(mine, { toId: other.id, note: ' Start here ' }, bot)); // 待整理 → 待處理
  await ok(...hand(mine, { toId: amy.id, progress: 'Half', changes: 'File', nextStep: 'Rest', caution: 'Slow' }, other)); // AI → 人：請人驗收
  await card(mine);
  await ok(...hand(mine, { toId: bot.id, progress: 'Seen', nextStep: 'Fix', note: 'Both' }, amy)); // 待確認 → 進行中
  await patch(mine, { status: '受阻', blocker: 'Wait', waitForId: amy.id });
  await ok(...hand(mine, { toId: amy.id, note: 'Yours', ...(file ? { fileIds: [await upload(bot)] } : {}) }, bot));
  await fails(400, 'HUMAN_NOTE_HUMANS', ...hand(diary, { toId: bot.id, note: 'x' }));
  await fails(400, 'INVALID_REQUEST', ...hand(diary, { toId: amy.id, note: 'x', fileIds: [] }));
  await ok(...hand(diary, { toId: amy.id, note: 'Diary' }));

  // 接手
  const take = (id, body, who = lead) => act(id, 'takeover', body, who);
  await fails(400, 'NO_CLAIM_DECISION', ...take(d4, {}));
  await fails(400, 'CARD_CLOSED', ...take(d1, {}).with(1, `/api/cards/${await (async () => { const id = await create(); await patch(id, { status: '已完成' }); return id; })()}/takeover`));
  await ok(...take(work, { reason: ' Mine ' }, bot));
  await ok(...take(work, {}, bot));
  await fails(400, 'INVALID_REQUEST', ...take(work, {}, other));
  await fails(400, 'INVALID_REQUEST', ...take(work, { reason: 'x'.repeat(201) }, other));
  await ok(...take(work, { reason: 'Faster' }, other));
  await ok(...take(work, { reason: 'Human now' }));
  await ok(...take(diary, {}));
  await ok(...take(diary, { reason: 'Same' }, amy));
  await card(work);

  // 退回：交過來的 AI 接著做
  const back = (id, body, who = lead) => act(id, 'reject', body, who);
  const done = await create({ ownerId: bot.id }, bot);
  await fails(400, 'NOT_VERIFYING', ...back(done, { reason: 'x' }));
  await ok(...hand(done, { toId: lead.id, note: 'Please check' }, bot));
  await fails(403, 'FORBIDDEN', ...back(done, {}, bot));
  await fails(403, 'NOT_CARD_OWNER', ...back(done, { reason: 'x' }, amy));
  await fails(409, 'CONFLICT', ...back(done, { reason: 'x', version: 99 }));
  for (const body of [{}, { reason: ' ' }, { reason: 'x'.repeat(501) }, { reason: 'x', fileIds: 'x' }]) await fails(400, 'INVALID_REQUEST', ...back(done, body));
  await ok(...back(done, { reason: 'Wrong colour', ...(file ? { fileIds: [await upload(lead)] } : {}) }));
  await card(done);
  const lonely = await create({ ownerId: lead.id });
  await patch(lonely, { status: '待確認' });
  await fails(400, 'NO_HANDOVER_SOURCE', ...back(lonely, { reason: 'x' }));

  // 驗證
  const verify = (id, who = lead) => act(id, 'verify', {}, who);
  await fails(409, 'NOT_DONE', ...verify(work));
  await patch(done, { status: '已完成' }, bot);
  await fails(403, 'SELF_VERIFY', ...verify(done, bot));
  await ok(...verify(done, other));
  await fails(409, 'ALREADY_VERIFIED', ...verify(done));

  // 紀錄、關聯訊息
  const note = (id, body, who = lead) => act(id, 'notes', body, who);
  await fails(403, 'HUMAN_ONLY', ...note(work, { text: 'x' }, bot));
  await fails(403, 'HUMAN_NOTE_READONLY', ...note(diary, { text: 'x' }, bot));
  await fails(400, 'INVALID_REQUEST', ...note(d4, { text: 'x' }));
  for (const text of [undefined, ' ', 'x'.repeat(1001)]) await fails(400, 'INVALID_REQUEST', ...note(work, { text }));
  await ok(...note(work, { text: ' First ' })); await ok(...note(diary, { text: 'Second' }, amy)); await ok(...note(diary, { text: 'Third' }));
  const post = async (project, n) => (await ok(lead, '/api/messages', 'POST', { project, text: `Talk ${n}`, requestId: `talk-${n}` })).messageId;
  const [here, there] = [await post(A, 1), await post(B, 2)];
  const attach = (id, messageId, who = lead) => act(id, 'messages', { messageId }, who);
  await fails(403, 'NOT_CARD_OWNER', ...attach(work, here, bot));
  for (const id of [undefined, 'nope', there]) await fails(400, 'INVALID_REQUEST', ...attach(work, id));
  await ok(...attach(work, here)); await ok(...attach(work, here));
  const { seq } = await db.get('SELECT card_seq AS seq FROM card_msgs WHERE message_id = ?', here);
  for (let i = 0; i < 50; i++) await db.run('INSERT INTO card_msgs (card_seq, message_id) VALUES (?,?)', seq, `m${i}`);
  await fails(400, 'INVALID_REQUEST', ...attach(work, here));
  await db.run("DELETE FROM card_msgs WHERE message_id LIKE 'm__' OR message_id LIKE 'm_'");
  await card(work); await card(diary, amy);

  for (const [table, columns, order] of [['cards', 'seq, project, type, title, status, owner_id, wait_for_id, blocker, decision_result, decision_by, decision_note, done_by, verified_by, version', 'seq'], ['card_log', 'card_seq, by_id, via, text', 'id'], ['card_msgs', 'card_seq, message_id', 'rowid'], ['messages', 'author_id, project, text, file_id', 'seq'], ['message_recipients', 'message_id, participant_id', 'rowid']])
    for (const row of await db.all(`SELECT ${columns} FROM ${table} ORDER BY ${order}`)) kit.note(table, row);
  console.log('card-actions-contract-test：全部通過');
} catch (error) {
  console.error('card-actions-contract-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await kit.close();
}
