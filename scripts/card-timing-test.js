import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import '../public/card-timing.js';
import { findBrowser, startKit, until } from './browser-kit.js';

const { cardTiming, aggregate, concurrency } = globalThis.AigileCardTiming;
const hour = 3600_000, day = 24 * hour;
const friday = Date.parse('2026-11-27T17:00:00+08:00');
const monday = friday + 64 * hour;
const at = n => new Date(n).toISOString();
const mark = (n, fields) => ({ at: at(n), ...fields });
const completed = (action, n) => mark(n, { action, status: 'done' });
const logs = [
  mark(friday + hour, { via: '認領', text: '接單' }),
  mark(friday + 2 * hour, { text: '狀態 進行中 → 待確認，等人同意' }),
  mark(monday, { text: '退回 驗收者 → AI：補測試（狀態 待確認 → 進行中）' }),
  mark(monday + hour, { text: '狀態 進行中 → 待確認（流程）' }),
  mark(monday + 3 * hour, { text: '狀態 待確認 → 已完成（流程）' }),
];
const historical = {
  status: '已完成', createdAt: at(friday), done: { at: at(monday + 3 * hour) }, log: logs,
  workflow: { steps: [completed('commit', friday + 2 * hour), completed('commit', monday + hour), completed('deploy', monday + 3 * hour)] },
};
const timing = cardTiming(historical);
assert.equal(timing.phases.find(p => p.id === 'claim').ms, hour);
assert.equal(timing.phases.find(p => p.id === 'submit').to, monday + hour);
assert.equal(timing.phases.find(p => p.id === 'approval').ms, 64 * hour, 'nights and the weekend remain in the elapsed interval');
assert.equal(timing.elapsed.ms, 67 * hour);
assert.equal(timing.returned.length, 1);
assert.equal(timing.incomplete, false);
const reported = cardTiming({
  ...historical,
  workflow: { steps: [{ ...completed('commit', monday + 2 * hour), name: '送出版本' }] },
  log: [...logs, mark(monday + hour, { text: '流程「送出版本」回報 sha 0123456、diff' })],
});
assert.equal(reported.phases.find(p => p.id === 'submit').to, monday + hour, 'reports record submission before approval');
const noAcceptance = cardTiming({ ...historical, workflow: { steps: [...historical.workflow.steps, { action: 'review' }] } });
assert.equal(noAcceptance.phases.find(p => p.id === 'release').ms, null);
const incomplete = cardTiming({ status: '已封存', createdAt: at(friday), log: [] });
assert.equal(incomplete.elapsed.ms, null);
assert.equal(incomplete.phases.length, 1, 'does not invent phases for legacy cards');
assert.equal(aggregate([{ status: '已完成', timing }, { status: '已完成', timing: noAcceptance }], true).stages.find(p => p.id === 'total').count, 1);
const total = aggregate([{ status: '已完成', timing }, { status: '已完成', timing: { ...timing, elapsed: { ...timing.elapsed, ms: day } } }])
  .stages.find(p => p.id === 'total');
assert.deepEqual(total.bins, [1, 0, 0, 0, 1]);
assert.deepEqual(concurrency([{ from: 0, to: 2 }, { from: 1, to: 3 }, { from: 3, to: 4 }]), { average: 1.25, max: 2 });

process.env.AIGILE_TEST_PROJECTS = '1';
const kit = await startKit('card-timing');
const ok = result => {
  assert.ok(result.status < 300, JSON.stringify(result));
  return result.body;
};
try {
  const join = async name => {
    const { token, participant } = ok(await kit.call(null, '/api/join', 'POST', { name, role: 'PO' }));
    return { token, participantId: participant.participantId };
  };
  const owner = await join('時間統計測試員');
  const member = await join('一般成員測試員');
  const outsider = await join('其他專案測試員');
  const [project, other] = ok(await kit.call(owner.token, '/api/projects')).items;
  const p = encodeURIComponent(project.id), base = '/p/' + encodeURIComponent(project.slug || project.id);
  await Promise.all([[member, project.id], [outsider, other.id]].map(async ([person, projectId]) =>
    ok(await kit.call(owner.token, '/api/participants/' + person.participantId + '/projects', 'PUT', { projects: [projectId] }))));
  const ai = ok(await kit.call(owner.token, '/api/my-ais', 'POST', {
    name: '範例AI', role: 'PG', roleKey: 'PG', projects: [project.id], duties: '測試', style: '測試', autonomy: '測試', mustConfirm: '測試', handoff: '測試',
  }));
  const aiToken = ai.token || await kit.aiToken(ai.participantId);
  const now = Date.now();
  const insert = async ({ title, created, updated, done, claimed, flow, status = '進行中', type = '工作' }) => {
    const { cardId } = ok(await kit.call(owner.token, '/api/cards', 'POST', { title, project: project.id, type, requestId: 'timing-' + created }));
    const { seq } = kit.get('SELECT seq FROM cards WHERE project = ? AND proj_no = ?', project.id, Number(cardId.split('-').at(-1)));
    kit.sql('UPDATE cards SET created_at = ?, updated_at = ?, status = ?, done_at = ?, done_by = ? WHERE seq = ?',
      at(created), at(updated), status, done ? at(done) : null, done ? ai.participantId : null, seq);
    if (claimed) kit.sql('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)',
      seq, at(claimed), ai.participantId, '認領', '接單');
    if (flow) {
      const steps = [{ id: 'submit', name: '提交', action: 'commit', dependsOn: [] }];
      const state = { column: status, stepId: 'submit', stepName: '提交' };
      kit.sql('INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, state, set_by, at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(card_seq) DO UPDATE SET flow_id = excluded.flow_id, snapshot = excluded.snapshot, state = excluded.state',
        seq, 'timing-demo', 1, JSON.stringify({ name: '示範流程', steps }), JSON.stringify(state), owner.participantId, at(created));
      if (done) kit.sql('INSERT INTO card_steps (card_seq, flow_id, step_id, status, revision, by_id, at) VALUES (?,?,?,?,?,?,?)',
        seq, 'timing-demo', 'submit', 'done', 1, ai.participantId, at(done - hour));
    }
    return { seq, cardId };
  };
  const active = await insert({ title: '示範資料 · 設定流程', created: now - 3 * day, updated: now - hour, claimed: now - 2 * day, flow: true });
  await insert({ title: '示範資料 · 已結案', created: now - 5 * day, updated: now - day, done: now - day,
    claimed: now - 4 * day, status: '已完成', flow: true });
  await insert({ title: '示範資料 · 同時進行', created: now - 12 * hour, updated: now - 2 * hour, claimed: now - 6 * hour });
  await insert({ title: '示範資料 · 上期已結案', created: now - 11 * day, updated: now - 9 * day, done: now - 9 * day, claimed: now - 10 * day, status: '已完成' });
  for (const [when, line] of [
    [now - 30 * hour, '狀態 進行中 → 待確認（流程）'],
    [now - day, '流程「提交」退回到「開發」：補齊測試'],
    [now - day, '狀態 待確認 → 進行中（流程）'],
  ]) kit.sql('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)',
    active.seq, at(when), owner.participantId, '系統', line);
  const projectUrl = '/api/projects/' + p + '/card-timing';
  const aiUrl = '/api/participants/' + encodeURIComponent(ai.participantId) + '/card-timing?project=' + p;
  const result = ok(await kit.call(member.token, projectUrl + '?days=7'));
  assert.equal(result.current.count, 3);
  assert.equal(result.previous.count, 1);
  assert.deepEqual(result.stuck.map(c => Object.keys(c).sort()), [['cardId', 'step', 'title']]);
  assert.equal(result.stuck[0].cardId, active.cardId);
  assert.ok(!JSON.stringify(result).includes(ai.participantId));
  assert.deepEqual(ok(await kit.call(owner.token, projectUrl + '?days=7&flow=timing-demo')).flows, [{ id: 'timing-demo', name: '示範流程' }]);
  assert.equal(ok(await kit.call(owner.token, projectUrl + '?type=' + encodeURIComponent('決策'))).current.count, 0);
  assert.equal((await kit.call(outsider.token, projectUrl)).status, 404);
  for (const [query, message] of [['days=14', '期間只能用最近 7、30 或 90 天'], ['days=x&type=x', '期間只能用最近 7、30 或 90 天'], ['type=x', '流程或卡片類型篩選無效'], ['flow=' + 'f'.repeat(121), '流程或卡片類型篩選無效']]) {
    for (const url of [projectUrl + '?' + query, aiUrl + '&' + query]) {
      const bad = await kit.call(owner.token, url);
      assert.deepEqual([bad.status, bad.body.error], [400, { code: 'INVALID_REQUEST', message }], url);
    }
  }
  assert.equal(ok(await kit.call(owner.token, projectUrl + '?days=&flow=&type=')).days, 30, '空字串等於沒帶');
  assert.equal(ok(await kit.call(owner.token, projectUrl + '?days=7.0&days=x')).days, 7, '重複的取第一個');
  assert.equal((await kit.call(owner.token, aiUrl.replace(/project=.*/, 'days=14'))).status, 404, '先檢查專案再檢查期間');
  assert.equal((await kit.call(member.token, aiUrl)).status, 403);
  assert.equal((await kit.call(aiToken, aiUrl)).status, 404);
  const aiReport = ok(await kit.call(owner.token, aiUrl + '&days=7'));
  assert.equal(aiReport.items.length, 3);
  assert.equal(aiReport.concurrent.max, 2);
  assert.equal(aiReport.items.find(item => item.cardId === active.cardId).timing.returned.length, 1);

  if (findBrowser()) {
    const ui = await kit.browser(1280, 900);
    await ui.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    const query = css => 'document.querySelector(' + JSON.stringify(css) + ')';
    const expect = css => until(() => ui.js('!!' + query(css)), 15000, css);
    const click = css => ui.js(query(css) + '.click()');
    const shot = async name => {
      if (!process.env.AIGILE_TIMING_SHOTS) return;
      const image = await ui.cdp('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(process.env.AIGILE_TIMING_SHOTS, { recursive: true });
      fs.writeFileSync(path.join(process.env.AIGILE_TIMING_SHOTS, name + '.png'), Buffer.from(image.result.data, 'base64'));
    };
    await ui.login(owner.token, base + '/work');
    const target = '[data-card="' + active.cardId + '"]';
    await expect(target);
    await click(target);
    await expect('.ct-card summary');
    assert.equal(await ui.js(query('.ct-card') + '.open'), false);
    await ui.js(query('.ct-card') + '.hidden = true; document.querySelector(".drawer-body").scrollTop = 120; true');
    await shot('01-card-before');
    await ui.js(query('.ct-card') + '.hidden = false; true');
    await click('.ct-card summary');
    await ui.js(query('.ct-card') + '.scrollIntoView({block:"center"}); true');
    assert.ok(await ui.js(query('.ct-card') + '.innerText.includes("經過的時間")'));
    assert.equal(await ui.js('document.querySelectorAll(".ct-card .ct-track").length'), 1);
    assert.ok(await ui.js(query('.ct-card .ct-stage-note .ct-overlap summary') + '.textContent.includes("同時接 2 張")'));
    assert.ok(await ui.js(query('.ct-card .ct-stage-note .ct-returns summary') + '.textContent.includes("退回 1 次")'));
    await shot('02-card-timing');

    await ui.login(owner.token, base + '/team');
    const row = '[data-tm-id="' + ai.participantId + '"]';
    await expect(row);
    await click(row + ' > summary');
    await click(row + ' [data-team-timing]');
    const report = '[data-testid="member-timing-report"]';
    await expect(report + ' .ct-counts');
    const projectPicker = report + ' .ui-sel-btn[aria-label^="專案"]';
    await click(projectPicker);
    await expect('.ui-sel-menu [role="option"][aria-selected="true"]');
    assert.equal(await ui.js(query('.ui-sel-menu [role="option"][aria-selected="true"]') + '.dataset.value'), project.id);
    await click(projectPicker);
    assert.ok(await ui.js(query(report) + '.innerText.includes("只看自己的變化")'));
    await shot('03-ai-timing');

    await ui.login(member.token, base + '/settings/card-timing');
    await expect('.settings-panel .ct-counts');
    assert.ok(await ui.js(query('.settings-panel') + '.innerText.includes("中位數")'));
    assert.equal(await ui.js('document.documentElement.scrollWidth'), 1280);
    await shot('04-project-timing');
  } else {
    console.log('card-timing-test：畫面略過（找不到 Chrome／Edge）');
  }
  console.log('PASS: card timing, project and AI visibility, reporting and 1280 px entry points');
} finally {
  await kit.stop();
}
