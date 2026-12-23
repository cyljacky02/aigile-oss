import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { startKit, until, findBrowser } from './browser-kit.js';
import { emptySchema } from './test-db.js';

// In-flight legacy joins retain nesting, skip excluded joins, and cannot create a cycle.
const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-legacy-parents-')), { pool, rows } = await emptySchema(legacyDir);
try {
  await pool.query(`
    CREATE TABLE cards (seq BIGINT PRIMARY KEY, project TEXT, status TEXT, type TEXT, version BIGINT);
    CREATE TABLE card_step_events (seq BIGINT PRIMARY KEY, card_seq BIGINT, step_id TEXT, ev TEXT, value TEXT, round BIGINT);
    INSERT INTO cards VALUES (1,'p','待處理','工作',0),(2,'p','待處理','工作',0),(3,'p','待處理','工作',0),
      (4,'p','待處理','工作',0),(5,'p','待處理','工作',0),(6,'p','待處理','工作',0),(7,'p','待處理','工作',0);
    INSERT INTO card_step_events VALUES
      (1,1,'_stage','stageJoin','{"from":2}',0),(2,2,'_stage','stageJoin','{"from":3}',0),
      (3,4,'_stage','stageJoin','{"from":5}',0),(4,5,'_stage','stageJoin','{"from":4}',0),
      (5,7,'_stage','stageJoin','{"from":6}',0),(6,7,'_stage','collectionUrgentOut','{}',5);
  `);
  await pool.query(fs.readFileSync(new URL('../migrations/030_card_parents.sql', import.meta.url), 'utf8'));
  assert.deepEqual((await rows('SELECT parent_seq FROM cards ORDER BY seq')).map(c => c.parent_seq), [null, 1, 2, null, null, null, null]);
} finally { await pool.end(); fs.rmSync(legacyDir, { recursive: true, force: true }); }
const kit = await startKit('parent-cards');
try {
  const ok = r => { assert.ok(r.status < 300, 'HTTP ' + r.status + ' ' + JSON.stringify(r.body)); return r.body; };
  const person = ok(await kit.call(null, '/api/join', 'POST', { name: 'ParentTester', role: 'PO' }));
  const token = person.token;
  const project = ok(await kit.call(token, '/api/projects')).items[0];
  const make = (title, parent) => kit.call(token, '/api/cards', 'POST', { project: project.id, title, parent, requestId: title });
  const parent = ok(await make('Release parent'));
  const child = ok(await make('First feature', parent.cardId));
  const keep = ok(await make('Feature to keep', parent.cardId));
  const spare = ok(await make('Other parent'));
  const patch = (card, body) => kit.call(token, '/api/cards/' + card.cardId, 'PATCH', body);
  const get = async card => ok(await kit.call(token, '/api/cards/' + card.cardId));
  assert.equal(child.parent.cardId, parent.cardId);
  const nested = ok(await make('Nested feature', child.cardId));
  assert.equal((await patch(parent, { parent: nested.cardId })).status, 409);
  assert.equal((await patch(child, { parent: child.cardId })).status, 409);
  assert.equal(ok(await patch(spare, { parent: child.cardId })).parent.cardId, child.cardId);
  ok(await patch(spare, { parent: null }));
  assert.equal((await get(parent)).children.length, 2);
  assert.equal((await get(child)).parent.cardId, parent.cardId);
  assert.deepEqual((await get(nested)).ancestors.map(c => c.cardId), [parent.cardId, child.cardId]);
  assert.equal((await get(parent)).descendants.find(c => c.cardId === nested.cardId).parentId, child.cardId);
  const first = ok(await make('First concurrent move'));
  const second = ok(await make('Second concurrent move'));
  const circular = await Promise.all([patch(first, { parent: second.cardId }), patch(second, { parent: first.cardId })]);
  assert.deepEqual(circular.map(r => r.status).sort(), [200, 409]);

  const excluded = ok(await make('Move out', parent.cardId));
  const item = await get(excluded);
  assert.equal((await patch(excluded, { parent: spare.cardId, version: item.version - 1 })).status, 409);
  const moved = ok(await patch(excluded, { parent: spare.cardId, version: item.version }));
  assert.equal(moved.previousParent.cardId, parent.cardId);
  assert.equal(moved.parent.cardId, spare.cardId);
  assert.equal((await get(parent)).childCount, 2);
  assert.equal((await get(spare)).childCount, 1);
  ok(await patch(excluded, { parent: null }));
  const hits = ok(await kit.call(token, '/api/cards?parent=' + encodeURIComponent(parent.cardId))).items;
  assert.deepEqual(new Set(hits.map(c => c.cardId)), new Set([child.cardId, keep.cardId]));

  if (process.env.CARD_PARENT_BROWSER === '1') {
    assert.ok(findBrowser(), 'Chrome or Edge is required');
    const width = Number(process.env.CARD_PARENT_WIDTH) || 1280;
    const { js, login, cdp } = await kit.browser(width, 900);
    await login(token, '/p/' + encodeURIComponent(project.slug) + '/work');
    const tile = '[data-card="' + parent.cardId + '"]';
    await until(() => js('!!document.querySelector(' + JSON.stringify(tile) + ')'), 12000, 'parent board card');
    await js('document.querySelector(' + JSON.stringify(tile) + ').click(); true');
    await until(() => js('!!document.querySelector("#card-drawer [data-card-family]")'), 12000, 'parent drawer panel');
    assert.equal(await js('document.querySelectorAll("#card-drawer [data-card-family] > ul > li").length'), 2);
    assert.equal(await js('document.querySelector("#card-drawer .family-subtree").open'), false);
    await js('document.querySelector("#card-drawer .family-subtree summary").click(); true');
    assert.match(await js('document.querySelector("#card-drawer .family-subtree[open]").innerText'), /Nested feature/);
    assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'), true);
    const shots = process.env.CARD_PARENT_SHOTS;
    if (shots) {
      fs.mkdirSync(shots, { recursive: true });
      const result = await cdp('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(shots, 'card-parents-after-' + width + '.png'), Buffer.from(result.data || result.result.data, 'base64'));
    }
    const add = '#card-drawer [data-act="family-add"]';
    await js('document.querySelector(' + JSON.stringify(add) + ').click(); true');
    const option = '#family-pick-form input[value="' + excluded.cardId + '"]';
    await until(() => js('!!document.querySelector(' + JSON.stringify(option) + ')'), 12000, 'eligible child in picker');
    await js('document.querySelector(' + JSON.stringify(option) + ').click(); document.querySelector("#family-pick-form").requestSubmit(); true');
    await until(async () => (await get(excluded)).parent?.cardId === parent.cardId, 12000, 'add child from picker');
    await until(() => js('document.querySelectorAll("#card-drawer [data-card-family] > ul > li").length === 3'), 12000, 'refresh children after picker');
    await js('document.querySelector("#card-drawer [data-act=family-filter]").click(); true');
    await until(() => js('!!document.querySelector("[data-flt-rm=parent]")'), 12000, 'parent board filter');
    ok(await patch(excluded, { parent: null }));
  }

  const explicit = ok(await patch(parent, { status: '已完成', statusReason: 'Ship this batch', closeChildren: [nested.cardId], detachUnchecked: true }));
  assert.deepEqual(explicit.closedChildren, [nested.cardId]);
  assert.equal((await get(keep)).parent, null);
  assert.equal((await get(child)).parent, null);
  assert.equal((await get(nested)).status, '已完成');
  assert.notEqual((await get(keep)).status, '已完成');
  assert.notEqual((await get(excluded)).status, '已完成');
  const refused = await patch(spare, { parent: parent.cardId });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.message, `母卡 ${parent.cardId} 已經結案，請選還沒結案的母卡`);

  // 做完的卡才決定上哪一版：已完成的卡能放進、換到還沒結案的母卡，狀態和完成紀錄不變
  const release = ok(await make('Open release'));
  const nextRelease = ok(await make('Next release'));
  const shipped = ok(await make('Finished feature'));
  ok(await patch(shipped, { status: '已完成', statusReason: 'Done before picking a release' }));
  const doneBefore = await get(shipped);
  assert.equal(ok(await patch(shipped, { parent: release.cardId })).parent.cardId, release.cardId);
  assert.equal(ok(await patch(shipped, { parent: nextRelease.cardId })).previousParent.cardId, release.cardId);
  assert.equal((await get(shipped)).status, '已完成');
  assert.deepEqual((await get(shipped)).done, doneBefore.done);
  assert.equal((await get(nextRelease)).doneChildCount, 1);
  const batched = ok(await kit.call(token, '/api/cards/batch-parent', 'POST', { parent: release.cardId, cards: [{ id: shipped.cardId }] }));
  assert.equal(batched.results[0].ok, true, JSON.stringify(batched));
  // 原母卡已經結案，也能換到還沒結案的
  const oldRelease = ok(await make('Shipped release'));
  const late = ok(await make('Left behind', oldRelease.cardId));
  ok(await patch(oldRelease, { status: '已完成', statusReason: 'Released', closeChildren: [late.cardId], detachUnchecked: false }));
  assert.equal(ok(await patch(late, { parent: nextRelease.cardId })).parent.cardId, nextRelease.cardId);
  // 封存的卡還是不行，訊息要講是哪一張
  ok(await patch(shipped, { parent: null }));
  ok(await patch(shipped, { status: '已封存', statusReason: 'Not needed' }));
  const archived = await patch(shipped, { parent: release.cardId });
  assert.equal(archived.status, 409);
  assert.equal(archived.body.error.message, `${shipped.cardId} 已封存，不能設母卡`);

  const retain = ok(await make('Retain branch parent'));
  const branch = ok(await make('Retain branch', retain.cardId));
  const leaf = ok(await make('Retain leaf', branch.cardId));
  const partial = ok(await patch(retain, { status: '已完成', statusReason: 'Ship branch only', closeChildren: [branch.cardId], detachUnchecked: false }));
  assert.deepEqual(partial.closedChildren, [branch.cardId]);
  assert.equal((await get(leaf)).parent.cardId, branch.cardId);
  assert.notEqual((await get(leaf)).status, '已完成');

  const aiResponse = ok(await kit.call(token, '/api/my-ais', 'POST', {
    projects: [project.id], roleKey: 'PG', role: 'PG', name: 'ParentHelper', duties: 'test', style: 'test',
    autonomy: 'test', mustConfirm: 'test', handoff: 'test',
  }));
  const ai = aiResponse.participant ?? aiResponse.ai ?? aiResponse;
  const aiToken = kit.aiToken(ai.participantId);
  const aiPatch = (card, body) => kit.call(aiToken, '/api/cards/' + card.cardId, 'PATCH', body);
  assert.equal((await aiPatch(excluded, { title: 'Cannot edit another owner' })).status, 403);
  assert.equal(ok(await aiPatch(excluded, { parent: spare.cardId })).parent.cardId, spare.cardId);
  const aiParent = ok(await kit.call(aiToken, '/api/cards', 'POST', { project: project.id, ownerId: ai.participantId, title: 'AI parent', requestId: 'ai-parent' }));
  ok(await aiPatch(excluded, { parent: aiParent.cardId }));
  const aiLeaf = ok(await make('AI parent descendant', excluded.cardId));
  const all = ok(await aiPatch(aiParent, { status: '已完成' }));
  assert.deepEqual(new Set(all.closedChildren), new Set([excluded.cardId, aiLeaf.cardId]));
  assert.equal((await get(excluded)).status, '已完成');

  const projectPath = '/api/projects/' + encodeURIComponent(project.id);
  const workflow = projectPath + '/workflow';
  const custom = { action: 'custom', scope: 'card', version: 2, skipWhen: 'never',
    assignee: { kind: 'person', id: person.participant.participantId },
    approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] } };
  const flow = (id, isDefault, options = {}) => ({ id, name: id, isDefault, emergency: false, cardTypes: [],
    steps: [{ ...custom, id: 'work', name: 'Work', dependsOn: [] }], ...options });
  ok(await kit.call(token, projectPath + '/flow-v2', 'PUT', { on: true }));
  const definition = ok(await kit.call(token, workflow));
  ok(await kit.call(token, workflow, 'PUT', { mode: 'configured', baseRevision: definition.revision,
    repositories: [], flows: [flow('source', true, { next: { flowId: 'target', join: true } }), flow('target', false)] }));
  const finish = async title => {
    const c = ok(await make(title));
    ok(await kit.call(token, '/api/cards/' + c.cardId + '/steps', 'POST', { stepId: 'work', status: 'done' }));
    const got = await get(c);
    assert.equal(got.status, '待處理');
    assert.equal(got.parent, null);
    assert.equal(got.workflow.flowV2.state.pickParent, true);
    assert.equal(got.workflow.flowV2.state.parentOptions.flowId, 'target');
    return c;
  };
  const pending = async c => (ok(await kit.call(token, '/api/notifications?status=pending')).items || [])
    .some(n => n.preview?.includes(c.cardId) && n.preview.includes('選母卡'));
  const finished = await finish('Workflow finished');
  assert.equal(await pending(finished), true);
  ok(await patch(finished, { parent: spare.cardId }));
  assert.equal(await pending(finished), false);
  assert.equal((await get(finished)).workflow.flowV2.state.pickParent, undefined);
  const skipped = await finish('Workflow finished without a parent');
  ok(await kit.call(token, '/api/cards/' + skipped.cardId + '/parent-prompt', 'POST'));
  assert.equal(await pending(skipped), false);
  assert.equal((await get(skipped)).workflow.flowV2.state.pickParent, undefined);
  assert.equal((await kit.call(token, '/api/cards/' + spare.cardId + '/collection/start', 'POST', {})).status, 404);
  assert.equal((await kit.call(token, '/api/cards/' + spare.cardId + '/collection/urgent', 'POST', {})).status, 404);

  // Legacy collection config upgrades cleanly without error and strips collection on workflow save.
  const deployFlow = {
    id: 'target',
    name: 'Deploy Flow',
    isDefault: false,
    emergency: false,
    cardTypes: [],
    steps: [
      { ...custom, id: 'prep', name: 'Prepare', dependsOn: [] },
      { ...custom, id: 'ship', name: 'Ship', dependsOn: ['prep'] },
    ],
    collection: { stepId: 'prep', late: 'keep', verify: 'none', start: { count: 3, schedule: { period: 'daily', time: '14:00' } } },
  };
  const savedDef = ok(await kit.call(token, workflow, 'PUT', {
    mode: 'configured',
    baseRevision: ok(await kit.call(token, workflow)).revision,
    repositories: [],
    flows: [flow('source', true, { next: { flowId: 'target', join: true } }), deployFlow],
  }));
  const savedTarget = savedDef.flows.find(f => f.id === 'target');
  assert.equal(savedTarget.collection, undefined);

  // Legacy card locked with flow.collection keeps its children, runs steps/jump immediately, and shows one-time upgrade ack.
  const legacyParent = ok(await make('Legacy batch card'));
  const legacyChild = ok(await make('Legacy attached child', legacyParent.cardId));
  const legacySeq = kit.get('SELECT seq FROM cards WHERE project = ? AND title = ?', project.id, 'Legacy batch card').seq;
  const legacySnap = JSON.stringify({ ...savedTarget, collection: { stepId: 'prep', late: 'keep', verify: 'none', start: { count: 5 } } });
  kit.sql('UPDATE card_flows SET flow_id = ?, snapshot = ?, state = ? WHERE card_seq = ?',
    'target', legacySnap, JSON.stringify({ column: '待處理', kind: 'collecting' }), legacySeq);
  const upgraded = await get(legacyParent);
  assert.equal(upgraded.children.length, 1);
  assert.equal(upgraded.children[0].cardId, legacyChild.cardId);
  assert.equal(upgraded.workflow.collection, undefined);
  assert.notEqual(upgraded.workflow.flowV2.state.kind, 'collecting');
  assert.equal(upgraded.workflow.flowV2.upgradedFromCollection, true);
  ok(await kit.call(token, '/api/cards/' + legacyParent.cardId + '/steps', 'POST', { stepId: 'prep', status: 'done' }));
  ok(await kit.call(token, '/api/cards/' + legacyParent.cardId + '/flow-jump', 'POST', { stepId: 'prep', reason: 'Re-run after upgrade' }));
  ok(await kit.call(token, '/api/cards/' + legacyParent.cardId + '/collection-upgrade-ack', 'POST', {}));
  assert.equal((await get(legacyParent)).workflow.flowV2.upgradedFromCollection, undefined);
  console.log('card-parents-test passed');
} finally { await kit.stop(); }
