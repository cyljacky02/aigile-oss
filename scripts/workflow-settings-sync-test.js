import assert from 'node:assert/strict';
import { startKit } from './browser-kit.js';
import { compatibleFlowSettings } from '../src/flow/flow-select.ts';

const kit = await startKit('workflow-settings-sync');
try {
  const ok = r => { assert.ok(r.status < 300, JSON.stringify(r)); return r.body; };
  const lead = ok(await kit.call(null, '/api/join', 'POST', { name: '負責人', role: 'PO' }));
  const pg = ok(await kit.call(lead.token, '/api/join', 'POST', { name: '程式員', role: 'PG' }));
  const pj = ok(await kit.call(lead.token, '/api/projects')).items[0].id;
  await kit.call(lead.token, `/api/participants/${pg.participant.participantId}/projects`, 'PUT', { projects: [pj] });
  const wf = `/api/projects/${encodeURIComponent(pj)}/workflow`;
  ok(await kit.call(lead.token, `/api/projects/${encodeURIComponent(pj)}/flow-v2`, 'PUT', { on: true }));
  const base = { action: 'custom', scope: 'card', version: 2, skipWhen: 'never', completion: 'manual',
    assignee: { kind: 'person', id: lead.participant.participantId },
    approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] }, conditions: { before: [], pass: [] } };
  const a = { ...base, id: 'a', name: '需求', dependsOn: [] };
  const b = { ...base, id: 'b', name: '開發', dependsOn: ['a'] };
  const flow = steps => ({ id: 'main', name: '主流程', cardTypes: [], isDefault: true, emergency: false, steps });
  const put = async (rev, steps) => ok(await kit.call(lead.token, wf, 'PUT', {
    mode: 'configured', baseRevision: rev, repositories: [], flows: [flow(steps)],
  }));
  let current = await put(ok(await kit.call(lead.token, wf)).revision, [a, b]);
  const id = ok(await kit.call(lead.token, '/api/cards', 'POST', {
    project: pj, title: '設定同步', requestId: 'sync-card', ownerId: lead.participant.participantId, type: '工作',
  })).cardId;
  const read = async () => ok(await kit.call(lead.token, `/api/cards/${id}`));
  await read();
  ok(await kit.call(lead.token, `/api/cards/${id}/steps`, 'POST', { stepId: 'a', status: 'done' }));
  const renamed = { ...b, name: '實作', assignee: { kind: 'person', id: pg.participant.participantId } };
  current = await put(current.revision, [a, renamed]);
  let card = await read();
  assert.equal(card.workflow.flowV2.revision, current.revision, '只改名稱與負責人立即同步');
  assert.equal(card.workflow.steps.find(s => s.stepId === 'a').status, 'done', '已完成紀錄保留');
  assert.equal(card.workflow.steps.find(s => s.stepId === 'b').name, '實作');
  assert.equal(card.workflow.steps.find(s => s.stepId === 'b').doer.participantId, pg.participant.participantId, '未完成步驟套用新的負責人');
  {
    kit.breakInsert('card_log', "NEW.text LIKE '流程套用%'");
    const failed = await kit.call(lead.token, wf, 'PUT', {
      mode: 'configured', baseRevision: current.revision, repositories: [], flows: [flow([a, { ...renamed, name: '中斷測試' }])],
    });
    assert.equal(failed.status, 500, '同步紀錄寫入失敗');
    kit.healInsert('card_log');
    assert.equal(ok(await kit.call(lead.token, wf)).revision, current.revision, '流程設定回滾');
    assert.equal((await read()).workflow.flowV2.revision, current.revision, '卡片快照也回滾');
  }
  const added = { ...base, id: 'c', name: '驗收', dependsOn: ['b'] };
  const oldRevision = current.revision;
  current = await put(current.revision, [a, renamed, added]);
  card = await read();
  assert.equal(card.workflow.flowV2.revision, oldRevision, '新增步驟不自動換版');
  assert.equal(card.workflow.steps.some(s => s.stepId === 'c'), false);
  current = await put(current.revision, [a, { ...renamed, name: '再次改名' }, added]);
  assert.equal((await read()).workflow.flowV2.revision, oldRevision, '後續只改設定不可偷帶先前結構變更');
  const second = ok(await kit.call(lead.token, '/api/cards', 'POST', {
    project: pj, title: '條件重做', requestId: 'condition-card', ownerId: lead.participant.participantId, type: '工作',
  })).cardId;
  ok(await kit.call(lead.token, `/api/cards/${second}`));
  ok(await kit.call(lead.token, `/api/cards/${second}/steps`, 'POST', { stepId: 'a', status: 'done' }));
  const changed = { ...a, conditions: { before: [], pass: [{ id: 'check', type: 'check', items: [{ key: 'tests', label: '新驗收要求' }] }] } };
  const priorRevision = current.revision;
  current = await put(current.revision, [changed, { ...renamed, name: '再次改名' }, added]);
  assert.equal(ok(await kit.call(lead.token, `/api/cards/${second}`)).workflow.flowV2.revision, priorRevision, '變更條件不直接套用');
  const switched = ok(await kit.call(lead.token, `/api/cards/${second}/flow-version`, 'POST', {
    revision: current.revision, fromStepId: 'b',
  }));
  assert.notEqual(switched.steps.find(s => s.stepId === 'a').status, 'done', '換版後變更過的條件要重做');
  assert.equal(switched.steps.find(s => s.stepId === 'a').conditions.find(c => c.id === 'check').state, 'missing');
  const approve = who => ({ ...a, conditions: { before: [], pass: [{ id: 'review', type: 'approve', who: [{ kind: 'person', id: who }] }] } });
  current = await put(current.revision, [approve(lead.participant.participantId), { ...renamed, name: '再次改名' }, added]);
  const third = ok(await kit.call(lead.token, '/api/cards', 'POST', {
    project: pj, title: '舊點頭不可沿用', requestId: 'old-approval', ownerId: lead.participant.participantId, type: '工作',
  })).cardId;
  ok(await kit.call(lead.token, `/api/cards/${third}`));
  ok(await kit.call(lead.token, `/api/cards/${third}/steps/a/decide`, 'POST', { conditionId: 'review', result: 'approve' }));
  assert.equal(ok(await kit.call(lead.token, `/api/cards/${third}`)).workflow.steps.find(s => s.stepId === 'a').status, 'done');
  current = await put(current.revision, [approve(pg.participant.participantId), { ...renamed, name: '再次改名' }, added]);
  const recheck = ok(await kit.call(lead.token, `/api/cards/${third}/flow-version`, 'POST', { revision: current.revision, fromStepId: 'b' }));
  assert.notEqual(recheck.steps.find(s => s.stepId === 'a').status, 'done', '先前的點頭不適用新的確認人');
  assert.equal(compatibleFlowSettings(flow([a]), flow([{ ...a, approval: { ...a.approval, required: true } }])), false, '保護條件變動不自動同步');
  assert.equal(compatibleFlowSettings(flow([a]), flow([{ ...a, conditions: { before: [], pass: [{ id: 'x', type: 'check' }] } }])), false, '驗收條件變動不沿用舊核准');
  console.log('workflow-settings-sync-test：全部通過');
} finally { await kit.stop(); }
