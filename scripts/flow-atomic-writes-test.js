// 流程操作一次要寫好幾筆（選答案、建議、同意、退回、升級、跳轉）：寫到一半中斷要整個沒寫，再按一次能成功
// 做法：讓卡片紀錄那一筆寫入直接失敗（紀錄寫在事件後面），事件和步驟狀態不能留下來
// 用法：node scripts/flow-atomic-writes-test.js（用資料庫觸發器模擬中斷）
import assert from 'node:assert/strict';
import { startKit } from './browser-kit.js';

const kit = await startKit('atomic-writes');
try {
  const ok = (r, msg = '') => { assert.ok(r.status < 300, `${msg} ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const joined = ok(await kit.call(null, '/api/join', 'POST', { name: '管理員', role: 'PO' }));
  const lead = joined.token, leadId = joined.participant.participantId;
  const pj = ok(await kit.call(lead, '/api/projects')).items[0].id, P = encodeURIComponent(pj);
  const made = ok(await kit.call(lead, '/api/my-ais', 'POST', { name: '助手', projects: [pj], roleKey: 'PO', role: 'PO', duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h' }));
  const ai = await kit.aiToken(made.participantId);
  const devs = [];
  for (const name of ['開發一', '開發二']) devs.push(ok(await kit.call(lead, '/api/my-ais', 'POST', { name, projects: [pj], roleKey: 'PG', role: 'PG', duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h' })).participantId);
  for (const id of devs) ok(await kit.call(kit.aiToken(id), '/api/me')); // 上線過才挑得到
  ok(await kit.call(lead, `/api/projects/${P}/flow-v2`, 'PUT', { on: true }));

  const me = [{ kind: 'person', id: leadId }];
  const base = { action: 'custom', scope: 'card', version: 2, skipWhen: 'never', completion: 'manual', assignee: me[0], approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] } };
  const step = (id, name, dependsOn, extra = {}) => ({ ...base, id, name, dependsOn, ...extra });
  const wf = ok(await kit.call(lead, `/api/projects/${P}/workflow`));
  ok(await kit.call(lead, `/api/projects/${P}/workflow`, 'PUT', { mode: 'configured', baseRevision: wf.revision, repositories: [],
    flows: [{ id: 'main', name: '交付', cardTypes: [], isDefault: true, emergency: false, steps: [
      step('d', '要不要設計', [], { kind: 'decision', decision: { options: [{ id: 'yes', label: '要' }, { id: 'no', label: '不要' }], who: me, suggest: { kind: 'person', id: made.participantId } } }),
      step('build', '做', ['d'], { via: { d: ['yes', 'no'] } }),
      step('check', '看過', ['build'], { conditions: { before: [], pass: [{ id: 'a1', type: 'approve', mode: 'any', who: me, back: { to: 'prev', max: 1, escalate: me[0] } }] } }),
      step('dev', '開發', ['d'], { via: { d: ['yes', 'no'] }, assignee: { kind: 'role', id: 'PG' } }),
      step('end', '收尾', ['check', 'dev']),
    ] }] }), '存流程');
  let n = 0;
  const newCard = async () => ok(await kit.call(lead, '/api/cards', 'POST', { project: pj, title: '卡' + ++n, requestId: 'atomic-' + n, ownerId: made.participantId, status: '進行中' })).cardId;

  const snapshot = () => JSON.stringify([
    kit.get('SELECT COUNT(*) AS n FROM card_step_events').n,
    kit.get("SELECT COUNT(*) AS n FROM card_steps").n,
    kit.get('SELECT COUNT(*) AS n FROM card_log').n,
  ]);
  // 中斷一次：回 500、什麼都沒留下；拿掉故障後同一個操作要成功
  const interrupted = async (label, token, path, body, [table, when] = ['card_log']) => {
    ok(await kit.call(lead, `/api/cards/${path.split('/')[0]}`), '先讀卡');
    const before = snapshot();
    kit.breakInsert(table, when);
    const r = await kit.call(token, `/api/cards/${path}`, 'POST', body);
    kit.healInsert(table);
    assert.equal(r.status, 500, `${label}：故障時要失敗 ${JSON.stringify(r.body)}`);
    assert.equal(snapshot(), before, `${label}：中斷不能只寫一半`);
    const again = ok(await kit.call(token, `/api/cards/${path}`, 'POST', body), `${label}：再按一次`);
    console.log('  通過：' + label);
    return again;
  };

  const card = await newCard();
  await interrupted('AI 建議', ai, `${card}/steps/d/suggest`, { optionId: 'yes', reason: '建議要' });
  await interrupted('選答案', lead, `${card}/steps/d/choose`, { optionId: 'yes' });
  await interrupted('改選', lead, `${card}/steps/d/choose`, { optionId: 'no', reason: '想清楚了' });
  const mark = async stepId => ok(await kit.call(lead, `/api/cards/${card}/steps`, 'POST', { stepId, status: 'done' }), '標完成 ' + stepId);
  const done = async () => { await mark('build'); await mark('check'); };
  const decide = result => ({ conditionId: 'a1', result, reason: '原因' });
  await done();
  await interrupted('不同意退回', lead, `${card}/steps/check/decide`, decide('reject'));
  await done();
  await interrupted('退回超過上限升級', lead, `${card}/steps/check/decide`, decide('reject'));
  await interrupted('升級後再給一次', lead, `${card}/steps/check/escalation`, { conditionId: 'a1', choice: 'retry', reason: '再來' });
  await done();
  await interrupted('同意', lead, `${card}/steps/check/decide`, decide('approve'));
  await interrupted('跳回前面重走', lead, `${card}/flow-jump`, { stepId: 'check', reason: '重看' });
  // 選答案同時指定下一步給誰：人選寫不進去，答案也不能算，不然平台會先挑別人
  for (const to of devs) {
    const view = await interrupted('選答案並指定下一步', lead, `${await newCard()}/steps/d/choose`, { optionId: 'yes', next: [{ stepId: 'dev', to }] }, ['card_step_events', "NEW.ev = 'assign'"]);
    assert.equal((view.workflow?.steps || view.steps).find(s => s.stepId === 'dev').doer?.participantId, to, '照指定的人');
  }
  const other = await newCard();
  await interrupted('往後跳（略過中間）', lead, `${other}/flow-jump`, { stepId: 'end', reason: '直接收尾' });
  console.log('flow-atomic-writes-test：全部通過');
} finally {
  await kit.stop();
}
