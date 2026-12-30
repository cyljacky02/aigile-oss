// 審查的 11 支 API，和請人同意 commit 前的檢查：回應內容、錯誤代碼、檢查順序、留下的紀錄。完整情境在 review-test。
// 用法：node scripts/reviews-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const sha = letter => letter.repeat(40);
const web = 'https://github.com/example/web', api = 'https://github.com/example/api';
/** 假的 GitHub：版本 e 開頭的找不到，其他的都有兩個檔 */
let fetched = 0;
const files = [{ filename: 'src/a.js', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1,2 @@\n-old\n+new\n+more' }, { filename: 'migrations/9_x.sql', status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+SELECT 1' }];
async function gitFetch(url) {
  fetched++;
  const [, version] = /commits\/(\w+)/.exec(url) ?? [];
  if (version?.startsWith('e')) return Response.json({}, { status: 404 });
  return Response.json({ sha: version, files, parents: [{ sha: sha('0') }], full_name: 'example/web', default_branch: 'main', commit: { sha: sha('9') } });
}
const kit = await contractKit('reviews-contract', { gitFetch });
const { db, ok, fails, call, person, ai } = kit;
const A = '預設專案', B = '第二專案';
const settings = `/api/projects/${A}/review-settings`;
const bytes = text => new TextEncoder().encode(text);
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A]), amy = await person('Amy', [A]), out = await person('Out', []);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A] }] });
  const bot = await ai(lead, 'Bot', [A]), helper = await ai(amy, 'Helper', [A]), sibling = await ai(lead, 'Sibling', [A]);
  await db.run("INSERT INTO skill_syncs (ai_id, tool) VALUES (?, 'claude'), (?, 'codex'), (?, 'other')", bot.id, helper.id, sibling.id);
  await ok(lead, `/api/projects/${A}/repo`, 'PUT', { items: [{ name: 'Web', url: web, branch: 'main', primary: true }, { name: 'Api', url: `${api}.git`, branch: 'dev', primary: false }] });
  let made = 0;
  const newCard = async (who = bot, more = {}) => (await ok(who, '/api/cards', 'POST', { project: A, type: '工作', title: 'Card', requestId: `card-${++made}`, ...more })).cardId;
  const card = await newCard(), at = `/api/cards/${card}`;

  // 設定
  await fails(403, 'PROJECT_FORBIDDEN', out, settings);
  for (const someone of [out, amy, bot]) await fails(403, 'FORBIDDEN', someone, settings, 'PUT', { cards: 'x' });
  const set = body => [lead, settings, 'PUT', body];
  await ok(amy, settings);
  for (const body of [{ cards: 'x' }, { who: 'x' }, { humanPass: 'x' }, { differ: 'x' }, { diffTool: 1 }, { need: 3 }, { needHuman: 1 }, { notOwner: 'x' }, { roles: 'x' }, { roles: [''] }, { members: Array(31).fill('x') }, { who: 'ai', need: 2, needHuman: true }]) await fails(400, 'INVALID_REQUEST', ...set(body));
  await ok(...set({ who: 'members', members: [amy.id, ' nope '], need: 2, needHuman: true }));
  await ok(...set({ who: 'roles', roles: ['PG', 'PG'], diffTool: true, need: 1 }));
  await ok(...set({}));
  assert.equal((await ok(bot, at)).review, undefined, '不審的專案沒有審查欄');

  // 模型
  await fails(403, 'FORBIDDEN', amy, '/api/me/model', 'PUT', {});
  for (const model of [undefined, '', 5, '模型', 'x'.repeat(81)]) await fails(400, 'INVALID_REQUEST', bot, '/api/me/model', 'PUT', { model });
  await ok(bot, '/api/me/model', 'PUT', { model: ' claude-opus ' });
  await ok(bot, '/api/me/model', 'PUT', { model: 'claude-opus-2' });

  // 連線測試
  const probe = (body, who = lead) => [who, `/api/projects/${A}/repo/test`, 'POST', body];
  await fails(403, 'FORBIDDEN', ...probe({}, amy));
  for (const body of [{}, { url: 'x' }, { url: web, readKey: '中 文' }]) await fails(400, 'INVALID_REQUEST', ...probe(body));
  await ok(...probe({ url: web }));
  await ok(...probe({ url: web, branch: 'dev', readKey: 'key' }));

  // 送審：先看內容，再看身分
  const good = { version: sha('a'), note: 'Changed it' };
  const ask = (body, who = bot, target = at) => [who, `${target}/review-request`, 'POST', { ...good, ...body }];
  await fails(404, 'NOT_FOUND', ...ask({}, bot, '/api/cards/nope'));
  await call(...ask({}, out));
  for (const body of [{ version: undefined }, { version: 'short' }, { version: 'x y z 1 2 3' }, { changeManifest: {} }, { worktree: '' }, { local: false }, { tests: 'x' }, { tests: [{ name: 'x' }] }, { tests: [{ name: ' ', passed: true }] },
    { note: ' ' }, { note: 'x'.repeat(501) }, { isCode: 'x' }, { reviewerId: 5 }, { branch: 'a b' }, { branch: 'x'.repeat(101) }, { model: '模型' }]) await fails(400, 'INVALID_REQUEST', ...ask(body));
  await fails(400, 'INVALID_REQUEST', ...ask({ diffDocId: 'nope' }));
  await fails(400, 'INVALID_REQUEST', ...ask({ repo: 'Nope' }));
  await ok(...set({ cards: 'all', who: 'any', differ: 'any', notOwner: false }));
  await fails(409, 'REVIEW_REQUIRED', bot, '/api/messages', 'POST', { project: A, text: `[需確認] ${card} 請同意 commit`, replyFrom: [lead.id], requestId: 'early' });
  for (const reviewerId of ['nope', bot.id, out.id]) await fails(400, 'REVIEWER_NOT_ALLOWED', ...ask({ reviewerId }));
  await ok(...set({ who: 'human' }));
  await fails(400, 'REVIEWER_NOT_ALLOWED', ...ask({ reviewerId: helper.id }));
  await ok(...set({ who: 'members', members: [] }));
  await fails(409, 'NO_REVIEWER', ...ask({}));
  await ok(...set({ who: 'any', notOwner: true }));
  await fails(400, 'REVIEWER_NOT_ALLOWED', ...ask({ reviewerId: sibling.id }));
  await ok(...set({ notOwner: false, differ: 'vendor' }));

  // 第一輪：要改
  const reply = (body, who = helper, target = at) => [who, `${target}/review`, 'POST', { result: 'pass', version: sha('a'), ...body }];
  await fails(409, 'NOT_REQUESTED', ...reply({}));
  const first = await ok(...ask({ reviewerId: helper.id, branch: 'topic', tests: [{ name: 'unit', passed: true, extra: 1 }], model: 'claude-opus-3' }));
  assert.equal(first.changeSource, '從主機取得');
  await ok(bot, at);
  await ok(helper, '/api/reviews/mine');
  await ok(lead, `/api/projects/${A}/review-settings`);
  await ok(amy, `${at}/review-changes/${first.messageId}`);
  await ok(amy, `${at}/review-changes/nope`);
  await call(out, `${at}/review-changes/${first.messageId}`);
  for (const body of [{ result: 'x' }, { comment: 'x'.repeat(1001) }, { result: 'changes' }, { model: '模型' }]) await fails(400, 'INVALID_REQUEST', ...reply(body));
  await fails(403, 'NOT_REVIEWER', ...reply({}, amy));
  await fails(409, 'ROUND_CHANGED', ...reply({ roundId: 'nope' }));
  await fails(409, 'VERSION_MISMATCH', ...reply({ version: sha('b') }));
  assert.equal((await ok(...reply({ result: 'changes', comment: 'Fix it', roundId: first.messageId, model: 'gpt-5' }))).state, 'changes');
  await fails(409, 'REVIEW_CLOSED', ...reply({}));

  // 第二輪：預設同一位；同版本送過兩次，要說是哪一輪
  const second = await ok(...ask({}));
  assert.deepEqual(second.reviewers.map(who => who.name), ['Helper']);
  await fails(409, 'ROUND_REQUIRED', ...reply({}));
  await ok(...set({ differ: 'model' }));
  await fails(403, 'REVIEWER_NOT_ALLOWED', ...reply({ roundId: second.messageId, model: 'CLAUDE-opus-3' }));
  await ok(...reply({ roundId: second.messageId, version: sha('a').slice(0, 7), model: 'gpt-5' }));
  await fails(409, 'ALREADY_REVIEWED', ...reply({ roundId: second.messageId }));
  await ok(amy, at);

  // 請人同意 commit：版本對不上只警告
  const commit = (text, n) => [bot, '/api/messages', 'POST', { project: A, text: `[需確認] ${card} 請同意 commit\n${text}`, replyFrom: [lead.id], requestId: `commit-${n}` }];
  for (const [n, text] of ['', `版本：${sha('a')}`, `版本：${sha('b')}`, `基底 ${sha('b')}`].entries()) await ok(...commit(text, n));
  await ok(amy, at);

  // 新版本：原本的通過作廢。要兩位、至少一位是人；人通過就算同意 commit
  await ok(...set({ need: 2, needHuman: true, humanPass: 'combined', differ: 'any' }));
  const third = await ok(...ask({ version: sha('b'), reviewerId: lead.id, repo: 'Api' }));
  assert.equal(third.reviewers.length, 2);
  const other = third.reviewers.find(who => who.name !== 'Lead');
  const otherOne = { [helper.id]: helper, [sibling.id]: sibling, [amy.id]: amy, [admin.id]: admin }[other.participantId];
  assert.equal((await ok(...reply({ version: sha('b') }, otherOne))).state, 'waiting');
  await ok(lead, '/api/reviews/mine');
  assert.ok(JSON.stringify(await ok(lead, '/api/response-items')).includes(third.messageId), '收件匣也列得到');
  assert.equal((await ok(...reply({ version: sha('b'), approveCommit: true, comment: 'Nice' }, lead))).approvedCommit, true);
  assert.equal((await ok(amy, at)).review.state, 'passed');
  await ok(...set({ need: 1 }));

  // 抓不到差異、不是程式、找不到對應的程式庫
  const plain = await newCard(), plainAt = `/api/cards/${plain}`;
  await ok(...ask({ version: sha('e'), reviewerId: helper.id }, bot, plainAt));
  await ok(...ask({ version: 'fingerprint-1', reviewerId: helper.id }, bot, plainAt));
  await ok(...ask({ version: sha('c'), isCode: false, reviewerId: helper.id }, bot, plainAt));
  await ok(...ask({ version: sha('c'), origin: 'https://github.com/other/x', reviewerId: helper.id }, bot, plainAt));
  await ok(amy, plainAt);

  // 本機附差異
  const localAt = `/api/cards/${await newCard(bot, { ownerId: bot.id })}`;
  const snapshot = (version, more = {}) => ({ version, repositories: [{ origin: web, fingerprint: 'f'.repeat(64), sha: version, base: null }],
    files: [{ origin: web, name: 'src/b.js', status: 'M', added: 3, removed: 1, lines: ['@@ -1 +1 @@', '+x'] }, { origin: web, name: 'migrations/8_y.sql', status: 'A', added: 1, removed: 0 }], ...more });
  const round = await ok(...ask({ local: true, origins: [web], reviewerId: helper.id }, bot, localAt));
  assert.equal(round.fallback, 'content');
  const attach = (body, who = bot, id = round.messageId) => [who, `${localAt}/review-changes/${id}`, 'POST', body];
  await call(...attach({}, out));
  await fails(409, 'ROUND_CHANGED', ...attach({}, bot, 'nope'));
  await fails(409, 'ROUND_CHANGED', ...attach({}, helper));
  for (const body of [{}, snapshot(sha('b')), snapshot(sha('a'), { files: [{ origin: api, name: 'x', status: 'M', added: 0, removed: 0 }] }), snapshot(sha('a'), { repositories: [] })]) await fails(400, 'INVALID_REQUEST', ...attach(body));
  await ok(...attach(snapshot(sha('a'))));
  await fails(403, 'FALLBACK_OFF', ...attach(snapshot(sha('a'))));
  await ok(amy, `${localAt}/review-changes/${round.messageId}`);
  await ok(amy, localAt);
  await db.run('UPDATE review_change_sets SET manifest = replace(manifest, \'"expiresAt":\', \'"expiresAt":1,"was":\') WHERE round_id = ?', round.messageId);
  await ok(amy, `${localAt}/review-changes/${round.messageId}`);
  await ok(...ask({ version: sha('b'), local: true, origins: ['https://github.com/other/x'], reviewerId: helper.id }, bot, localAt));

  // 只上傳比較、不送審
  const upload = (body, who = bot) => [who, `${localAt}/change-upload`, 'POST', { version: sha('c'), origins: [web], ...body }];
  await call(...upload({}, out));
  for (const body of [{ version: 'x' }, { note: 'x'.repeat(501) }, { origins: undefined }, { origins: [web, web] }, { origins: ['https://github.com/other/x'] }]) await fails(400, 'INVALID_REQUEST', ...upload(body));
  await ok(...upload({}));
  await ok(...upload({ ...snapshot(sha('c')), note: 'For later' }));
  await ok(...upload(snapshot(sha('d'), { byteLimit: true, files: Array.from({ length: 3 }, (_, i) => ({ origin: web, name: `big${i}.js`, status: 'M', added: 400, removed: 0, lines: Array(400).fill(`+${'x'.repeat(200)}`) })) })));
  await ok(amy, localAt);

  // 上傳 diff 檔
  const diff = (query, content = bytes('diff'), who = bot) => [who, `${localAt}/review-diff?${query}`, 'POST', content];
  await call(...diff('declared=review-diff', bytes('x'), out));
  await fails(400, 'INVALID_REQUEST', ...diff(''));
  await fails(400, 'INVALID_REQUEST', ...diff('declared=review-diff', new Uint8Array(0)));
  await fails(413, 'FILE_TOO_LARGE', ...diff('declared=review-diff', new Uint8Array(2 * 1048576 + 1)));
  const doc = await ok(...diff(`declared=review-diff&version=${sha('a')}!`));
  await ok(...ask({ diffDocId: doc.docId, version: sha('f'), reviewerId: helper.id }, bot, localAt));

  // 關掉上傳
  await ok(...set({ diffUpload: false }));
  await fails(403, 'DIFF_UPLOAD_OFF', ...diff('declared=review-diff'));
  await fails(403, 'DIFF_UPLOAD_OFF', ...upload({}));
  await fails(403, 'DIFF_UPLOAD_OFF', ...ask({ diffDocId: doc.docId }));
  await ok(...ask({ version: sha('1'), local: true, origins: [web], reviewerId: helper.id }, bot, localAt));
  await ok(...ask({ version: sha('2'), reviewerId: helper.id }, bot, localAt));
  await ok(...set({ localFallback: true }));
  assert.equal((await ok(...upload({}))).mode, 'summary');
  await fails(400, 'INVALID_REQUEST', ...upload(snapshot(sha('c'))));
  const summary = await ok(...ask({ version: sha('3'), local: true, origins: [web], reviewerId: helper.id }, bot, localAt));
  assert.equal(summary.fallback, 'summary');
  await ok(...attach(snapshot(sha('3'), { files: [{ origin: web, name: 'x', status: 'M', added: 0, removed: 0 }] }), bot, summary.messageId));

  // 流程的要審查步驟：規則看流程；退件會退回
  const approval = { required: false, count: 1, allowAuthor: false, eligibleIds: [] };
  const step = (id, action, dependsOn, more = {}) => ({ id, name: id, action, assignee: { kind: 'role', id: 'PG' }, completion: 'manual', dependsOn, skipWhen: 'never', approval, ...more });
  const flow = await call(lead, `/api/projects/${A}/workflow`, 'PUT', { mode: 'configured', baseRevision: 0, repositories: [], flows: [{ id: 'main', name: 'Main', emergency: false, isDefault: true, cardTypes: [],
    steps: [step('dev', 'develop', [], { review: { who: 'human', roles: [], members: [], need: 1, needHuman: false, differ: 'any', skipWhen: 'never' } }), step('ux', 'ux', ['dev'])] }] });
  assert.equal(flow.status, 200, JSON.stringify(flow.body));
  {
    const flowAt = `/api/cards/${await newCard(bot, { ownerId: bot.id })}`;
    await ok(lead, settings);
    await ok(amy, flowAt);
    await fails(400, 'REVIEWER_NOT_ALLOWED', ...ask({ reviewerId: helper.id }, bot, flowAt));
    await ok(...ask({ reviewerId: amy.id }, bot, flowAt));
    await ok(...reply({ result: 'changes', comment: 'No' }, amy, flowAt));
    await ok(amy, flowAt);

    // 可傳內容改看流程裡的程式庫：沒列到的照合併後的結果，不是審查頁的原始設定
    await ok(...set({ diffUpload: true }));
    let baseRevision = flow.body.revision;
    const repos = async (...listed) => { const saved = await ok(lead, `/api/projects/${A}/workflow`, 'PUT', { mode: 'configured', baseRevision, flows: flow.body.flows, repositories: listed.map(([url, allowContent]) => ({ url, canPushBranch: false, diffSource: 'local', visibility: 'lines', allowContent })) }); baseRevision = saved.revision; };
    const contentAt = `/api/cards/${await newCard(bot, { ownerId: bot.id })}`;
    let version = 3;
    for (const listed of [[[`${api}.git`, false]], [[`${api}.git`, true]], [[web, false], [`${api}.git`, true]], [[web, true], [`${api}.git`, false]]]) {
      await repos(...listed);
      await ok(lead, settings);
      const sent = await ok(...ask({ version: sha(String(++version)), local: true, origins: [web], reviewerId: amy.id }, bot, contentAt));
      await call(bot, `${contentAt}/review-changes/${sent.messageId}`, 'POST', snapshot(sha(String(version))));
      await ok(amy, `${contentAt}/review-changes/${sent.messageId}`);
      const taken = await ok(...ask({ version: sha(String(++version)), reviewerId: amy.id }, bot, contentAt));
      await ok(amy, `${contentAt}/review-changes/${taken.messageId}`);
      await call(bot, `${contentAt}/change-upload`, 'POST', { version: sha('c'), origins: [web] });
      await call(bot, `${contentAt}/review-diff?declared=review-diff`, 'POST', bytes('x'));
    }
  }

  for (const [table, columns] of [['card_reviews', 'ev, version, actor_id, reviewer_id, reviewer_kind, tool, model, comment, diff_file, is_code, message_id'], ['card_log', 'card_seq, by_id, via, text'], ['ai_models', 'ai_id, model, via'],
    ['review_change_sets', 'card_seq, round_id, version, length(manifest) AS manifest'], ['review_change_parts', 'card_seq, round_id, file_index, part, length(lines) AS lines'], ['card_msgs', 'card_seq, message_id'], ['messages', 'author_id, text'], ['file_audit', 'action, name, size, detail'], ['card_sizes', 'card_seq, size, touches_db, reason']])
    for (const row of await db.all(`SELECT ${columns} FROM ${table} ORDER BY rowid`)) kit.note(table, row);
  kit.note('github', { fetched });
  console.log('reviews-contract-test：全部通過');
} catch (error) {
  console.error('reviews-contract-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await kit.close();
}
