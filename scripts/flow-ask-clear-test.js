// PLAT-757：流程「輪到你做」通知，步驟做完、別人代做完、卡片結案後，不再留在被問的人的「要你回覆」
import assert from 'node:assert/strict';
import { startKit } from './browser-kit.js';

const kit = await startKit('flow-ask-clear');
try {
  const po = await kit.deviceJoin('Owner', 'owner-po');
  const ux = await kit.deviceJoin('Designer', 'designer-ux');
  const qa = await kit.deviceJoin('Reviewer', 'reviewer-qa');
  const { call } = kit;
  const addDev = async name => {
    const { participantId } = await api(po, '/api/my-ais', 'POST', { name, projects: [project], roleKey: 'PG', role: 'PG', duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h' });
    return { id: participantId, token: kit.aiToken(participantId) };
  };
  async function api(person, path, method, body) {
    const res = await call(person.token, path, method, body);
    assert.ok(res.status < 300, path + ' ' + JSON.stringify(res.body));
    return res.body;
  }
  const { id: project } = (await api(po, '/api/projects')).items[0];
  const id = person => person.participant.participantId;
  for (const person of [ux, qa]) await api(po, '/api/participants/' + id(person) + '/projects', 'PUT', { projects: [project] });
  const path = '/api/projects/' + encodeURIComponent(project);
  const step = (stepId, name, person, dependsOn = []) => ({
    id: stepId, name, dependsOn, action: 'custom', scope: 'card', version: 2,
    skipWhen: 'never', assignee: { kind: 'person', id: id(person) },
    approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] },
  });
  const dev1 = await addDev('dev-one'), dev2 = await addDev('dev-two');
  await api(po, path + '/flow-v2', 'PUT', { on: true });
  await api(po, path + '/workflow', 'PUT', {
    mode: 'configured', baseRevision: (await api(po, path + '/workflow')).revision, repositories: [],
    flows: [{ id: 'flow', name: 'Delivery', cardTypes: [], isDefault: true, emergency: false,
      steps: [step('design', 'Design', ux), step('review', 'Review', qa, ['design']),
        { ...step('build', 'Build', ux), assignee: { kind: 'role', id: 'PG' } }] }],
  });
  const pending = async (person, card) => (await api(person, '/api/notifications?status=pending&limit=50')).items
    .filter(n => String(n.text || n.message?.text || JSON.stringify(n)).includes(card));
  const mk = async name => (await api(po, '/api/cards', 'POST', { project, title: name, ownerId: id(po), status: '進行中', requestId: name })).cardId;

  // 1) 自己做完：自己那則收掉，下一個人那則還在
  const a = await mk('ask-self');
  assert.equal((await pending(ux, a)).length, 1, 'ux 被叫了一次');
  await api(ux, '/api/cards/' + a + '/steps', 'POST', { stepId: 'design', status: 'done' });
  assert.equal((await pending(ux, a)).length, 0, '自己做完，自己的通知收掉');
  assert.equal((await pending(qa, a)).length, 1, '下一個人的通知還在');

  // 2) 別人代做完（專案負責人標完成）：被問的人那則也要收掉
  const b = await mk('ask-by-lead');
  assert.equal((await pending(ux, b)).length, 1);
  await api(po, '/api/cards/' + b + '/steps', 'POST', { stepId: 'design', status: 'done' });
  assert.equal((await pending(ux, b)).length, 0, '別人代做完，原本被問的人通知收掉');

  // 3) 卡片直接結案：兩邊都收掉
  const c = await mk('ask-card-closed');
  await api(ux, '/api/cards/' + c + '/steps', 'POST', { stepId: 'design', status: 'done' });
  assert.equal((await pending(qa, c)).length, 1);
  await api(po, '/api/cards/' + c + '/flow-jump', 'POST', { stepId: '__close__', reason: '測試結案' });
  assert.equal((await pending(qa, c)).length, 0, '卡片結案，輪到你做的通知收掉');

  // 4) 改派：原本做的人那則收掉，新接手的人那則在
  const d = await mk('ask-reassign');
  const from = dev1, to = dev2;
  await api(po, '/api/cards/' + d + '/steps/build/assign', 'POST', { to: from.id, reason: '先給一號' });
  assert.equal((await pending(from, d)).length, 1, '原本做的人被叫了');
  await api(po, '/api/cards/' + d + '/steps/build/assign', 'POST', { to: to.id, reason: '換人' });
  assert.equal((await pending(from, d)).length, 0, '改派後，原本那位的通知收掉');
  assert.equal((await pending(to, d)).length, 1, '接手的人有通知');
  console.log('flow-ask-clear: passed');
} finally {
  await kit.stop();
}
