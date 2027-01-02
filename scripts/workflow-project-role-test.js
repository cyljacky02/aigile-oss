// 流程判斷角色時，人類看「專案角色」、不看全域角色；唯讀的人不列、不能標
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { startKit, until } from './browser-kit.js';
import { listeningAt } from './test-process.js';

const kit = await startKit('workflow-project-role');
try {
  const call = async (who, url, method = 'GET', body, status = 200) => {
    const r = await kit.call(who?.token, url, method, body);
    assert.equal(r.status, status, url + ' ' + JSON.stringify(r.body));
    return r.body;
  };
  const owner = await call(null, '/api/join', 'POST', { name: 'RoleOwner', role: 'PO' }, 201);
  const pj = (await call(owner, '/api/projects')).items[0].id, project = '/api/projects/' + encodeURIComponent(pj);
  // 全域角色 PO、專案角色 Sponsor；全域 Coach、專案 PO；全域 PO、專案 PO 但唯讀
  const sponsor = await call(null, '/api/join', 'POST', { name: 'GlobalPoSponsor', role: 'PO' }, 201);
  const lead = await call(null, '/api/join', 'POST', { name: 'ProjectPo', role: 'Coach' }, 201);
  const viewer = await call(null, '/api/join', 'POST', { name: 'ReadOnlyPo', role: 'PO' }, 201);
  const id = x => x.participant.participantId;
  for (const p of [sponsor, lead, viewer]) await call(owner, '/api/participants/' + id(p) + '/projects', 'PUT', { projects: [pj] });
  await call(owner, '/api/members/matrix', 'PUT', { changes: [
    { id: id(sponsor), projectRoles: { [pj]: 'Sponsor' } },
    { id: id(lead), projectRoles: { [pj]: 'PO' } },
    { id: id(viewer), projectRoles: { [pj]: 'PO' }, readOnlyIn: [pj] },
  ] });
  const ai = await call(owner, '/api/my-ais', 'POST', { name: 'RoleAI', projects: [pj], roleKey: 'PG', role: 'PG', duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h' }, 201);
  ai.token = await kit.aiToken(ai.participantId);
  const approval = { required: false, count: 1, allowAuthor: false, eligibleIds: [] };
  const step = (sid, name, action, role, dependsOn = []) => ({ id: sid, name, action, assignee: { kind: 'role', id: role }, completion: 'manual', dependsOn, skipWhen: 'never', approval });
  await call(owner, project + '/workflow', 'PUT', { mode: 'configured', baseRevision: 0, repositories: [], flows: [
    { id: 'f', name: 'Flow', emergency: false, isDefault: true, cardTypes: [], steps: [step('dev', 'Develop', 'develop', 'PG'), step('integrate', 'Integrate', 'integrate', 'PO', ['dev']), step('close', 'Close', 'close', 'PO', ['dev'])] },
  ] });
  // 只有全域角色是 Coach、專案裡沒人擔任：不能當流程負責角色
  const bad = await call(owner, project + '/workflow', 'PUT', { mode: 'configured', baseRevision: 1, repositories: [], flows: [
    { id: 'f', name: 'Flow', emergency: false, isDefault: true, cardTypes: [], steps: [step('dev', 'Develop', 'develop', 'Coach')] },
  ] }, 400);
  assert.match(JSON.stringify(bad), /Unknown project assignee/);

  const card = await call(ai, '/api/cards', 'POST', { project: pj, title: 'Role card', requestId: 'role-card', ownerId: ai.participantId, status: '進行中' }, 201);
  const path = '/api/cards/' + card.cardId;
  const closeNames = async () => (await call(ai, path)).workflow.steps.find(s => s.stepId === 'close').assignee.names;
  const names = await closeNames();
  assert.ok(names.includes('ProjectPo'), '專案角色 PO 的人要列：' + names);
  assert.ok(!names.includes('GlobalPoSponsor'), '全域 PO、專案 Sponsor 不列：' + names);
  assert.ok(!names.includes('ReadOnlyPo'), '唯讀的人不列：' + names);
  // 正式站有好幾份程式各有快取：另開一份只讀卡（沒有任何寫入），唯讀名單與專案角色也要先載入，結果要一樣
  const other = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: join(kit.dir, 'data'), RATE_LIMIT_PER_MIN: '10000' }, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    let out = '';
    other.stdout.setEncoding('utf8').on('data', c => { out += c; });
    const base = await until(() => listeningAt(out), 15000, '第二份伺服器開始監聽');
    const r = await fetch(base + path, { headers: { Authorization: 'Bearer ' + ai.token } });
    const fresh = (await r.json()).workflow.steps.find(s => s.stepId === 'close').assignee.names;
    assert.deepEqual(fresh, names, '剛開的那份程式讀卡，名單要一樣：' + fresh);
  } finally { other.kill(); }
  // 改批次：整合步驟負責角色 PO；全域 PO、專案 Sponsor 不能，專案 PO 可以
  await call(owner, project + '/repo', 'PUT', { items: [{ name: 'Demo', url: 'https://github.com/example/role-demo', branch: 'main', primary: true }] });
  const proposal = { cards: [card.cardId], repositories: [{ repo: 'Demo', sha: 'b'.repeat(40) }], actions: ['pushMain'] };
  await call(sponsor, project + '/batches', 'POST', proposal, 403);
  await call(lead, project + '/batches', 'POST', proposal);
  await call(ai, path + '/steps', 'POST', { stepId: 'dev', status: 'done' });
  const denied = await call(sponsor, path + '/steps', 'POST', { stepId: 'close', status: 'done' }, 403);
  assert.equal(denied.error?.code, 'FORBIDDEN');
  await call(viewer, path + '/steps', 'POST', { stepId: 'close', status: 'done' }, 403);
  await call(lead, path + '/steps', 'POST', { stepId: 'close', status: 'done' });
  assert.equal((await call(ai, path)).workflow.steps.find(s => s.stepId === 'close').status, 'done');
  console.log('workflow-project-role ok');
} finally {
  await kit.stop?.();
}
