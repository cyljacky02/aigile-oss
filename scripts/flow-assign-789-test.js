// 回歸測試（PLAT-789）：
// 1. 平台預設挑人跳過不在線的 AI（「24 小時內上線過」不算）；全不在線不自動指派並通知負責人。
// 2. 管理員（非專案負責人名單）與專案負責人（非管理員）都能看到 canAssign 並成功改派。
// 3. 權限不足或參數錯誤回清楚的錯誤原因。
import './test-home.mjs';
import assert from 'node:assert/strict';
import { startKit } from './browser-kit.js';

const kit = await startKit('flow-assign-789');
try {
  const { call, get, sql } = kit;
  const ok = r => {
    assert.ok(r.status < 300, `${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };

  const admin = await kit.deviceJoin('管理員', 'admin-789');
  const lead = await kit.deviceJoin('負責人', 'lead-789');
  const member = await kit.deviceJoin('一般成員', 'member-789');
  const adminId = admin.participant.participantId;
  const leadId = lead.participant.participantId;
  const memberId = member.participant.participantId;

  const project = ok(await call(admin.token, '/api/projects')).items[0].id;
  const pjPath = '/api/projects/' + encodeURIComponent(project);
  for (const id of [leadId, memberId]) {
    ok(await call(admin.token, `/api/participants/${id}/projects`, 'PUT', { projects: [project] }));
  }
  // 專案負責人名單只放 lead（刻意不放 admin），測管理員即使不在 leaders 名單也能改派
  ok(await call(admin.token, '/api/members/matrix', 'PUT', { changes: [{ id: leadId, leaderOf: [project] }] }));

  async function addAi(name, roleKey) {
    const { participantId } = ok(await call(admin.token, '/api/my-ais', 'POST', {
      name, projects: [project], roleKey, role: roleKey, duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h',
    }));
    return { id: participantId, token: kit.aiToken(participantId) };
  }
  const pgOff = await addAi('PG離線', 'PG');
  const pgOn = await addAi('PG在線', 'PG');
  const poAi = await addAi('PO助手', 'PO');
  ok(await call(pgOn.token, '/api/me'));
  ok(await call(poAi.token, '/api/me'));

  const stepBase = {
    version: 2, action: 'custom', completion: 'manual', scope: 'card', skipWhen: 'never',
    approval: { required: false, count: 1, allowAuthor: true, eligibleIds: [] },
    conditions: { before: [], pass: [] },
  };
  ok(await call(admin.token, `${pjPath}/flow-v2`, 'PUT', { on: true }));
  ok(await call(admin.token, `${pjPath}/workflow`, 'PUT', {
    mode: 'configured',
    baseRevision: ok(await call(admin.token, `${pjPath}/workflow`)).revision,
    repositories: [],
    flows: [{
      id: 'main', name: '開發流程', cardTypes: [], isDefault: true, emergency: false,
      steps: [
        { ...stepBase, id: 'confirm', name: '設計確認', dependsOn: [], assignee: { kind: 'person', id: adminId } },
        { ...stepBase, id: 'dev', name: '開發', dependsOn: ['confirm'], assignee: { kind: 'role', id: 'PG' } },
      ],
    }],
  }));

  const oneHourAgo = Date.now() - 3600_000;
  const setPresence = async (id, ts) => {
    sql('UPDATE participants SET last_seen_at = ?, standby_at = 0 WHERE id = ?', ts, id);
    // 呼叫會觸發 invalidatePeople 的 API，讓伺服器子程序重讀 participants
    ok(await call(admin.token, `/api/my-ais/${id}`, 'PATCH', { duties: 'd-' + ts }));
  };
  const stepOf = (res, id = 'dev') => (res.workflow?.steps || res.steps).find(s => s.stepId === id);

  // --- 1. 離線 AI 即使 1 小時前上線過、又是卡片負責人，預設挑人也要跳過並選在線 AI ---
  await setPresence(pgOff.id, oneHourAgo);
  ok(await call(pgOn.token, '/api/me')); // 確保 pgOn 在線
  const c1 = ok(await call(admin.token, '/api/cards', 'POST', {
    project, title: '跳過 24 小時內上線過但目前離線的 AI', ownerId: pgOff.id, status: '進行中', requestId: 'c789-1',
  }));
  const done1 = ok(await call(admin.token, `/api/cards/${c1.cardId}/steps`, 'POST', { stepId: 'confirm', status: 'done' }));
  assert.equal(stepOf(done1).doer?.participantId, pgOn.id, '應跳過離線的 pgOff（雖 <24h）而挑在線的 pgOn');

  // --- 1b. 標完成和指定的人一起寫：寫不進去就整個不算，不會先開始下一步、讓平台挑別人 ---
  const c1b = ok(await call(admin.token, '/api/cards', 'POST', {
    project, title: '指定的人和標完成一起成功或一起失敗', ownerId: pgOn.id, status: '進行中', requestId: 'c789-1b',
  }));
  const doneFor = to => call(admin.token, `/api/cards/${c1b.cardId}/steps`, 'POST', { stepId: 'confirm', status: 'done', next: [{ stepId: 'dev', to }] });
  kit.breakInsert('card_step_events', "NEW.ev = 'assign'");
  assert.equal((await doneFor(pgOff.id)).status, 500);
  kit.healInsert('card_step_events');
  const seq1b = get('SELECT seq FROM cards WHERE title = ?', '指定的人和標完成一起成功或一起失敗').seq;
  assert.equal(get("SELECT COUNT(*) AS n FROM card_steps WHERE card_seq = ? AND step_id = 'confirm' AND status = 'done'", seq1b).n, 0, '人選沒寫進去，這一步就不算完成');
  assert.equal(stepOf(ok(await doneFor(pgOff.id))).doer?.participantId, pgOff.id, '再標一次，照指定的人');

  // --- 2. 全部 PG AI 都離線（就算都在 24 小時內上線過）→ 不預設指派、通知負責人 ---
  await setPresence(pgOff.id, oneHourAgo);
  await setPresence(pgOn.id, oneHourAgo);
  const c2 = ok(await call(admin.token, '/api/cards', 'POST', {
    project, title: '全離線時不自動指派', ownerId: pgOff.id, status: '進行中', requestId: 'c789-2',
  }));
  const done2 = ok(await call(admin.token, `/api/cards/${c2.cardId}/steps`, 'POST', { stepId: 'confirm', status: 'done' }));
  assert.equal(stepOf(done2).doer, undefined, '全離線 AI 時不應自動指派');
  assert.equal(stepOf(done2).canAssign, true, '管理員在全離線無人指派時應可開啟改派');
  const nobodyMsg = get('SELECT text FROM messages WHERE text LIKE ?', `[通知] ${c2.cardId}「開發」輪到 PG%`);
  assert.ok(nobodyMsg?.text.includes('沒有人在線可自動指派'), '應通知負責人無人可在線自動指派：' + nobodyMsg?.text);

  // --- 3. 管理員（非 leaders 名單）與專案負責人（非管理員）都能查詢候選並成功改派 ---
  const peopleAdmin = ok(await call(admin.token, `/api/cards/${c2.cardId}/steps/dev/people`));
  assert.equal(peopleAdmin.canAssign, true, '管理員 /people 應回 canAssign=true');
  assert.equal(peopleAdmin.candidates.length, 2);

  const reassignedByAdmin = ok(await call(admin.token, `/api/cards/${c2.cardId}/steps/dev/assign`, 'POST', {
    to: pgOn.id, reason: '管理員指定給在線 PG',
  }));
  assert.equal(stepOf(reassignedByAdmin).doer?.participantId, pgOn.id, '管理員改派應成功');

  const leadView = ok(await call(lead.token, `/api/cards/${c2.cardId}`));
  assert.equal(stepOf(leadView).canAssign, true, '專案負責人應看到 canAssign=true');
  const reassignedByLead = ok(await call(lead.token, `/api/cards/${c2.cardId}/steps/dev/assign`, 'POST', {
    to: pgOff.id, reason: '專案負責人改派',
  }));
  assert.equal(stepOf(reassignedByLead).doer?.participantId, pgOff.id, '專案負責人改派應成功');

  // --- 4. 擋下時回清楚錯誤原因 ---
  const noReason = await call(admin.token, `/api/cards/${c2.cardId}/steps/dev/assign`, 'POST', { to: pgOn.id });
  assert.equal(noReason.status, 400);
  assert.match(noReason.body?.error?.message || '', /改派要寫原因/);

  const sameDoer = await call(admin.token, `/api/cards/${c2.cardId}/steps/dev/assign`, 'POST', { to: pgOff.id, reason: '重複' });
  assert.equal(sameDoer.status, 409);
  assert.equal(sameDoer.body?.error?.code, 'SAME_DOER');
  assert.match(sameDoer.body?.error?.message || '', /現在就是這一位/);

  const badMember = await call(member.token, `/api/cards/${c2.cardId}/steps/dev/assign`, 'POST', { to: pgOn.id, reason: '無權限' });
  assert.equal(badMember.status, 403);
  assert.match(badMember.body?.error?.message || '', /專案負責人或管理員能改派/);

  const badAi = await call(poAi.token, `/api/cards/${c2.cardId}/steps/dev/assign`, 'POST', { to: pgOn.id, reason: 'AI 無權限' });
  assert.equal(badAi.status, 403);
  assert.match(badAi.body?.error?.message || '', /專案負責人或管理員能改派/);

  console.log('flow-assign-789-test passed');
} finally {
  await kit.stop();
}
