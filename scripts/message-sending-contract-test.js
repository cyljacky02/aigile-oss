// 發訊息：檢查順序、收件人、要誰回覆、專案、@名字、@角色、重送、附件和引用、掛到卡片、認領和開工。
// 每發一則都記下資料庫多了什麼、推了哪些即時通知。用法：node scripts/message-sending-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('message-sending-contract');
const { app, db, call, ok, fails, note, person, ai, pushed } = kit;
const A = '預設專案', B = '第二專案';
const bytes = text => new TextEncoder().encode(text);
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), ben = await person('Ben', [B]), viewer = await person('Viewer', [A]);
  const sam1 = await person('Sam', [A]), sam2 = await person('Sam', [A]);
  const bot = await ai(lead, 'Bot', [A]), mate = await ai(lead, 'Mate', [A]), far = await ai(ben, 'Far', [B]), po = await ai(lead, 'Boss', [A]);
  await db.run("UPDATE participants SET role_key = 'PO', role = 'PO' WHERE id = ?", po.id);
  for (const [someone, code] of [[sam1, 'SAM1'], [sam2, 'SAM2'], [viewer, 'VIEW']]) await db.run('UPDATE participants SET code = ? WHERE id = ?', code, someone.id);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }, { id: lead.id, leaderOf: [A] }] });
  const everyone = { admin, lead, amy, ben, viewer, sam1, sam2, bot, mate, far, po };
  const names = new Map(Object.entries(everyone).map(([name, { id }]) => [id, name]));
  kit.online.push(...names.keys());
  let sent = 0;
  /** 發一則；成功就記下它在資料庫的樣子和即時通知 */
  async function post(who, text, more = {}) {
    pushed();
    const { status, body } = await call(who, '/api/messages', 'POST', { project: A, text, requestId: `m-${++sent}`, ...more });
    const id = body.messageId;
    await app.flushBells();
    if (status === 201) note(`sent ${sent}`, {
      message: await db.get('SELECT text, author_id, reply_to, audience, reply_from, project, workspace_id, file_id, doc_ids, payload_hash IS NOT NULL AS hashed FROM messages WHERE id = ?', id),
      recipients: await db.all('SELECT p.name FROM message_recipients r JOIN participants p ON p.id = r.participant_id WHERE r.message_id = ? ORDER BY p.rowid', id),
      notifications: await db.all('SELECT p.name, n.reasons, n.status FROM notifications n JOIN participants p ON p.id = n.recipient_id WHERE n.message_id = ? ORDER BY p.rowid', id),
      cards: await db.all('SELECT card_seq FROM card_msgs WHERE message_id = ?', id),
      live: pushed().map(({ ids, ...event }) => ({ ...event, to: ids.map(id => names.get(id)) })),
    });
    return { status, id, body };
  }

  // ---------- 內容 ----------
  for (const more of [{ text: undefined }, { text: 5 }, { text: '   ' }, { text: 'x'.repeat(20001) }, { requestId: undefined }, { requestId: ' ' }, { requestId: 'x'.repeat(129) }, { audience: 'some' }, { recipientIds: 'x' }, { audience: 'all', recipientIds: [amy.id] }, { replyFrom: 'x' }, { roles: 'UX' }, { roles: [] }, { roles: [5] }, { roles: Array(6).fill('UX') }, { roles: ['x'.repeat(31)] }, { roles: ['PG'], audience: 'all' }, { roles: ['Nobody'] }]) await post(lead, 'Text', more);
  for (const who of [lead, bot]) for (const text of ['Broken \uFFFD', 'What????', 'https://x.test/?q=????', `Token ${bot.token}`]) await post(who, text);
  await post(lead, '  Trimmed  ');

  // ---------- 專案 ----------
  for (const [who, project] of [[amy, undefined], [lead, undefined], [lead, ''], [lead, 'all'], [amy, 'all'], [amy, B], [amy, 'Nope'], [lead, B], [viewer, A], [viewer, 'all'], [bot, undefined], [bot, 'all'], [bot, B]]) await post(who, 'Which project', { project });
  await post(lead, `【${B}】Wrong project`);
  await post(lead, `[通知] 【${B}】Right project`, { project: B });
  await post(lead, '【Unknown】Fine');

  // ---------- 收件人、要誰回覆 ----------
  const to = (...list) => ({ recipientIds: list.map(({ id }) => id) });
  for (const who of [lead, bot]) {
    await post(who, 'To one', to(amy));
    await post(who, 'To two', to(amy, mate));
    await post(who, 'To two, one asked', { ...to(amy, mate), replyFrom: [mate.id] });
    await post(who, 'To two, both asked', { ...to(amy, mate), replyFrom: [amy.id, mate.id] });
    await post(who, 'Asked only', { replyFrom: [amy.id] });
    await post(who, 'Nobody asked', { ...to(amy), replyFrom: [] });
    await post(who, 'To myself', to(who));
    await post(who, 'Everyone', { audience: 'all' });
    await post(who, 'Everyone, asked', { audience: 'all', replyFrom: [amy.id] });
    for (const tag of ['[接單]', '[完成]', '[進度 50%]', '[通知]', '[回覆]']) await post(who, `${tag} Announcement`, to(amy));
  }
  await post(lead, 'Every project', { audience: 'all', project: 'all' });
  for (const more of [to({ id: 'nobody' }), { replyFrom: ['nobody'] }, to(ben), to(far), { ...to(ben), project: 'all' }, to(viewer), { replyFrom: [viewer.id] }, to({ id: 'system' })]) await post(lead, 'Bad recipient', more);
  await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", sam2.id);
  await post(lead, 'Disabled', to(sam2));
  await db.run("UPDATE participants SET status = 'active' WHERE id = ?", sam2.id);

  // ---------- @名字、@角色 ----------
  await post(lead, 'Hi @Amy and @Bot');
  await post(lead, 'Hi @Sam');
  await post(lead, 'Hi @Sam', to(sam1));
  await post(lead, 'Hi @Sam·SAM2');
  await post(lead, 'Hi @Viewer·VIEW');
  await post(lead, 'Hi @Sam', { audience: 'all' });
  await post(lead, 'Roles', { roles: ['PG', ' PG '] });
  await post(bot, 'Roles', { roles: ['PG'] });
  await post(lead, 'Roles', { roles: ['PG'], project: 'all' });
  await db.run('UPDATE participants SET token_expires_at = 1 WHERE id = ?', mate.id);
  await post(lead, 'Role with an expired AI', { roles: ['PG'], ...to(amy) });
  await db.run('UPDATE participants SET token_expires_at = ? WHERE id = ?', Date.now() + 86400_000, mate.id);

  // ---------- 回覆 ----------
  const { id: ask } = await post(bot, '[需確認] Which one?', { ...to(lead), replyFrom: [lead.id] });
  const { id: inB } = await post(ben, 'In project B', { project: B });
  const { id: forAll } = await post(lead, 'For all', { project: 'all' });
  await post(lead, 'That one', { replyToMessageId: ask });
  note('reply marks the notification', await db.all('SELECT status FROM notifications WHERE message_id = ?', ask));
  await post(bot, 'Replying to myself', { replyToMessageId: ask });
  await post(amy, 'Me too', { replyToMessageId: ask, ...to(mate) });
  await post(amy, 'Reply to everyone', { replyToMessageId: ask, audience: 'all' });
  await post(amy, 'Not visible', { replyToMessageId: inB });
  await post(lead, 'Inherits B?', { replyToMessageId: inB, project: undefined });
  await post(ben, 'From all', { replyToMessageId: forAll, project: undefined });
  await post(lead, 'Across projects', { replyToMessageId: inB });
  await post(lead, 'Nothing there', { replyToMessageId: 'msg_nope' });
  const { id: gone } = await post(lead, 'Will be deleted');
  await db.run("UPDATE messages SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", gone);
  await post(lead, 'To a deleted one', { replyToMessageId: gone });

  // ---------- 重送 ----------
  const again = { project: A, text: 'Again', requestId: 'again', recipientIds: [amy.id] };
  for (const body of [again, again, { ...again, text: 'Changed' }, { ...again, replyFrom: [amy.id] }, { ...again, recipientIds: [amy.id, amy.id] }]) await call(lead, '/api/messages', 'POST', body);
  await call(amy, '/api/messages', 'POST', { ...again, recipientIds: [lead.id] });
  const both = await Promise.all([1, 2, 3].map(() => call(lead, '/api/messages', 'POST', { project: A, text: 'At once', requestId: 'at-once' })));
  assert.equal(new Set(both.map(({ body }) => body.messageId)).size, 1);
  const checkin = { project: A, text: '[AI 簽到] Hello', requestId: `req_checkin_${bot.id}` };
  await call(bot, '/api/messages', 'POST', checkin); await call(bot, '/api/messages', 'POST', { ...checkin, text: '[AI 簽到] Different' });

  // ---------- 格式：AI 擋兩次、第三次照送；人不擋 ----------
  const messy = '[需確認] Push?\n\nA. Yes\nB. No';
  for (let i = 0; i < 4; i++) await post(bot, messy, { ...to(lead), replyFrom: [lead.id], requestId: 'messy' });
  await post(lead, messy, to(amy));
  for (const text of ['[交接] Please continue', `[交接] @Mate please continue`, '修正登陸頁面 部屬', '[回覆] Bot please start', '[決策紀錄] @Bot·x do it', '[需確認] Yes or no?\n選項：\nA. Yes\nB. No']) for (const who of [bot, po]) await post(who, text, to(lead));

  // ---------- 附件、引用文件 ----------
  const file = async (who = lead) => (await ok(who, `/api/files?name=a.txt&declared=true&post=false&project=${A}`, 'POST', bytes('a'))).file.fileId;
  const [f1, f2, f3] = [await file(), await file(), await file()];
  await post(lead, 'One file', { fileIds: [f1] });
  await post(lead, 'Two files', { fileIds: [f2, f3] });
  await post(lead, 'Used', { fileIds: [f1] });
  const docs = [];
  for (let i = 0; i < 5; i++) docs.push((await ok(lead, `/api/projects/${A}/docs?name=d${i}.md&declared=true`, 'POST', bytes(`# ${i}`))).doc.docId);
  for (const docIds of [docs.slice(0, 2), [], 'x', [5], [docs[0], docs[0]], docs, ['doc_nope'], ['x'.repeat(65)], null]) await post(lead, 'Documents', { docIds });
  await post(lead, 'Documents', { docIds: [docs[0]], project: 'all' });
  await post(lead, 'Documents', { docIds: [docs[0]], project: B });
  await db.run("UPDATE docs SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", docs[1]);
  await post(lead, 'Documents', { docIds: [docs[0], docs[1]] });

  // ---------- 掛到卡片、認領、開工 ----------
  let cards = 0;
  const card = async (more = {}, who = lead) => (await ok(who, '/api/cards', 'POST', { project: A, title: `Card ${++cards}`, requestId: `card-${cards}`, ...more })).cardId;
  const cardState = async (what, id) => note(what, await db.get('SELECT status, owner_id, version FROM cards WHERE project = ? AND proj_no = ?', A, Number(id.split('-')[1])).then(async row => ({ row, log: await db.all('SELECT l.by_id, l.via, l.text FROM card_log l JOIN cards c ON c.seq = l.card_seq WHERE c.project = ? AND c.proj_no = ? ORDER BY l.id', A, Number(id.split('-')[1])) })));
  const plain = await card();
  for (const cardId of ['MAIN-999', 'C-999', 'x', 5]) await post(lead, 'No such card', { cardId });
  await post(lead, 'About it', { cardId: plain, project: undefined });
  await post(lead, 'Other project', { cardId: plain, project: B });
  await post(ben, 'Not mine', { cardId: plain, project: B });
  await post(lead, 'Old number', { cardId: `C-${(await db.get('SELECT MAX(seq) AS n FROM cards')).n + 100}` });
  for (const [name, more, who, text] of [
    ['AI accepts a free card', {}, bot, '[接單] On it'], ['AI reports on a free card', {}, bot, '[進度] Half'], ['human accepts', {}, amy, '[接單] Mine'],
    ['owner accepts', { ownerId: bot.id, status: '待處理' }, bot, '[接單] On it'], ['owner reports', { ownerId: bot.id }, bot, '[進度] Half'],
    ['human owner accepts', { ownerId: amy.id }, amy, '[接單] Mine'], ['working already', { ownerId: bot.id, status: '進行中' }, bot, '[接單] On it'],
    ['decision', { type: '決策', question: 'Q?' }, bot, '[接單] On it'], ['human note', { type: '人類紀錄' }, bot, '[接單] On it'], ['no tag', { ownerId: bot.id }, bot, 'Just text'],
  ]) { const id = await card(more); await post(who, text, { cardId: id }); await cardState(name, id); if (name === 'AI accepts a free card') { await post(mate, '[接單] Me too', { cardId: id }); await post(bot, '[進度] Again', { cardId: id }); await cardState('claimed by another', id); } }
  const blocker = await card(), waiting = await card();
  await ok(lead, `/api/cards/${waiting}/links`, 'POST', { kind: 'blockedBy', cardId: blocker });
  await post(bot, '[接單] On it', { cardId: waiting });
  for (const status of ['已完成', '已封存']) { const id = await card(); await ok(lead, `/api/cards/${id}`, 'PATCH', { status }); await post(bot, '[接單] Late', { cardId: id }); await post(lead, 'Comment', { cardId: id }); await cardState(status, id); }
  await db.run("INSERT INTO card_msgs (card_seq, message_id) SELECT (SELECT seq FROM cards WHERE project = ? AND proj_no = ?), 'full_' || n FROM generate_series(1, 60) n", A, Number(plain.split('-')[1]));
  await post(lead, 'Card is full', { cardId: plain });

  // ---------- 流程的卡 ----------
  const step = (id, who, dependsOn) => ({ id, name: id, scope: 'card', version: 2, action: 'custom', skipWhen: 'never', dependsOn, assignee: { kind: 'person', id: who.id }, approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] } });
  await ok(admin, `/api/projects/${A}/flow-v2`, 'PUT', { on: true });
  await ok(admin, `/api/projects/${A}/workflow`, 'PUT', { mode: 'configured', baseRevision: (await ok(admin, `/api/projects/${A}/workflow`)).revision, repositories: [], flows: [{ id: 'main', name: 'Main', cardTypes: ['工作'], isDefault: true, emergency: false, steps: [step('build', bot, []), step('check', lead, ['build'])] }] });
  const flowing = await card({ ownerId: bot.id });
  await post(bot, '[接單] On it', { cardId: flowing }); await cardState('flow card accepted', flowing);
  const { id: push } = await post(bot, '[需確認] 可以 push main 嗎？', { ...to(lead), replyFrom: [lead.id], cardId: flowing });
  await post(lead, '同意 push', { replyToMessageId: push }); await cardState('flow card after a reply', flowing);
  note('all notifications', await db.all('SELECT p.name, n.reasons, n.status, COUNT(*) AS n FROM notifications n JOIN participants p ON p.id = n.recipient_id GROUP BY p.name, n.reasons, n.status ORDER BY p.name, n.reasons, n.status'));
  await fails(401, 'INVALID_TOKEN', null, '/api/messages', 'POST', { text: 'x', requestId: 'x' });
  console.log('message-sending-contract-test：全部通過');
} finally {
  await kit.close();
}
