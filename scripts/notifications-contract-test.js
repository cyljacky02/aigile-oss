// 通知：列出、只列要叫醒的、分頁、數量、確認、游標、看不到的訊息、自動確認。回應內容、錯誤代碼、資料庫狀態。
// 用法：node scripts/notifications-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('notifications-contract');
const { db, app, call, ok, fails, note, person, ai } = kit;
const A = '預設專案', B = '第二專案';
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), out = await person('Out', []);
  const bot = await ai(lead, 'Bot', [A]), mate = await ai(lead, 'Mate', [A]), other = await ai(amy, 'Other', [A]);
  const names = new Map([[lead, 'lead'], [amy, 'amy'], [bot, 'bot'], [mate, 'mate'], [other, 'other'], [admin, 'admin'], [out, 'out']]);
  const state = async what => note(what, await db.all(`SELECT p.name, n.reasons, n.status, n.acked_at IS NOT NULL AS acked, m.text FROM notifications n JOIN participants p ON p.id = n.recipient_id
    LEFT JOIN messages m ON m.id = n.message_id ORDER BY n.rowid`));
  const pendingFor = async id => (await db.get("SELECT COUNT(*) AS n FROM notifications WHERE message_id = ? AND status = 'pending'", id)).n;
  let sent = 0;
  const send = async (who, text, more = {}) => (await ok(who, '/api/messages', 'POST', { project: A, text, requestId: `m-${++sent}`, ...more })).messageId;
  const list = (who, params = '') => call(who, `/api/notifications${params}`);

  // ---------- 各種訊息產生的通知 ----------
  const card = await ok(lead, '/api/cards', 'POST', { project: A, title: 'Fix it', requestId: 'card', ownerId: bot.id });
  const ask = await send(lead, 'Can you look?', { recipientIds: [bot.id, amy.id], replyFrom: [bot.id] });
  const fyi = await send(lead, 'Just so you know', { recipientIds: [bot.id, amy.id], replyFrom: [amy.id] });
  const plain = await send(lead, 'No one is asked', { recipientIds: [bot.id] });
  await send(bot, '[進度] Halfway', { recipientIds: [lead.id, mate.id] });
  await send(bot, '[接單] On it', { replyToMessageId: ask });
  await send(amy, 'Everyone', { audience: 'all' });
  await send(lead, '@我的所有 AI How is it going?', { recipientIds: [bot.id, mate.id], replyFrom: [bot.id, mate.id] });
  await send(lead, `${'Long '.repeat(40)}`, { recipientIds: [bot.id], cardId: card.cardId });
  await send(mate, '[需確認] Push?', { recipientIds: [lead.id], replyFrom: [lead.id], cardId: card.cardId });
  await call(admin, `/api/projects/${A}/dm`, 'PUT', { on: true, enabled: true });
  await call(lead, '/api/dm', 'POST', { aiId: bot.id, text: 'Private word', project: A, requestId: 'dm-1' });
  await call(bot, '/api/dm', 'POST', { text: 'Private answer', project: A, requestId: 'dm-2' });
  await ok(lead, `/api/cards/${card.cardId}`, 'PATCH', { ownerId: other.id, waitForId: amy.id });
  // 流程的提醒，照文字判斷是哪一種
  for (const text of ['[通知] MAIN-1「Build」輪到你選', '[通知] MAIN-1「Build」輪到你點頭', '[通知] MAIN-1「Build」輪到你做', '[通知] MAIN-1 收件整理好了', '[通知] MAIN-1 其他']) {
    const id = await send(lead, text, { recipientIds: [amy.id] });
    await db.run("UPDATE messages SET request_id = 'flowv2_' || id WHERE id = ?", id);
  }
  await state('created');

  // ---------- 列出 ----------
  for (const who of names.keys()) for (const params of ['', '?wake=1', '?order=desc', '?status=confirmed']) await list(who, params);
  for (const params of ['?status=x', '?limit=0', '?limit=x', '?limit=101', '?nope=1', '?afterId=nope', '?wake=1&afterId=nope', '?order=x', '?wake=0', '?brief=1']) await list(amy, params);
  for (const order of ['asc', 'desc']) for (const wake of ['', '&wake=1']) { // 一頁一頁翻完
    let after = '', pages = 0;
    for (;;) {
      const { body } = await list(amy, `?limit=2&order=${order}${wake}${after}`);
      if (!body.hasMore || ++pages > 12) break;
      after = `&afterId=${body.items.at(-1).notificationId}`;
    }
    assert.ok(pages > 0 && pages < 12, `${order}${wake} ${pages}`);
  }
  const theirs = (await list(bot)).body.items[0].notificationId;
  await fails(400, 'INVALID_REQUEST', amy, `/api/notifications?afterId=${theirs}`);

  // ---------- 數量 ----------
  for (const who of names.keys()) for (const params of ['', '?wake=1']) await call(who, `/api/notifications/count${params}`);
  await call(amy, '/api/notifications/count?nope=1');
  await call({ ...bot, headers: { 'X-Aigile-Approval-Rules': '1' } }, '/api/notifications/count?wake=1');
  await ok(lead, `/api/my-ais/${bot.id}/force-stop`, 'POST');
  for (const source of ['watcher', 'wait', 'other']) await call({ ...bot, headers: { 'x-aigile-source': source } }, '/api/notifications/count?wake=1');
  await ok(lead, `/api/my-ais/${bot.id}/resume`, 'POST');
  await call(bot, '/api/notifications/count?wake=1');

  // ---------- 確認 ----------
  const ack = (body, who = bot) => [who, '/api/notifications/ack', 'POST', body];
  for (const body of [{}, { notificationIds: [] }, { notificationIds: 'x' }, { notificationIds: [5] }, { notificationIds: Array(101).fill('x') }, { cursor: 5 }]) await fails(400, 'INVALID_REQUEST', ...ack(body));
  for (const body of [{ cursor: 'nope' }, { notificationIds: [theirs], cursor: 'nope' }]) await fails(400, 'INVALID_CURSOR', ...ack(body));
  await ok(...ack({ notificationIds: [theirs, 'notif_nope'] }, amy)); // 別人的不算
  await ok(...ack({ notificationIds: [theirs] })); // 還沒有工作記憶
  const cursor = (await ok(bot, '/api/messages?limit=2')).nextCursor, old = `cur_${Buffer.from(JSON.stringify({ s: 1 })).toString('base64').replace(/=+$/, '')}`;
  await ok(bot, '/api/me/state', 'PUT', { backlog: [], messagesCursor: old });
  const mine = (await list(bot)).body.items.map(item => item.notificationId);
  await ok(...ack({ notificationIds: [mine[0], mine[0], theirs] }));
  await ok(bot, '/api/me/state');
  await ok(...ack({ notificationIds: mine.slice(1, 3) }));
  await ok(...ack({ cursor }));
  await ok(...ack({ cursor: old })); // 只往前
  await ok(...ack({ cursor: `cur_${Buffer.from(JSON.stringify({ s: 99999 })).toString('base64').replace(/=+$/, '')}` })); // 不超過最新
  await ok(bot, '/api/me/state');
  await ok(...ack({ cursor }, amy)); // 人沒有工作記憶
  await ok(...ack({ notificationIds: (await list(amy, '?limit=3')).body.items.map(item => item.notificationId) }, amy));
  for (const who of [bot, amy]) await list(who, '?status=confirmed&limit=2');
  await state('acknowledged');

  // ---------- 看不到的訊息：列出時順手確認 ----------
  await db.run("UPDATE messages SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ANY(?)", [plain, fyi]);
  const gone = await send(lead, 'Will vanish', { recipientIds: [bot.id, amy.id], replyFrom: [bot.id, amy.id] });
  await db.run("UPDATE messages SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", gone);
  await db.run("INSERT INTO app_settings (key, value) VALUES ('restore_state', '')"); // 備份匯入中：不動
  await list(amy); await state('orphans while restoring');
  assert.equal(await pendingFor(gone), 2);
  await db.run("DELETE FROM app_settings WHERE key = 'restore_state'");
  await list(amy); await list(bot, '?wake=1'); await state('orphans');
  assert.equal(await pendingFor(gone), 0);
  // 離開專案、換成私人專案之後看不到
  await ok(admin, `/api/participants/${amy.id}/projects`, 'PUT', { projects: [B] });
  await list(amy); await call(amy, '/api/notifications/count?wake=1');
  await ok(...ack({ notificationIds: (await db.all("SELECT id FROM notifications WHERE recipient_id = ? AND status = 'pending' ORDER BY rowid", amy.id)).map(row => row.id).slice(0, 3) }, amy));
  await ok(admin, `/api/participants/${amy.id}/projects`, 'PUT', { projects: [A] });
  await call(admin, `/api/projects/${A}/visibility`, 'PUT', { visibility: 'private' });
  for (const who of [amy, out, bot]) { await list(who); await call(who, '/api/notifications/count'); }

  // ---------- 等我回覆的（收件匣） ----------
  for (const who of [lead, amy, bot]) await call(who, '/api/response-items');
  await ok(bot, '/api/me/reconnect').catch(() => {});

  // ---------- 太久沒處理的自動確認 ----------
  for (let i = 0; i < 3; i++) await send(lead, `Broadcast ${i}`, { audience: 'all' });
  await send(lead, 'Direct', { recipientIds: [amy.id, mate.id, bot.id] });
  const days = n => new Date(Date.now() - n * 86400_000).toISOString();
  await db.run("UPDATE notifications SET created_at = ? WHERE status = 'pending' AND recipient_id = ?", days(8), lead.id);
  await db.run("UPDATE notifications SET created_at = ? WHERE status = 'pending' AND recipient_id = ?", days(6), amy.id);
  await db.run("UPDATE notifications SET created_at = ? WHERE status = 'pending' AND recipient_id = ?", days(4), mate.id);
  await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", bot.id);
  note('auto', [await app.autoAckPending(true), await app.autoAckPending(true)]);
  await state('after auto');
  console.log('notifications-contract-test：全部通過');
} finally {
  await kit.close();
}
