import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startKit, until, findBrowser } from './browser-kit.js';
import { emptySchema } from './test-db.js';

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const repo = 'https://github.com/example/batch-demo';
const migration = readdirSync(new URL('../migrations/', import.meta.url)).find(file => /^\d+_release_batches\.sql$/.test(file));
assert.ok(migration, 'release batches migration is present');
const { pool, rows } = await emptySchema(mkdtempSync(join(tmpdir(), 'aigile-release-batches-')));
try {
  await pool.query("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('keep');");
  await pool.query(readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
  assert.deepEqual((await rows("SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema() AND tablename IN ('batches', 'batch_versions', 'card_exceptions') ORDER BY 1")).map(t => t.name),
    ['batch_versions', 'batches', 'card_exceptions']);
  assert.deepEqual(await rows('SELECT value FROM retained'), [{ value: 'keep' }]);
} finally {
  await pool.end();
}
const kit = await startKit('release-batches');
try {
  const call = async (who, url, method = 'GET', body, status = 200) => {
    const r = await kit.call(who?.token, url, method, body);
    assert.equal(r.status, status, JSON.stringify(r.body));
    return r.body;
  };
  const owner = await call(null, '/api/join', 'POST', { name: 'ReleaseOwner', role: 'PO' }, 201);
  const reviewer = await call(null, '/api/join', 'POST', { name: 'ReleaseReviewer', role: 'UX' }, 201);
  const reviewerId = reviewer.participant.participantId;
  const projectInfo = (await call(owner, '/api/projects')).items[0];
  const pj = projectInfo.id, project = '/api/projects/' + encodeURIComponent(pj);
  await call(owner, '/api/participants/' + reviewerId + '/projects', 'PUT', { projects: [pj] });
  const ai = await call(owner, '/api/my-ais', 'POST', { name: 'ReleaseAI', projects: [pj], roleKey: 'PG', role: 'PG', duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h' }, 201);
  ai.token = await kit.aiToken(ai.participantId);
  await call(owner, project + '/repo', 'PUT', { items: [{ name: 'Demo', url: repo, branch: 'main', primary: true }] });
  await call(owner, project + '/review-settings', 'PUT', { cards: 'all', who: 'any' });
  const card = await call(ai, '/api/cards', 'POST', { project: pj, title: 'Release batch', requestId: 'batch-card', ownerId: ai.participantId, status: '進行中' }, 201);
  const cardPath = '/api/cards/' + card.cardId;
  const ep = project + '/batches';
  const proposal = { cards: [card.cardId], repositories: [{ repo: 'Demo', sha: B }], actions: ['pushMain'] };
  await call(reviewer, ep, 'POST', proposal, 403);
  await call(owner, cardPath + '/emergency', 'POST', { on: true, reason: 'Production incident' }, 409);
  const assignee = { kind: 'role', id: 'PG' };
  const approval = { required: false, count: 1, allowAuthor: false, eligibleIds: [] };
  const step = (id, name, action, completion = 'manual', dependsOn = []) =>
    ({ id, name, action, assignee, completion, dependsOn, skipWhen: 'never', approval });
  const flows = [
    { id: 'release', name: 'Release', emergency: false, isDefault: true, cardTypes: [], steps: [
      step('dev', 'Develop', 'develop'), step('review', 'Review', 'custom', 'reviewPassed', ['dev']), step('ux', 'UX', 'ux', 'acceptancePassed', ['dev']),
    ] },
    { id: 'urgent', name: 'Urgent', emergency: true, isDefault: true, cardTypes: [], steps: [step('triage', 'Triage', 'develop')] },
  ];
  await call(owner, project + '/workflow', 'PUT', { mode: 'configured', baseRevision: 0, flows, repositories: [] });
  await call(reviewer, cardPath + '/emergency', 'POST', { on: true, reason: 'Production incident' }, 403);
  await call(owner, cardPath + '/emergency', 'POST', { on: true, reason: '' }, 400);
  await call(owner, cardPath + '/emergency', 'POST', { on: true, reason: 'Production incident' });
  let flow = (await call(ai, cardPath)).workflow;
  assert.equal(flow.flowId, 'urgent');
  assert.deepEqual(flow.exceptions[0].skipped, ['Review', 'UX']);
  await call(ai, cardPath + '/steps', 'POST', { stepId: 'triage', status: 'done' });
  await call(owner, cardPath + '/emergency', 'POST', { on: false, reason: 'Incident over' });
  assert.equal((await call(ai, cardPath)).workflow.flowId, 'release');

  const request = await call(ai, cardPath + '/review-request', 'POST', { reviewerId, version: A, repo: 'Demo', note: 'Review release' });
  await call(reviewer, cardPath + '/review', 'POST', { version: A, roundId: request.messageId, result: 'pass', comment: 'Reviewed' });
  const batch = await call(owner, ep, 'POST', proposal);
  assert.match(batch.id, /^bat_/);
  assert.equal(batch.version, 1);
  assert.equal(batch.reviewChecks[0].state, 'missing');
  assert.equal((await call(ai, cardPath)).workflow.steps.find(s => s.stepId === 'review').status, 'pending');
  const batchPath = ep + '/' + batch.id;
  const proof = (fromSha, relation = 'ancestor') => ({ cardId: card.cardId, repo, fromSha, toSha: B, relation });
  const patch = (baseVersion, body, status = 200) => call(owner, batchPath, 'PATCH', { baseVersion, ...body }, status);
  const mismatch = await patch(1, { comparisons: [proof(C)] });
  assert.equal(mismatch.reviewChecks[0].state, 'mismatch');
  await patch(1, { comparisons: [] }, 409);
  const approved = await patch(2, { comparisons: [proof(A)] });
  assert.equal(approved.reviewChecks[0].state, 'passed');
  const noRereview = { repo, fromSha: A, toSha: C, reason: 'Same reviewed change after rebase' };
  await call(owner, cardPath + '/review/no-rereview', 'POST', noRereview, 403);
  await call(reviewer, cardPath + '/review/no-rereview', 'POST', { ...noRereview, reason: '' }, 400);
  await call(reviewer, cardPath + '/review/no-rereview', 'POST', noRereview);
  const durable = await patch(3, { comparisons: [proof(C, 'sameTree')] });
  assert.equal(durable.reviewChecks[0].state, 'passed');
  assert.deepEqual((await call(owner, batchPath)).versions.map(v => v.version), [4, 3, 2, 1]);
  assert.equal((await call(owner, ep)).items[0].id, batch.id);

  const post = (who, text, rest, status = 201) => call(who, '/api/messages', 'POST', { project: pj, text, ...rest }, status);
  const ask = await post(ai, '[需確認] 推主分支\n批次：' + batch.id + ' v4\n請同意 push：' + B + '（Demo）', { requestId: 'batch-ask', replyFrom: [owner.participant.participantId] });
  const id = (ask.message || ask).messageId;
  const reply = await post(owner, '[回覆] 同意 push：' + B, { replyToMessageId: id, requestId: 'batch-reply' });
  const approvalView = async () => (await call(ai, '/api/messages/' + id)).approvals[0];
  assert.equal((await approvalView()).done, true);
  assert.equal((await approvalView()).batch.valid, true);
  await patch(4, { comparisons: [] });
  const stale = await approvalView();
  assert.deepEqual([stale.done, stale.have, stale.batch.currentVersion], [false, 0, 5]);
  await post(owner, '[回覆] 同意 push：' + B, { replyToMessageId: id, requestId: 'batch-reply-stale' }, 409);

  if (findBrowser()) {
    const { login, js, cdp } = await kit.browser(1280, 900);
    async function shot(name) {
      const dir = process.env.RELEASE_BATCH_SHOTS;
      if (!dir) return;
      mkdirSync(dir, { recursive: true });
      const capture = await cdp('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(dir, name + '.png'), Buffer.from(capture.result.data, 'base64'));
    }
    // 卡片批次明細另排 React 補做，保留訊息作廢提示驗證。
    await login(owner.token, '/p/' + encodeURIComponent(projectInfo.slug) + '/messages');
    const row = 'document.querySelector(' + JSON.stringify('[data-answer-of="' + reply.messageId + '"]') + ')';
    await until(() => js('!!' + row), 12000, 'answered approval');
    assert.match(await js(row + '.querySelector("b").textContent'), /已回覆（已作廢）|Replied \(voided\)/);
    assert.match(await js(row + '.querySelector("[data-batch-void]").textContent'), /批次改到 v5，要等 REL 重新請示|Batch changed to v5.*Wait for REL/);
    assert.equal(await js(row + '.classList.contains("batch-void")'), true);
    assert.equal(await js(row + '.querySelector(".ans-text")'), null);
    await js(row + '.scrollIntoView({block:"center"});true');
    await shot('ask-1280');
  }

  const work = mkdtempSync(join(tmpdir(), 'aigile-batch-proof-'));
  const git = (...args) => {
    const p = spawnSync('git', args, { cwd: work, encoding: 'utf8', windowsHide: true });
    assert.equal(p.status, 0, p.stderr);
    return p.stdout.trim();
  };
  git('init');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(work, 'test.txt'), 'first');
  git('add', '.');
  git('commit', '-m', 'first');
  const first = git('rev-parse', 'HEAD');
  writeFileSync(join(work, 'test.txt'), 'second');
  git('commit', '-am', 'second');
  const target = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-m', 'same tree');
  const sameTree = git('rev-parse', 'HEAD');
  git('checkout', '--detach', first);
  writeFileSync(join(work, 'test.txt'), 'different');
  git('commit', '-am', 'different branch');
  const different = git('rev-parse', 'HEAD');
  const bf = join(work, 'batch.json'), rf = join(work, 'reviewed.json');
  writeFileSync(bf, JSON.stringify({ cards: ['demo', 'same', 'other'], repositories: [{ repo, sha: target }] }));
  writeFileSync(rf, JSON.stringify([{ cardId: 'demo', repo, fromSha: first }, { cardId: 'same', repo, fromSha: sameTree }, { cardId: 'other', repo, fromSha: different }]));
  const checked = spawnSync(process.execPath, ['scripts/release-batch-proof.mjs', '--batch', bf, '--reviewed', rf, '--repo', repo + '=' + work], { encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout).comparisons, [
    { cardId: 'demo', repo, fromSha: first, toSha: target, relation: 'ancestor' },
    { cardId: 'same', repo, fromSha: sameTree, toSha: target, relation: 'sameTree' },
    { cardId: 'other', repo, fromSha: different, toSha: target, relation: 'different' },
  ]);
  console.log('Release batch approval versions, review proofs, emergency workflow and audit passed');
} finally {
  await kit.stop();
}
