// 確認／回答／放行是一次寫完：寫到一半中斷要全部沒寫；確認人數夠了卻沒鎖版的舊狀態，打開卡片就補鎖
// 用法：node scripts/flow-qa-atomic-test.js（用資料庫觸發器模擬中斷）
import assert from 'node:assert/strict';
import { startKit } from './browser-kit.js';

const kit = await startKit('qa-atomic');
try {
  const ok = (r, msg = '') => { assert.ok(r.status < 300, `${msg} ${JSON.stringify(r.body)}`); return r.body; };
  const lead = ok(await kit.call(null, '/api/join', 'POST', { name: '管理員', role: 'PO' }));
  const leadId = lead.participant.participantId;
  const two = ok(await kit.call(null, '/api/join', 'POST', { name: '第二位', role: 'QA' }));
  const twoId = two.participant.participantId;
  const pj = ok(await kit.call(lead.token, '/api/projects')).items[0].id;
  const P = encodeURIComponent(pj);
  ok(await kit.call(lead.token, `/api/participants/${twoId}/projects`, 'PUT', { projects: [pj] }));
  const made = ok(await kit.call(lead.token, '/api/my-ais', 'POST', { name: '助手', projects: [pj], roleKey: 'PO', role: 'PO', duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h' }));
  const ai = await kit.aiToken(made.participantId);
  ok(await kit.call(lead.token, `/api/projects/${P}/flow-v2`, 'PUT', { on: true }));

  const people = ids => ids.map(id => ({ kind: 'person', id }));
  const base = { scope: 'card', completion: 'manual', dependsOn: [], skipWhen: 'never', when: 'always', conditions: { before: [], pass: [] }, approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] }, version: 2, action: 'custom' };
  let flows = 0, cards = 0;
  const card = async action => {
    const wf = ok(await kit.call(lead.token, `/api/projects/${P}/workflow`));
    const id = 'f' + ++flows;
    ok(await kit.call(lead.token, `/api/projects/${P}/workflow`, 'PUT', { mode: 'configured', baseRevision: wf.revision, repositories: [],
      flows: [{ id, name: id, cardTypes: [], isDefault: true, emergency: false, steps: [{ ...base, id: 's0', name: '收件', assignee: { kind: 'person', id: made.participantId }, actions: [action] }] }] }), '存流程');
    return ok(await kit.call(ai, '/api/cards', 'POST', { requestId: 'qa-atomic-' + ++cards, project: pj, title: '卡' + cards, ownerId: made.participantId, status: '待處理' })).cardId;
  };
  const qa = async (cardId, body) => ok(await kit.call(ai, `/api/cards/${cardId}/steps/s0/qa`, 'POST', { actionId: 'a1', ...body }), '送出');
  // 每題都選第一個
  const reply = action => ({ answers: action.rounds.at(-1).questions.map(q => ({ id: q.id, choice: 0 })) });
  const actionOf = async cardId => ok(await kit.call(lead.token, `/api/cards/${cardId}`)).workflow.steps[0].actions[0];

  const count = ev => kit.get('SELECT COUNT(*) AS n FROM card_step_events WHERE ev = ?', ev).n;
  const last = ev => kit.get('SELECT * FROM card_step_events WHERE ev = ? ORDER BY seq DESC LIMIT 1', ev);
  // 模擬寫到一半斷掉：指定那筆寫入時直接失敗
  let broken = '';
  const breakAt = (table, when) => { broken = table; kit.breakInsert(table, when); };
  const heal = () => kit.healInsert(broken);

  // 1. 確認：鎖版那筆寫失敗 → 確認也沒寫進去，可以再按一次
  const intake = { id: 'a1', type: 'intake', who: people([leadId]), confirm: people([leadId]), mode: 'any' };
  const c1 = await card(intake);
  await qa(c1, { op: 'draft', text: '草稿' });
  let open = (await actionOf(c1)).openId;
  breakAt('card_step_events', "NEW.ev = 'lock'");
  assert.equal((await kit.call(lead.token, `/api/flow-qa/${open}/confirm`, 'POST', {})).status, 500);
  heal();
  assert.equal(count('confirm'), 0, '確認不能只寫一半');
  ok(await kit.call(lead.token, `/api/flow-qa/${open}/confirm`, 'POST', {}), '再按一次');
  assert.equal((await actionOf(c1)).state, 'done');

  // 2. 已經卡一半的舊資料（有確認、沒鎖版）：打開卡片自動補鎖
  kit.sql('DELETE FROM card_step_events WHERE seq = ?', last('lock').seq);
  const repaired = await actionOf(c1);
  assert.equal(repaired.state, 'done', '打開卡片要補鎖版');
  assert.ok(repaired.locked);

  const versionCard = await card(intake);
  await qa(versionCard, { op: 'draft', text: 'Confirmed deployment requirements' });
  ok(await kit.call(lead.token, `/api/flow-qa/${(await actionOf(versionCard)).openId}/confirm`, 'POST', {}));
  const versionPath = `/api/cards/${versionCard}`;
  const wfPath = `/api/projects/${P}/workflow`;
  const before = ok(await kit.call(lead.token, wfPath));
  const current = before.flows.find(f => f.isDefault);
  const [intakeStep] = current.steps;
  const updated = ok(await kit.call(lead.token, wfPath, 'PUT', {
    mode: 'configured', baseRevision: before.revision, repositories: [],
    flows: [{ ...current, steps: [
      { ...intakeStep, id: 'intake-next' },
      { ...base, id: 'review-next', name: 'New review', dependsOn: ['intake-next'], assignee: intakeStep.assignee },
    ] }],
  }));
  const upgraded = ok(await kit.call(lead.token, versionPath + '/flow-version', 'POST', {
    revision: updated.revision, fromStepId: 'intake-next',
  }));
  assert.equal(upgraded.steps.find(step => step.stepId === 'intake-next').actions[0].state, 'done');
  assert.equal(upgraded.steps.find(step => step.stepId === 'review-next').status, 'ready');
  assert.equal(upgraded.steps.find(step => step.stepId === 'intake-next').actions[0].locked.text,
    'Confirmed deployment requirements');
  const versionLog = ok(await kit.call(lead.token, versionPath)).log;
  assert.ok(versionLog.some(entry => entry.text.includes('保留') && entry.text.includes(intakeStep.name)));

  // 3. 要兩位都確認，其中一位是代理人代簽時卡一半，也要補得起來
  const c2 = await card({ id: 'a1', type: 'ask', who: people([leadId, twoId]), confirm: people([leadId, twoId]), mode: 'all', restate: true });
  await qa(c2, { op: 'ask', questions: [{ text: '哪一個？', options: ['甲', '乙'] }] });
  const asked2 = await actionOf(c2);
  for (const token of [lead.token, two.token]) ok(await kit.call(token, `/api/flow-qa/${asked2.openId}/answer`, 'POST', reply(asked2)), '回答');
  await qa(c2, { op: 'restate', points: [{ text: '做甲' }] });
  open = (await actionOf(c2)).openId;
  ok(await kit.call(lead.token, `/api/flow-qa/${open}/confirm`, 'POST', {}));
  assert.equal((await actionOf(c2)).state, 'confirming', '只有一位時不能補鎖');
  const row = last('confirm');
  const proxy = made.participantId;
  kit.sql('INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)',
    row.card_seq, row.step_id, row.condition_id, 'confirm', row.round, JSON.stringify({ to: row.round, onBehalf: twoId }), null, proxy, row.at);
  const both = await actionOf(c2);
  assert.equal(both.state, 'done', '代簽那一位要算數');
  assert.deepEqual([...JSON.parse(last('lock').value).by].sort(), [leadId, twoId].sort());

  // 3b. 卡一半的卡沒有人打開：列清單（「要你處理」讀的就是它）時就要補鎖，不能還列著等確認
  const c2b = await card({ id: 'a1', type: 'ask', who: people([leadId, twoId]), confirm: people([leadId, twoId]), mode: 'all', restate: true });
  await qa(c2b, { op: 'ask', questions: [{ text: '哪一個？', options: ['甲', '乙'] }] });
  const askedB = await actionOf(c2b);
  for (const token of [lead.token, two.token]) ok(await kit.call(token, `/api/flow-qa/${askedB.openId}/answer`, 'POST', reply(askedB)), '回答');
  await qa(c2b, { op: 'restate', points: [{ text: '做甲' }] });
  ok(await kit.call(lead.token, `/api/flow-qa/${(await actionOf(c2b)).openId}/confirm`, 'POST', {}));
  const first = last('confirm');
  kit.sql('INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)',
    first.card_seq, first.step_id, first.condition_id, 'confirm', first.round, JSON.stringify({ to: first.round }), null, twoId, first.at);
  const locks = count('lock');
  const listed = ok(await kit.call(two.token, '/api/cards')).items.find(x => x.cardId === c2b);
  assert.equal(count('lock'), locks + 1, '列清單就要補鎖');
  assert.notEqual(listed.flow?.act, 'confirm', '清單不能還列著等確認 ' + JSON.stringify(listed.flow));

  // 4. 回答：紀錄寫失敗 → 回答也沒寫進去
  const c3 = await card({ id: 'a1', type: 'ask', who: people([leadId]), confirm: people([leadId]), mode: 'any', restate: false });
  await qa(c3, { op: 'ask', questions: [{ text: '要哪個？', options: ['甲', '乙'] }] });
  const asked = await actionOf(c3);
  const answers = reply(asked);
  const answered = count('answer');
  breakAt('card_log', "NEW.text LIKE '%回答了%'");
  assert.equal((await kit.call(lead.token, `/api/flow-qa/${asked.openId}/answer`, 'POST', answers)).status, 500);
  heal();
  assert.equal(count('answer'), answered, '回答不能只寫一半');
  ok(await kit.call(lead.token, `/api/flow-qa/${asked.openId}/answer`, 'POST', answers), '再答一次');

  // 5. 放行：鎖版寫失敗 → 放行決定也沒寫進去
  const c4 = await card({ id: 'a1', type: 'ask', who: people([leadId]), confirm: people([leadId]), mode: 'any', restate: true, maxRounds: 1 });
  await qa(c4, { op: 'ask', questions: [{ text: '哪一個？', options: ['甲', '乙'] }] });
  const asked4 = await actionOf(c4);
  ok(await kit.call(lead.token, `/api/flow-qa/${asked4.openId}/answer`, 'POST', reply(asked4)), '回答');
  await qa(c4, { op: 'restate', points: [{ text: '做甲' }] });
  open = (await actionOf(c4)).openId;
  ok(await kit.call(lead.token, `/api/flow-qa/${open}/fix`, 'POST', { reason: '不對' }));
  const stuck = await actionOf(c4);
  assert.equal(stuck.state, 'escalated', '次數用完要找負責人');
  {
    const release = () => kit.call(lead.token, `/api/cards/${c4}/steps/s0/qa/escalation`, 'POST', { actionId: 'a1', choice: 'release', reason: '照做' });
    breakAt('card_step_events', "NEW.ev = 'lock'");
    assert.equal((await release()).status, 500);
    heal();
    assert.equal(count('release'), 0, '放行不能只寫一半');
    ok(await release(), '再放行');
  }

  // 6. 出題／整理／草稿、說不對、開新版、卡片大小、暫停／繼續：事件和紀錄一次寫完，紀錄寫失敗時事件也不能留著
  const countTable = table => kit.get(`SELECT COUNT(*) AS n FROM ${table}`).n;
  const failsOnce = async (table, when, call, probe, msg) => {
    const before = probe();
    breakAt(table, when);
    assert.equal((await call()).status, 500, msg + ' 要失敗');
    heal();
    assert.equal(probe(), before, msg + ' 不能只寫一半');
    ok(await call(), msg + ' 再做一次');
  };
  const c5 = await card(intake);
  await failsOnce('card_log', "NEW.text LIKE '%送出收件草稿%'",
    () => kit.call(ai, `/api/cards/${c5}/steps/s0/qa`, 'POST', { actionId: 'a1', op: 'draft', text: '草稿' }), () => count('draft'), '送出草稿');
  await failsOnce('card_log', "NEW.text LIKE '%說整理得不對%'",
    async () => kit.call(lead.token, `/api/flow-qa/${(await actionOf(c5)).openId}/fix`, 'POST', { reason: '不對' }), () => count('fix'), '說不對');
  await failsOnce('card_log', "NEW.text LIKE '%需求開新版%'",
    () => kit.call(lead.token, `/api/cards/${c1}/steps/s0/qa/new-version`, 'POST', { actionId: 'a1', reason: '要改' }), () => count('version'), '開新版');
  await failsOnce('card_log', "NEW.text LIKE '%卡片大小%'",
    () => kit.call(lead.token, `/api/cards/${c5}/size`, 'PUT', { size: 'major', touchesDb: true }), () => countTable('card_sizes'), '卡片大小');
  const c6 = await card(intake);
  await failsOnce('card_log', "NEW.text LIKE '%暫停流程%'",
    () => kit.call(lead.token, `/api/cards/${c6}/flow-pause`, 'POST', { paused: true, reason: '測試' }), () => count('pause'), '暫停');
  await failsOnce('card_log', "NEW.text LIKE '%繼續流程%'",
    () => kit.call(lead.token, `/api/cards/${c6}/flow-pause`, 'POST', { paused: false }), () => count('resume'), '繼續');
  console.log('flow-qa-atomic-test：全部通過');
} finally {
  await kit.stop();
}
