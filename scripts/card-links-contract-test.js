// 卡片關聯的 3 支 API，和前置卡完成、母卡結案時的連動：回應內容、錯誤代碼、檢查順序、紀錄、通知。
// 用法：node scripts/card-links-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('card-links-contract', { archiveEveryMs: '0' });
const { db, call, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案';
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), viewer = await person('Viewer', [A]), out = await person('Out', []);
  const bot = await ai(lead, 'Bot', [A]), helper = await ai(amy, 'Helper', [A]);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }] });
  let made = 0;
  const newCard = async (more = {}, who = lead) => (await ok(who, '/api/cards', 'POST', { project: A, type: '工作', title: `Card ${++made}`, requestId: `card-${made}`, status: '待處理', ...more })).cardId;
  const at = (id, other = '') => `/api/cards/${id}/links${other && `/${other}`}`;
  const link = (id, kind, cardId, who = lead) => [who, at(id), 'POST', { kind, cardId }];
  const unlink = (id, other, who = lead) => [who, at(id, other), 'DELETE'];
  const set = async (id, status, who = lead, more = {}) => { const { version } = await ok(who, `/api/cards/${id}`); return ok(who, `/api/cards/${id}`, 'PATCH', { status, version, ...more }); };

  const api = await newCard({ ownerId: helper.id }), page = await newCard({ ownerId: bot.id }), docs = await newCard({ ownerId: amy.id }), test = await newCard();
  const far = await newCard({ project: B }), diary = await newCard({ type: '人類紀錄', status: undefined });
  const mine = await newCard({ ownerId: bot.id }, bot);

  // 守門 → 卡片 → 種類 → 另一張 → 自己 → 人類紀錄 → 權限 → 已連過 → 互相等
  await fails(401, 'INVALID_TOKEN', null, at(api));
  await fails(403, 'READ_ONLY', ...link(api, 'x', '', viewer));
  await call(...link(api, 'blockedBy', `Token ${bot.token}`));
  for (const id of ['nope', 'ZZZ-9', 'C-1', 'C-9999', 'C-101']) { await call(lead, at(id)); await call(...link(id, 'blockedBy', api)); await call(...unlink(id, api)); }
  await fails(403, 'CARD_FORBIDDEN', amy, at(far));
  await fails(403, 'CARD_FORBIDDEN', out, at(api));
  for (const body of [{}, { kind: 'x', cardId: page }, { kind: 'blocks' }]) await fails(400, 'INVALID_REQUEST', lead, at(api), 'POST', body);
  await fails(404, 'NOT_FOUND', ...link(api, 'blocks', 'nope'));
  await fails(403, 'CARD_FORBIDDEN', ...link(api, 'blocks', far, amy));
  await fails(400, 'LINK_SELF', ...link(api, 'related', api));
  await fails(400, 'LINK_NOTE', ...link(api, 'related', diary));
  await fails(400, 'LINK_NOTE', ...link(diary, 'related', api));
  await fails(403, 'NOT_CARD_OWNER', ...link(docs, 'related', test, bot));
  await fails(404, 'LINK_NOT_FOUND', ...unlink(api, page));
  await ok(...link(page, 'blockedBy', api));
  await fails(409, 'LINK_EXISTS', ...link(api, 'related', page));
  await fails(409, 'LINK_EXISTS', ...link(page, 'blockedBy', api));
  await ok(...link(page, 'blocks', docs, bot));
  await ok(...link(docs, 'related', api));
  await ok(...link(test, 'blockedBy', docs));
  await ok(...link(test, 'related', far));
  await fails(409, 'LINK_CYCLE', ...link(api, 'blockedBy', test));
  await fails(409, 'LINK_CYCLE', ...link(test, 'blocks', page));
  await ok(...link(api, 'related', test));
  await ok(...link(mine, 'blocks', docs, bot));

  // 讀：整條鏈、看不到的不列、看板摘要、接單提醒
  for (const id of [api, page, docs, test, diary, mine]) await ok(lead, at(id));
  await ok(amy, at(test));
  await ok(helper, at(test));
  for (const who of [lead, amy, bot]) { await ok(who, '/api/cards?status=open'); await ok(who, `/api/cards/${test}`); await ok(who, `/api/cards/${docs}`); }
  const task = await ok(lead, '/api/messages', 'POST', { project: A, text: `[交接] ${page} please`, recipientIds: [bot.id], replyFrom: [bot.id], requestId: 'task' });
  await ok(bot, '/api/messages', 'POST', { project: A, text: `[接單] ${page} on it`, replyToMessageId: task.messageId, requestId: 'accept' });

  // 移除
  await fails(403, 'NOT_CARD_OWNER', ...unlink(docs, api, bot));
  await fails(404, 'NOT_FOUND', ...unlink(docs, 'nope'));
  await fails(403, 'READ_ONLY', ...unlink(docs, api, viewer));
  await ok(...unlink(docs, api));
  await ok(...unlink(docs, mine));
  await fails(404, 'LINK_NOT_FOUND', ...unlink(docs, api));

  // 前置卡做完：最後一張才通知，重開再做完再通知；沒有負責人、負責人自己做完的不通知
  await ok(...link(page, 'blockedBy', test).with(3, { kind: 'related', cardId: mine }));
  const second = await newCard({ ownerId: amy.id });
  await ok(...link(page, 'blockedBy', second));
  await set(api, '已完成');
  await ok(lead, at(page));
  await set(second, '已完成', amy);
  await ok(lead, `/api/cards/${page}`);
  await set(second, '進行中');
  await ok(lead, `/api/cards/${page}`);
  await set(second, '已完成');
  await set(page, '已完成', bot, {});
  await set(docs, '已封存');
  await ok(lead, `/api/cards/${test}`);
  const [free, waiter] = [await newCard({ ownerId: bot.id }), await newCard({ ownerId: bot.id })];
  await ok(...link(waiter, 'blockedBy', free));
  await set(free, '已完成', bot);
  await ok(bot, `/api/cards/${waiter}`);

  // 舊資料的「已取消」：不算還沒完成的前置卡
  const [gone, final, held] = [await newCard(), await newCard(), await newCard({ ownerId: bot.id })];
  await ok(...link(held, 'blockedBy', gone));
  await ok(...link(held, 'blockedBy', final));
  await db.run("UPDATE cards SET status = '已取消' WHERE title = ?", `Card ${made - 2}`);
  await set(final, '已完成');
  await ok(bot, `/api/cards/${held}`);
  assert.equal((await db.all("SELECT text FROM card_log WHERE via = '前置卡' AND text LIKE ?", `%${final}%`)).length, 1);

  // 母卡結案：子卡一起結，等子卡的也解除
  const parent = await newCard({ ownerId: lead.id }), child = await newCard({ ownerId: bot.id, parent }), next = await newCard({ ownerId: helper.id });
  await ok(...link(next, 'blockedBy', child));
  await set(parent, '已完成');
  await ok(lead, `/api/cards/${child}`);
  await ok(lead, `/api/cards/${next}`);

  // 沒送出去的通知：下次讀清單時補送；內容壞掉、卡不在了、對象是自己的就丟掉
  const { seq } = await db.get('SELECT seq FROM cards WHERE title = ?', 'Card 1');
  const waiting = await newCard({ ownerId: helper.id });
  const { seq: target } = await db.get('SELECT seq FROM cards ORDER BY seq DESC LIMIT 1');
  const jobs = [{ seq: target, by: lead.id, card: api, st: '已完成', all: true, ev: '2026-01-02T00:00:00.000Z' }, { seq: target, by: lead.id, card: api, st: '已封存', all: false, ev: '2026-01-03T00:00:00.000Z' }, { seq: target, by: helper.id, card: api, st: '已完成', all: true, ev: 'x' }, { seq: 99999, by: lead.id, card: api, st: '已完成', all: true, ev: 'y' }, { seq, by: lead.id, card: api, st: '已完成', all: true, ev: 'z' }];
  for (const [i, job] of jobs.entries()) await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?)', `unblockq:${i}`, JSON.stringify(job));
  await db.run("INSERT INTO app_settings (key, value) VALUES ('unblockq:9', 'broken')");
  await ok(lead, '/api/cards?status=open');
  await new Promise(resolve => setTimeout(resolve, 300)); // 背景送
  await kit.app.flushBackground();
  await ok(helper, `/api/cards/${waiting}`);
  assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM app_settings WHERE key LIKE 'unblockq:%'")).n), 0);

  for (const [table, columns, order] of [['card_links', 'from_seq, to_seq, kind, created_by', 'rowid'], ['cards', 'seq, status, parent_seq, owner_id, version', 'seq'], ['card_log', 'card_seq, by_id, via, text', 'id'], ['card_msgs', 'card_seq, message_id', 'rowid'], ['messages', 'author_id, project, text', 'seq'], ['message_recipients', 'message_id, participant_id', 'rowid']])
    for (const row of await db.all(`SELECT ${columns} FROM ${table} ORDER BY ${order}`)) kit.note(table, row);
  console.log('card-links-contract-test：全部通過');
} catch (error) {
  console.error('card-links-contract-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await kit.close();
}
