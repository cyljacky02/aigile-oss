// 上線批次、緊急流程、不用重審的 6 支 API：回應內容、錯誤代碼和檢查順序。同意訊息跟著批次作廢的情境在 release-batches-test。
// 用法：node scripts/release-batches-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('release-batches-contract');
const { db, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案';
const sha = letter => letter.repeat(40);
const web = 'https://github.com/example/web', api = 'https://github.com/example/api';
const batches = `/api/projects/${A}/batches`;
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A]), amy = await person('Amy', [A]), out = await person('Out', []);
  await db.run("INSERT INTO app_settings (key, value) VALUES ('project_leaders', ?)", JSON.stringify({ [A]: [lead.id] }));
  const bot = await ai(lead, 'Bot', [A]);
  await ok(lead, `/api/projects/${A}/repo`, 'PUT', { items: [{ name: 'Web', url: web, branch: 'main', primary: true }, { name: 'Api', url: `${api}/`, branch: 'main', primary: false }] });
  await ok(lead, `/api/projects/${A}/review-settings`, 'PUT', { cards: 'all', who: 'any' });
  let made = 0;
  const newCard = async (project = A, who = lead, more = {}) => (await ok(who, '/api/cards', 'POST', { project, type: '工作', title: 'Card', requestId: `card-${++made}`, ...more })).cardId;
  const one = await newCard(A, bot, { ownerId: bot.id, status: '進行中' }), two = await newCard(), far = await newCard(B, admin);

  // 不是成員、沒有這個專案或這張卡：404，先於其他檢查
  for (const [url, method, body] of [[batches, 'POST', {}], [batches, 'GET'], [`${batches}/x`, 'GET'], [`${batches}/x`, 'PATCH', {}], [`/api/cards/${one}/emergency`, 'POST', {}], [`/api/cards/${one}/review/no-rereview`, 'POST', {}]]) {
    await fails(404, 'NOT_FOUND', out, url, method, body);
    await fails(401, 'INVALID_TOKEN', null, url, method, body);
  }
  await fails(404, 'NOT_FOUND', lead, `${batches}/x`);
  await fails(404, 'NOT_FOUND', lead, `${batches}/x`, 'PATCH', {});
  await fails(404, 'NOT_FOUND', lead, '/api/cards/nope/emergency', 'POST', {});
  assert.deepEqual((await ok(amy, batches)).items, []);

  // 內容格式：先看內容，再看有沒有權限
  const good = { cards: [one], repositories: [{ repo: 'Web', sha: sha('b') }], actions: ['pushMain'] };
  const file = (name, repo = 'Web') => ({ repo, file: name });
  const proof = more => ({ cardId: one, repo: web, fromSha: sha('a'), toSha: sha('b'), relation: 'ancestor', ...more });
  const wrong = [
    { cards: undefined }, { cards: 'x' }, { cards: [] }, { cards: Array(51).fill(one) }, { cards: [1] }, { cards: [null] }, { cards: ['x'.repeat(81)] }, { cards: [far] }, { cards: ['nope'] }, { cards: [one, one] },
    { repositories: undefined }, { repositories: [] }, { repositories: Array(6).fill(good.repositories[0]) }, { repositories: [null] }, { repositories: ['Web'] }, { repositories: [{ repo: 'Nope', sha: sha('b') }] },
    { repositories: [{ repo: 1, sha: sha('b') }] }, { repositories: [{ repo: 'Web' }] }, { repositories: [{ repo: 'Web', sha: 5 }] }, { repositories: [{ repo: 'Web', sha: sha('B') }] }, { repositories: [{ repo: 'Web', sha: sha('b') }, { repo: web, sha: sha('b') }] },
    { actions: undefined }, { actions: [] }, { actions: ['pushMain', 'pushMain'] }, { actions: ['commit'] }, { actions: [{}] }, { actions: ['migrate'] },
    { migrations: 'x' }, { migrations: [file('a.sql')] }, { actions: ['migrate'], migrations: [null] }, { actions: ['migrate'], migrations: [file('a.sql', 'Api')] }, { actions: ['migrate'], migrations: [file('../a.sql')] },
    { actions: ['migrate'], migrations: [file('a.txt')] }, { actions: ['migrate'], migrations: [file(1)] }, { actions: ['migrate'], migrations: [file(`${'x'.repeat(200)}.sql`)] }, { actions: ['migrate'], migrations: [file('a.sql'), file('a.sql')] },
    { comparisons: {} }, { comparisons: [null] }, ...[{ cardId: two }, { repo: 'Api' }, { fromSha: 'a' }, { toSha: sha('c') }, { relation: 'same' }].map(more => ({ comparisons: [proof(more)] })), { comparisons: [proof(), proof({ repo: 'Web' })] },
  ];
  for (const change of wrong) await fails(400, 'INVALID_REQUEST', amy, batches, 'POST', { ...good, ...change });
  await fails(403, 'FORBIDDEN', amy, batches, 'POST', good);

  // 建立：排序、別名換成網址
  const full = { cards: [two, one], repositories: [{ repo: 'Web', sha: sha('b') }, { repo: api, sha: sha('c') }], actions: ['pushMain', 'migrate', 'deploy'], migrations: [file('db/2.sql'), file('db/1.sql'), file('x.sql', 'Api')], comparisons: [proof()] };
  const batch = await ok(lead, batches, 'POST', full);
  assert.deepEqual([batch.version, batch.status, batch.cards, batch.actions, batch.migrations.map(m => m.file)], [1, 'open', [one, two].sort(), ['deploy', 'migrate', 'pushMain'], ['x.sql', 'db/1.sql', 'db/2.sql']]);
  assert.equal(batch.reviewChecks.length, 4);
  const at = `${batches}/${batch.id}`;
  await fails(404, 'NOT_FOUND', admin, `/api/projects/${B}/batches/${batch.id}`);

  // 修改：版本 → 結束了沒 → 內容 → 權限 → 狀態
  const patch = (body, who = lead) => [who, at, 'PATCH', body];
  for (const baseVersion of [undefined, '1', 2]) await fails(409, 'BATCH_VERSION_CHANGED', ...patch({ baseVersion, cards: [] }));
  await fails(400, 'INVALID_REQUEST', ...patch({ baseVersion: 1, cards: [] }, amy));
  await fails(403, 'FORBIDDEN', ...patch({ baseVersion: 1, status: 'x' }, amy));
  await fails(400, 'INVALID_REQUEST', ...patch({ baseVersion: 1, status: 'x' }));
  assert.equal((await ok(...patch({ baseVersion: 1 }))).version, 1, '沒有改變就不加版本');
  assert.equal((await ok(...patch({ baseVersion: 1, cards: [one] }))).version, 2);

  // 流程指定的負責人也能改；只有整合、推主分支的步驟算
  const approvalFor = action => ({ required: action === 'pushMain', count: 1, allowAuthor: true, eligibleIds: action === 'pushMain' ? [lead.id] : [] });
  const step = (id, action, assignee, dependsOn = [], completion = 'manual') => ({ id, name: id, action, assignee, completion, dependsOn, skipWhen: 'never', approval: approvalFor(action) });
  const PG = { kind: 'role', id: 'PG' };
  const flow = (id, emergency, steps) => ({ id, name: id, emergency, isDefault: true, cardTypes: [], steps });
  const normal = flow('normal', false, [step('dev', 'develop', PG), step('review', 'custom', PG, ['dev'], 'reviewPassed'), step('push', 'pushMain', { kind: 'person', id: amy.id }, ['review'])]);
  const emergency = (someone, body, card = one) => [someone, `/api/cards/${card}/emergency`, 'POST', body];
  await fails(403, 'FORBIDDEN', ...emergency(amy, {}));
  for (const body of [{}, { on: true }, { on: true, reason: ' ' }, { on: true, reason: 1 }, { on: true, reason: 'x'.repeat(501) }, { reason: 'x' }, { on: 'yes', reason: 'x' }]) await fails(400, 'INVALID_REQUEST', ...emergency(lead, body));
  await fails(409, 'NO_EMERGENCY_FLOW', ...emergency(lead, { on: true, reason: 'Down' }));
  assert.deepEqual(await ok(...emergency(lead, { on: false, reason: ' Fine ' })), { on: false, skipped: [] });
  await ok(lead, `/api/projects/${A}/workflow`, 'PUT', { mode: 'configured', baseRevision: 0, flows: [normal, flow('urgent', true, [step('fix', 'develop', PG)])], repositories: [] });
  assert.equal((await ok(...patch({ baseVersion: 2, cards: [one, two] }, amy))).version, 3, '推主分支的負責人');
  await fails(403, 'FORBIDDEN', ...patch({ baseVersion: 3, cards: [one] }, bot));
  assert.deepEqual(await ok(...emergency(lead, { on: true, reason: 'Down' })), { on: true, skipped: ['review', 'push'] });
  await fails(403, 'FORBIDDEN', ...patch({ baseVersion: 3, cards: [two], comparisons: [] }, amy)); // 拿掉的那張走緊急流程，不歸 Amy 管
  await ok(amy, `/api/cards/${one}`);
  await ok(...emergency(lead, { on: false, reason: 'Over' }));

  // 不用重審
  const skip = (someone, body) => [someone, `/api/cards/${one}/review/no-rereview`, 'POST', { reason: 'Rebased', repo: 'Web', fromSha: sha('a'), toSha: sha('d'), ...body }];
  for (const body of [{ reason: '' }, { fromSha: undefined }, { fromSha: 1 }, { toSha: 'd' }, { toSha: sha('a') }, { repo: undefined }, { repo: 'Nope' }]) await fails(400, 'INVALID_REQUEST', ...skip(amy, body));
  await fails(403, 'FORBIDDEN', ...skip(amy));
  const request = await ok(bot, `/api/cards/${one}/review-request`, 'POST', { reviewerId: amy.id, version: sha('a'), repo: 'Web', note: 'Please' });
  await fails(403, 'FORBIDDEN', ...skip(amy));
  await ok(amy, `/api/cards/${one}/review`, 'POST', { version: sha('a'), roundId: request.messageId, result: 'pass', comment: 'Good' });
  await fails(403, 'FORBIDDEN', ...skip(lead));
  await fails(409, 'REVIEW_SHA_MISMATCH', ...skip(amy, { fromSha: sha('e') }));
  await fails(409, 'REVIEW_SHA_MISMATCH', ...skip(amy, { repo: 'Api' }));
  const stateOf = async () => (await ok(amy, at)).reviewChecks.find(check => check.cardId === one && check.repo === web).state;
  assert.equal(await stateOf(), 'passed');
  await ok(...patch({ baseVersion: 3, comparisons: [proof({ fromSha: sha('d'), relation: 'sameTree' })] }));
  assert.equal(await stateOf(), 'mismatch');
  assert.deepEqual(await ok(...skip(amy)), { repo: web, fromSha: sha('a'), toSha: sha('d'), reason: 'Rebased' });
  assert.equal(await stateOf(), 'passed');
  await ok(...skip(amy, { fromSha: sha('d'), toSha: sha('e') })); // 接著上一次的結果
  await ok(...patch({ baseVersion: 4, comparisons: [proof({ fromSha: sha('d'), relation: 'different' })] }));
  assert.equal(await stateOf(), 'mismatch');
  const card = await ok(amy, `/api/cards/${one}`);
  assert.deepEqual([card.workflow.batch.version, card.workflow.exceptions.length], [5, 5]);

  // 同意訊息引用批次
  const ask = async (text, n) => { const sent = await ok(bot, '/api/messages', 'POST', { project: A, text: `[需確認] 推主分支\n${text}\n請同意 push：${sha('b')}（Web）\n請同意 push：${sha('c')}（Api）`, replyFrom: [lead.id], requestId: `ask-${n}` }); return (await ok(lead, `/api/messages/${sent.messageId}`)).approvals; };
  for (const [n, text] of [`批次：${batch.id} v5`, `批次：${batch.id} v4`, `批次：${batch.id}`, '批次：bat_nope v1', `批次：${batch.id} v5\n批次：${batch.id} v5`].entries()) await ask(text, n);

  // 現況：SHA 放在只有一項的陣列裡也收
  const listed = await ok(lead, batches, 'POST', { ...good, repositories: [{ repo: 'Web', sha: [sha('b')] }] });
  assert.deepEqual(listed.repositories, [{ repo: web, sha: [sha('b')] }]);
  await ok(lead, `${batches}/${listed.id}`, 'PATCH', { baseVersion: 1, status: 'cancelled' });
  await fails(409, 'REVIEW_SHA_MISMATCH', ...skip(amy, { fromSha: [sha('a')] }));
  await ok(...skip(amy, { toSha: [sha('f')] }));
  await ok(amy, `/api/cards/${one}`);

  // 結束
  assert.equal((await ok(...patch({ baseVersion: 5, status: 'released' }))).version, 6);
  await fails(409, 'BATCH_CLOSED', ...patch({ baseVersion: 6, status: 'open' }));
  const second = await ok(lead, batches, 'POST', good);
  await ok(lead, `${batches}/${second.id}`, 'PATCH', { baseVersion: 1, status: 'cancelled' });
  await ok(amy, batches);
  await ok(amy, `/api/cards/${one}`);
  assert.deepEqual((await ok(amy, at)).versions.map(v => v.version), [6, 5, 4, 3, 2, 1]);
  assert.deepEqual((await db.all('SELECT kind, text FROM card_exceptions e JOIN card_log l ON l.card_seq = e.card_seq AND l.at = e.at AND l.by_id = e.by_id ORDER BY e.seq')).map(row => row.text),
    ['解除緊急切換：Fine', '緊急切換：Down', '解除緊急切換：Over', '不用重審：Rebased', '不用重審：Rebased', '不用重審：Rebased']);
  console.log('release-batches-contract-test：全部通過');
} catch (error) {
  console.error('release-batches-contract-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await kit.close();
}
