// 母卡、子卡、上線版本：設定、批次、一起結案、版本卡、整組排進版本。回應內容、錯誤代碼、檢查順序、紀錄。
// 用法：node scripts/card-parents-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('card-parents-contract');
const { db, call, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案';
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), viewer = await person('Viewer', [A]), out = await person('Out', []);
  const bot = await ai(lead, 'Bot', [A]), other = await ai(amy, 'Other', [A]);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }] });
  let made = 0;
  const create = (more = {}, who = lead) => [who, '/api/cards', 'POST', { project: A, type: '工作', title: `Card ${++made}`, requestId: `card-${made}`, status: '待處理', ...more }];
  const newCard = async (...args) => (await ok(...create(...args))).cardId;
  const at = (id, path = '') => `/api/cards/${id}${path}`;
  const version = async id => (await ok(lead, at(id))).version;
  const seqOf = async title => (await db.get('SELECT seq FROM cards WHERE title = ?', title)).seq;

  // 建卡就掛母卡
  const top = await newCard(), decision = await newCard({ type: '決策', status: undefined, question: 'Which?' }), diary = await newCard({ type: '人類紀錄', status: undefined }), far = await newCard({ project: B });
  for (const parent of ['', 5, decision, diary, far]) await fails(400, 'INVALID_REQUEST', ...create({ parent }));
  await fails(404, 'NOT_FOUND', ...create({ parent: 'nope' }));
  await fails(400, 'INVALID_REQUEST', ...create({ parent: top, type: '決策', status: undefined }));
  await call(...create({ parent: far }, amy));
  await call(...create({ parent: top }, viewer));
  const a = await ok(...create({ parent: top, ownerId: lead.id }));
  assert.equal(a.parent.cardId, top);
  const child = a.cardId, grand = await newCard({ parent: child }), mine = await newCard({ parent: top, ownerId: bot.id }, bot), loose = await newCard();
  const closed = await newCard();
  await ok(lead, at(closed), 'PATCH', { status: '已完成', version: await version(closed) });
  await fails(409, 'CARD_PARENT_CONFLICT', ...create({ parent: closed }));

  // 改母卡：身分 → 版本 → 格式 → 能不能掛 → 繞圈
  const move = (id, parent, more = {}, who = lead) => [who, at(id), 'PATCH', { parent, ...more }];
  await call(...move(loose, top, {}, out));
  await call(...move(loose, top, {}, viewer));
  await fails(409, 'CARD_PARENT_CONFLICT', ...move(loose, top, { version: 99 }));
  for (const parent of ['', 5, decision, far]) await fails(400, 'INVALID_REQUEST', ...move(loose, parent));
  await fails(404, 'NOT_FOUND', ...move(loose, 'nope'));
  for (const id of [decision, diary]) await call(...move(id, top));
  for (const parent of [loose, closed]) await fails(409, 'CARD_PARENT_CONFLICT', ...move(loose, parent));
  await fails(409, 'CARD_PARENT_CONFLICT', ...move(top, grand));
  await ok(...move(loose, null));
  await ok(...move(loose, top, { version: await version(loose) }));
  await ok(...move(loose, top));
  await ok(...move(loose, child, {}, bot));
  await call(...move(loose, null, { title: 'Both at once' }));
  await ok(...move(closed, top)); // 做完才決定掛哪張
  await ok(...move(closed, null));
  for (const who of [lead, amy, bot]) for (const id of [top, child, grand, loose]) await ok(who, at(id));
  for (const query of ['?status=open', '?include=archived']) await ok(lead, `/api/cards${query}`);
  const timeline = `/api/projects/${A}/timeline?from=${new Date(Date.now() - 86400_000).toISOString()}&to=${new Date(Date.now() + 86400_000).toISOString()}`;
  await ok(lead, timeline);
  await call(lead, at(child), 'PATCH', { project: B, version: await version(child) });
  await call(lead, at(top), 'PATCH', { project: B, version: await version(top) });
  await call(lead, at(child), 'PATCH', { type: '人類紀錄', version: await version(child) });

  // 批次
  const batch = (cards, parent, who = lead) => [who, '/api/cards/batch-parent', 'POST', { cards, parent }];
  for (const cards of [undefined, [], Array(51).fill({ id: loose })]) await fails(400, 'INVALID_REQUEST', ...batch(cards, top));
  await call(...batch([{ id: loose }], top, viewer));
  const [b1, b2] = [await newCard(), await newCard()];
  await ok(...batch([{ id: b1, version: await version(b1) }, { id: b2, version: 99 }, { id: 5 }, { id: 'nope' }, null, { id: top }, { id: b2 }], top));
  await ok(...batch([{ id: b1 }, { id: b2 }], null));

  // 子母卡的提醒：不選母卡
  await call(lead, at(top, '/parent-prompt'), 'POST', {});
  await call(bot, at(loose, '/parent-prompt'), 'POST', {});

  // 結母卡：AI 一起結；人可以挑
  const tree = async (count = 3, who = lead, more = {}) => { const root = await newCard(more, who), kids = []; for (let i = 0; i < count; i++) kids.push(await newCard({ parent: i === 2 ? kids[1] : root, ...more }, who)); return [root, ...kids]; };
  const close = async (id, more = {}, who = lead) => [who, at(id), 'PATCH', { status: '已完成', version: await version(id), ...more }];
  const t1 = await tree();
  for (const more of [{ closeChildren: 'x' }, { closeChildren: [5] }, { closeChildren: [], detachUnchecked: 'x' }]) await fails(400, 'INVALID_REQUEST', ...await close(t1[0], more));
  await fails(409, 'CARD_PARENT_CONFLICT', ...await close(t1[0], { closeChildren: [top] }));
  // 有流程的子卡：另外記一筆是人（母卡）改的狀態
  await db.run("INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, set_by, at) VALUES (?, 'main', 1, '{\"id\":\"main\",\"steps\":[]}', ?, '2026-01-01T00:00:00.000Z')", await seqOf(`Card ${made - 1}`), lead.id);
  await ok(...await close(t1[0]));
  for (const id of t1) await ok(lead, at(id));
  const t2 = await tree();
  await ok(...await close(t2[0], { closeChildren: [t2[1]] }));
  for (const id of t2) await ok(lead, at(id));
  const t3 = await tree();
  await ok(...await close(t3[0], { closeChildren: [t3[2], t3[2]], detachUnchecked: false }));
  for (const id of t3) await ok(lead, at(id));
  const t4 = await tree();
  await ok(...await close(t4[0], { closeChildren: [] }));
  await ok(lead, at(t4[1]));
  const t5 = await tree(3, bot, { ownerId: bot.id });
  await fails(400, 'INVALID_REQUEST', ...await close(t5[0], { closeChildren: [t5[1]] }, bot));
  await ok(...await close(t5[0], {}, bot));
  for (const id of t5) await ok(bot, at(id));
  const t6 = await tree();
  await ok(lead, '/api/cards/batch-status', 'POST', { status: '已完成', statusReason: 'Done', cards: [{ id: t6[0], version: await version(t6[0]) }] });
  await ok(lead, at(t6[3]));

  // 上線版本
  const release = (id, body, who = lead) => [who, at(id, '/release'), 'PUT', body];
  const v1 = await newCard({ title: 'v1.2.0 Spring' }), v2 = await newCard({ title: '2.0.0-rc.1' }), plain = await newCard({ parent: child });
  const mark = async (id, isRelease) => ok(...release(id, { version: await version(id), isRelease }));
  for (const who of [out, viewer]) await call(...release(v1, {}, who));
  await fails(403, 'NOT_CARD_OWNER', ...release(v1, {}, other));
  await fails(400, 'INVALID_REQUEST', ...release(decision, {}));
  for (const wrong of [undefined, 'x', 99]) await fails(409, 'CARD_RELEASE_CONFLICT', ...release(v1, { version: wrong }));
  const now = await version(v1);
  for (const body of [{}, { isRelease: true, releaseCardId: v2 }, { isRelease: 'x' }, { releaseCardId: '' }, { releaseCardId: v2 }]) await fails(400, 'INVALID_REQUEST', ...release(v1, { version: now, ...body }));
  await fails(400, 'INVALID_REQUEST', ...release(plain, { version: await version(plain), isRelease: true }));
  await mark(v1, true); await mark(v1, true); await mark(v2, true);
  const assign = async (id, releaseCardId, who = lead) => release(id, { version: await version(id), releaseCardId }, who);
  await fails(400, 'INVALID_REQUEST', ...await assign(v2, v1));
  for (const target of [plain, far]) await fails(400, 'INVALID_REQUEST', ...await assign(plain, target));
  await fails(404, 'NOT_FOUND', ...await assign(plain, 'nope'));
  await ok(...await assign(plain, v1)); await ok(...await assign(plain, v1)); await ok(...await assign(plain, v2)); await ok(...await assign(plain, null)); await ok(...await assign(plain, null));
  await ok(...await assign(mine, v1, bot));
  await fails(409, 'CARD_RELEASE_CONFLICT', ...release(v1, { version: await version(v1), isRelease: false }));
  await call(lead, at(v1), 'PATCH', { title: 'No version', version: await version(v1) });
  await call(lead, at(v1), 'PATCH', { project: B, version: await version(v1) });
  await call(lead, at(mine), 'PATCH', { type: '決策', version: await version(mine) });
  for (const who of [lead, bot]) { await ok(who, at(plain, '/release-options')); await ok(who, at(v1)); await ok(who, at(mine)); }
  await call(out, at(plain, '/release-options'));

  // 整組排進母卡的版本
  const group = async (id, who = lead, wanted) => [who, at(id, '/release-group'), 'POST', { version: wanted ?? await version(id) }];
  await fails(409, 'CARD_RELEASE_CONFLICT', ...await group(child));
  await ok(...await assign(child, v2));
  await fails(409, 'CARD_RELEASE_CONFLICT', ...await group(child, lead, 99));
  await fails(403, 'NOT_CARD_OWNER', ...await group(child, bot));
  assert.ok((await ok(...await group(child))).updated >= 2);
  assert.equal((await ok(...await group(child))).updated, 0);
  await ok(lead, at(v2));
  await db.run("UPDATE cards SET status = '已取消' WHERE seq = ?", await seqOf('2.0.0-rc.1'));
  await fails(409, 'CARD_RELEASE_CONFLICT', ...await group(child));
  await ok(lead, at(plain, '/release-options'));
  await mark(v1, true);
  await ok(lead, timeline);

  for (const [table, columns, order] of [['cards', 'seq, project, type, title, status, owner_id, parent_seq, is_release, release_card_seq, done_by, verified_by, version', 'seq'], ['card_log', 'card_seq, by_id, via, text', 'card_seq, id'], ['card_step_events', 'card_seq, step_id, ev, value, reason, by_id', 'seq'], ['messages', 'author_id, project, text', 'seq']])
    for (const row of await db.all(`SELECT ${columns} FROM ${table} ORDER BY ${order}`)) kit.note(table, row);
  console.log('card-parents-contract-test：全部通過');
} catch (error) {
  console.error('card-parents-contract-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await kit.close();
}
