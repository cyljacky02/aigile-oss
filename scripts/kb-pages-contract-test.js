// 知識頁的 9 支 API：回應內容、錯誤代碼和檢查順序。整理卡、過時、搜尋的情境在 kb-pages-test。
// 用法：node scripts/kb-pages-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('kb-pages-contract');
const { db, call, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案';
const KB = `/api/projects/${A}/kb`;
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), out = await person('Out', []);
  await db.run("INSERT INTO app_settings (key, value) VALUES ('project_leaders', ?)", JSON.stringify({ [A]: [lead.id] }));
  const bot = await ai(lead, 'Bot', [A]), second = await ai(lead, 'Second', [A]), far = await ai(admin, 'Far', [B]);
  let made = 0;
  /** 直接放一份文件，只填這裡要看的欄位 */
  async function doc(id, fields = {}) {
    const at = `2026-01-01T00:00:${String(made++).padStart(2, '0')}.000Z`;
    const row = { id, project: A, name: `${id}.md`, ext: 'md', mime: 'text/markdown', size: 1, sha256: `sha-${id}`, uploader_id: lead.id, created_at: at, updated_at: at, in_kb: 1, kb_status: 'indexed', ...fields };
    await db.run(`INSERT INTO docs (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`, ...Object.values(row));
  }
  for (const id of ['d1', 'd2', 'd3']) await doc(id);
  await doc('secret', { kb_status: 'secret' });
  await doc('outside', { in_kb: 0 });
  await doc('elsewhere', { project: B });
  await doc('gone', { deleted_at: '2026-01-02T00:00:00.000Z' });
  await doc('humans');
  await ok(lead, '/api/cards', 'POST', { project: A, type: '工作', title: 'Card', requestId: 'r-card' });
  const seq = (await db.get('SELECT seq FROM cards ORDER BY seq DESC LIMIT 1')).seq;
  await db.run('INSERT INTO card_attachments (card_seq, doc_id, human_only) VALUES (?,?,1)', seq, 'humans');

  // 不是成員、沒有這個專案：每一支都是 404，而且先於其他檢查
  const every = [['settings', 'GET'], ['settings', 'PUT', {}], ['organize', 'POST', {}], ['pages', 'GET'], ['pages', 'POST', {}], ['pages/x', 'GET'], ['pages/x', 'PATCH', {}], ['pages/x/return', 'POST', {}], ['pages/x/refresh', 'POST', {}], ['pages/x', 'DELETE']];
  for (const [path, method, body] of every) {
    await fails(404, 'NOT_FOUND', out, `${KB}/${path}`, method, body);
    await fails(404, 'NOT_FOUND', admin, `/api/projects/nope/kb/${path}`, method, body);
    await fails(401, 'INVALID_TOKEN', null, `${KB}/${path}`, method, body);
  }
  // 只有負責人和管理員能做的：先看身分，再看內容和頁面在不在
  for (const [path, method, body] of [every[1], every[2], ...every.slice(7)])
    for (const someone of [amy, bot]) await fails(403, 'FORBIDDEN', someone, `${KB}/${path}`, method, body);

  // 設定
  const setAi = (someone, aiId) => [someone, `${KB}/settings`, 'PUT', { aiId }];
  assert.equal((await ok(amy, `${KB}/settings`)).canManage, false);
  for (const wrong of [amy.id, far.id, 'nope']) await fails(400, 'INVALID_REQUEST', ...setAi(lead, wrong));
  await fails(400, 'KB_NO_AI', lead, `${KB}/organize`, 'POST', { docIds: ['d1'] });
  assert.deepEqual(await ok(...setAi(lead, bot.id)), { project: A, aiId: bot.id });
  assert.deepEqual(await ok(...setAi(lead, '')), { project: A, aiId: null });
  assert.deepEqual(await ok(lead, `${KB}/settings`, 'PUT', {}), { project: A, aiId: '' });
  await ok(...setAi(admin, bot.id));
  await ok(lead, `${KB}/settings`);

  // 請 AI 整理
  const organize = (docIds, more) => [lead, `${KB}/organize`, 'POST', { docIds, ...more }];
  for (const wrong of [undefined, 'd1', [], Array.from({ length: 51 }, (_, i) => `x${i}`)]) await fails(400, 'INVALID_REQUEST', ...organize(wrong));
  await fails(400, 'KB_NOTHING', ...organize(['secret', 'outside', 'elsewhere', 'gone', 'humans', 'nope']));
  await fails(400, 'KB_NO_AI', ...organize(['d1'], { aiId: far.id }));
  const first = await ok(...organize(['d1', 'd1', 'secret']));
  assert.deepEqual([first.queued, first.skipped, first.ai.name], [1, ['secret'], 'Bot']);
  await fails(400, 'KB_NOTHING', ...organize(['d1']));
  assert.deepEqual((await ok(...organize(['d2']))).cards, first.cards, '還沒接單就併進同一張');
  assert.notDeepEqual((await ok(...organize(['d3'], { aiId: second.id }))).cards, first.cards, '別隻 AI 另開一張');
  await db.run("UPDATE cards SET status = '進行中' WHERE seq = (SELECT kb_card FROM docs WHERE id = 'd1')");
  await ok(amy, `/api/projects/${A}/docs`);

  // 寫頁：身分 → 頁面在不在 → 欄位 → 來源 → 通知 → 密鑰
  const page = { kind: 'source', title: 'Zeta', summary: 'About zeta', body: '# Zeta\n**Bold** 〔d1.md › 1〕', sources: ['d1'] };
  const write = (body, id, someone = bot) => [someone, `${KB}/pages${id ? `/${id}` : ''}`, id ? 'PATCH' : 'POST', body];
  await fails(403, 'FORBIDDEN', ...write({}, null, lead));
  await fails(403, 'FORBIDDEN', ...write({}, 'nope', lead));
  await fails(404, 'NOT_FOUND', ...write({}, 'nope'));
  for (const wrong of [{ kind: 'x', title: '' }, { title: '' }, { title: 'x'.repeat(101) }, { summary: 'x'.repeat(121) }, { body: ' ' }, { body: 'x'.repeat(20_001) },
    { sources: undefined }, { sources: 'd1' }, { sources: [] }, { sources: Array.from({ length: 31 }, (_, i) => `x${i}`) },
    { sources: ['d1', 'elsewhere', 'gone', 'humans'] }, { notices: ['nope'] }, { notices: ['1', '2', '3', '4', '5', '6'] }])
    await fails(400, 'INVALID_REQUEST', ...write({ ...page, ...wrong }));
  const message = async (someone, project) => (await ok(someone, '/api/messages', 'POST', { text: '[需確認] Conflict', recipientIds: [admin.id], project, requestId: `r-${project}` })).messageId;
  const here = await message(lead, A), there = await message(admin, B);
  await fails(400, 'INVALID_REQUEST', ...write({ ...page, notices: [here, there] }));
  await fails(400, 'SECRET_IN_TEXT', ...write({ ...page, body: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----' }));
  const zeta = await call(...write({ ...page, sources: ['d1', 'd1'], notices: [here], cardId: first.cards[0] }));
  assert.equal(zeta.status, 201);
  const id = zeta.body.pageId;
  const queued = async () => (await db.all("SELECT id FROM docs WHERE kb_org = 'todo' ORDER BY id")).map(row => row.id);
  assert.deepEqual(await queued(), ['d2', 'd3'], '寫了頁就不再排');
  const alpha = (await ok(...write({ ...page, title: 'alpha', summary: undefined, sources: ['d2', 'outside'] }, null, second))).pageId;
  await ok(...write({ ...page, kind: 'topic', title: '主題', sources: ['d1', 'd2'] }));
  await ok(amy, `${KB}/pages`);
  await ok(amy, `${KB}/pages/${id}`);
  await fails(404, 'NOT_FOUND', amy, `${KB}/pages/nope`);
  await ok(amy, `${KB}/search?q=zeta`);
  await ok(amy, `${KB}/search?q=100%25`);

  // 退回、請 AI 更新、改寫
  const act = (what, body, target = id) => [lead, `${KB}/pages/${target}/${what}`, 'POST', body];
  await fails(404, 'NOT_FOUND', ...act('return', {}, 'nope'));
  for (const reason of [undefined, ' ', 'x'.repeat(301)]) await fails(400, 'INVALID_REQUEST', ...act('return', { reason }));
  await fails(404, 'NOT_FOUND', ...act('refresh', {}, 'nope'));
  await fails(409, 'KB_NOT_STALE', ...act('refresh', {}));
  const returned = await ok(...act('return', { reason: 'Wrong number' }));
  assert.equal(returned.ai.name, 'Bot');
  assert.deepEqual([(await ok(...act('return', { reason: 'Again' }))).reused, (await ok(...act('refresh', {}))).cardId], [true, returned.cardId], '還沒做完就沿用同一張');
  await ok(amy, `${KB}/pages/${id}`);
  await ok(...write({ summary: ' New ' }, id, second));
  const after = await ok(amy, `${KB}/pages/${id}`);
  assert.deepEqual([after.status, after.summary, after.title, after.author.name, after.updateCard], ['published', 'New', 'Zeta', 'Second', undefined]);
  await ok(...write({ cardId: '', notices: [] }, id));

  // 來源移出知識庫、寫的 AI 不在了
  await ok(...act('return', { reason: 'Old' }, alpha));
  await db.run("UPDATE cards SET status = '已完成' WHERE seq = (SELECT update_card FROM kb_pages WHERE id = ?)", alpha);
  await db.run("UPDATE docs SET in_kb = 0 WHERE id IN ('d2', 'outside')");
  await fails(409, 'KB_SOURCE_OUT', ...act('refresh', {}, alpha));
  for (const gone of [bot, second]) await ok(admin, `/api/participants/${gone.id}/projects`, 'PUT', { projects: [B] });
  await fails(400, 'KB_NO_AI', ...act('return', { reason: 'Nobody' }));
  const orphan = await ok(amy, `${KB}/pages/${id}`);
  assert.deepEqual([orphan.status, orphan.staleNote, orphan.updateCard], ['stale', 'Lead 退回：Nobody', undefined], '現況：回錯誤，但頁面已經標成可能過時');

  // 刪除來源、刪除頁面
  await ok(lead, `/api/projects/${A}/docs/d1`, 'DELETE');
  await ok(amy, `${KB}/pages/${id}`);
  const remove = [lead, `${KB}/pages/${id}`, 'DELETE'];
  assert.deepEqual(await ok(...remove), { ok: true, pageId: id });
  await fails(404, 'NOT_FOUND', ...remove);
  await ok(amy, `${KB}/pages`);
  const events = await db.all("SELECT actor_id, text FROM project_events WHERE text LIKE '%知識%' ORDER BY id");
  assert.equal(events.length, 8, JSON.stringify(events));
  console.log('kb-pages-contract-test：全部通過');
} catch (error) {
  console.error('kb-pages-contract-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await kit.close();
}
