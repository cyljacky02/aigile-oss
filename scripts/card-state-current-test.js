// 卡片狀態的每一個寫入點：從什麼狀態、做什麼、變成什麼（把寫入收到 card-state.js 前先固定現況）。
// 用法：node scripts/card-state-current-test.js
import assert from 'node:assert/strict';
import './card-state-guard.mjs'; // 下面起的伺服器：繞過 card-state.js 的狀態寫入直接失敗
import { startKit, until } from './browser-kit.js';

const kit = await startKit('card-state', { env: { ARCHIVE_EVERY_MS: '0' } });
try {
  const ok = r => {
    assert.ok(r.status < 300, 'HTTP ' + r.status + ' ' + JSON.stringify(r.body));
    return r.body;
  };
  const boss = ok(await kit.call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' }));
  const chen = ok(await kit.call(null, '/api/join', 'POST', { name: '陳昭宇', role: 'PG' }));
  const B = boss.participant.participantId, C = chen.participant.participantId;
  const pj = '預設專案', path = encodeURIComponent(pj);
  ok(await kit.call(boss.token, `/api/participants/${C}/projects`, 'PUT', { projects: [pj] }));
  const mkAi = async name => {
    const a = ok(await kit.call(boss.token, '/api/my-ais', 'POST', { projects: [pj], roleKey: 'PG', role: '程式開發', name,
      duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' }));
    return { id: a.participantId, token: await kit.aiToken(a.participantId), name };
  };
  const pg = await mkAi('寫程式的'), qa = await mkAi('另一隻');

  let serial = 0;
  const rid = () => 'cs' + (++serial);
  const make = async (title, extra = {}, token = boss.token) =>
    ok(await kit.call(token, '/api/cards', 'POST', { project: pj, title, requestId: rid(), ...extra })).cardId;
  const get = async id => ok(await kit.call(boss.token, '/api/cards/' + id));
  const seqOf = id => kit.get('SELECT seq FROM cards WHERE project = ? AND proj_no = ?', pj, Number(id.split('-').at(-1))).seq;
  const row = id => kit.get('SELECT status, status_id, owner_id, wait_for_id, done_by, done_at, verified_by, verified_at FROM cards WHERE seq = ?', seqOf(id));
  const logs = id => kit.get("SELECT COUNT(*) AS n FROM card_log WHERE card_seq = ? AND text LIKE '%狀態%'", seqOf(id)).n;
  // 看 [狀態, 有沒有完成者, 有沒有驗收者]
  const state = id => { const r = row(id); return [r.status, r.done_by, r.verified_by]; };
  const patch = async (id, body, token = boss.token) => ok(await kit.call(token, '/api/cards/' + id, 'PATCH', { version: (await get(id)).version, ...body }));
  const post = async (id, action, body = {}, token = boss.token) => ok(await kit.call(token, `/api/cards/${id}/${action}`, 'POST', body));

  // 1. 新增卡片的初始狀態
  assert.deepEqual(state(await make('一般卡')), ['待整理', null, null]);
  assert.deepEqual(state(await make('指定狀態', { status: '待處理' })), ['待處理', null, null]);
  assert.deepEqual(state(await make('阻塞卡', { type: '阻塞' })), ['受阻', null, null]);
  assert.deepEqual(state(await make('紀錄卡', { type: '人類紀錄' })), ['進行中', null, null]);
  const decision = { type: '決策', deciderId: B, question: 'A 還是 B？', options: ['A', 'B'] };
  assert.deepEqual(state(await make('決策卡', decision)), ['待確認', null, null]);
  for (const status of ['已完成', '已封存']) {
    assert.equal((await kit.call(boss.token, '/api/cards', 'POST', { project: pj, title: '不行' + status, status, requestId: rid() })).status, 400);
  }

  // 2. AI 的建議被採用：建卡、改狀態
  const suggest = async body => ok(await kit.call(pg.token, '/api/suggestions', 'POST', { requestId: rid(), why: '測試', ...body })).suggestionId;
  const created = ok(await kit.call(boss.token, `/api/suggestions/${await suggest({ kind: 'create', title: '建議的工作', ownerId: qa.id, project: pj })}/apply`, 'POST', {}));
  assert.deepEqual(state(created.cardId), ['待處理', null, null]);
  const blocked = ok(await kit.call(boss.token, `/api/suggestions/${await suggest({ kind: 'create', title: '建議的阻塞', type: '阻塞', ownerId: qa.id, project: pj })}/apply`, 'POST', {}));
  assert.deepEqual(state(blocked.cardId), ['受阻', null, null]);
  const target = await make('建議改狀態', { status: '待處理' });
  ok(await kit.call(boss.token, `/api/suggestions/${await suggest({ kind: 'status', cardId: target, status: '已完成' })}/apply`, 'POST', {}));
  assert.deepEqual(state(target), ['已完成', B, B]);

  // 3. 一般 PATCH：任何狀態都能互換，不擋
  const free = await make('手動改狀態', { status: '待處理' });
  for (const status of ['進行中', '受阻', '待確認', '待整理', '進行中']) {
    await patch(free, { status });
    assert.deepEqual(state(free), [status, null, null]);
  }
  await patch(free, { status: '已完成' });
  assert.deepEqual(state(free), ['已完成', B, B], '人類標完成＝同時驗收');
  await patch(free, { status: '進行中' });
  assert.deepEqual(state(free), ['進行中', null, null], '重開清掉完成與驗收');
  await patch(free, { status: '已封存' });
  assert.deepEqual(state(free), ['已封存', null, null]);
  await patch(free, { status: '已完成' });
  assert.deepEqual(state(free), ['已完成', B, B]);
  await patch(free, { status: '已封存' });
  assert.deepEqual(state(free), ['已封存', null, null], '離開已完成（含手動封存）清掉標記');
  await patch(free, { status: '待處理' });
  assert.deepEqual(state(free), ['待處理', null, null]);
  const byAi = await make('AI 完成', { status: '進行中', ownerId: pg.id }, pg.token);
  await patch(byAi, { status: '已完成' }, pg.token);
  assert.deepEqual(state(byAi), ['已完成', pg.id, null], 'AI 完成要別人驗');
  const batch = await make('批次改狀態', { status: '待處理' });
  ok(await kit.call(boss.token, '/api/cards/batch-status', 'POST', { status: '進行中', cards: [{ id: batch, version: (await get(batch)).version }] }));
  assert.deepEqual(state(batch), ['進行中', null, null]);

  // 4. 決策卡：要求補充、暫緩（改成受阻）、恢復、決定
  const dec = await make('要決定', decision);
  await post(dec, 'decide', { result: '要求補充', note: '再多一點', version: (await get(dec)).version });
  assert.deepEqual(state(dec), ['待確認', null, null]);
  await post(dec, 'defer', { reason: '下週' });
  assert.deepEqual(state(dec), ['受阻', null, null]);
  await post(dec, 'resume');
  assert.deepEqual(state(dec), ['待確認', null, null]);
  await post(dec, 'decide', { result: 'A', version: (await get(dec)).version });
  assert.deepEqual(state(dec), ['已完成', B, null]);

  // 5. 交接：AI 交給人類＝待確認；待確認再交出去＝進行中；待整理交出去＝待處理
  const hand = await make('交接', { status: '進行中', ownerId: pg.id }, pg.token);
  await post(hand, 'handover', { toId: B, note: '請驗收' }, pg.token);
  assert.deepEqual(state(hand), ['待確認', null, null]);
  await post(hand, 'handover', { toId: C, note: '換你' });
  assert.deepEqual(state(hand), ['進行中', null, null]);
  const raw = await make('還沒整理', { ownerId: B });
  await post(raw, 'handover', { toId: C, note: '接手' });
  assert.deepEqual(state(raw), ['待處理', null, null]);

  // 6. 退回驗收 → 進行中
  const back = await make('等驗收', { status: '進行中', ownerId: pg.id }, pg.token);
  await post(back, 'handover', { toId: B, note: '請驗收' }, pg.token);
  ok(await kit.call(pg.token, '/api/messages', 'POST', { requestId: rid(), project: pj, cardId: back, text: '[交接] 請驗收', recipientIds: [B] }));
  await post(back, 'reject', { reason: '少一項' });
  assert.deepEqual(state(back), ['進行中', null, null]);

  // 7. AI 把人類紀錄整理成工作卡 → 紀錄標已完成
  const note = await make('隨手記', { type: '人類紀錄' });
  const into = await make('整理後的工作');
  await patch(note, { status: '已完成', mergedInto: into }, pg.token);
  assert.deepEqual(state(note), ['已完成', pg.id, null]);

  // 8. AI 發 [接單] → 待整理／待處理自動變進行中
  for (const status of ['待整理', '待處理']) {
    const id = await make('接單' + status, { status, ownerId: pg.id }, pg.token);
    ok(await kit.call(pg.token, '/api/messages', 'POST', { requestId: rid(), project: pj, cardId: id, text: '[接單] 我做' }));
    assert.deepEqual(state(id), ['進行中', null, null]);
    assert.equal(logs(id), 1);
  }
  const waiting = await make('受阻不動', { status: '受阻', ownerId: pg.id }, pg.token);
  ok(await kit.call(pg.token, '/api/messages', 'POST', { requestId: rid(), project: pj, cardId: waiting, text: '[接單] 我做' }));
  assert.equal(row(waiting).status, '受阻');

  // 9. 看板自訂欄位（status_id）：搬欄、刪欄搬卡；換狀態就清掉
  const columns = `/api/projects/${path}/statuses`;
  ok(await kit.call(boss.token, columns));
  const addColumn = async name => {
    ok(await kit.call(boss.token, columns, 'POST', { name, category: '進行中', color: 'blue' }));
    return ok(await kit.call(boss.token, columns)).items.find(x => x.name === name).id;
  };
  const first = await addColumn('寫程式'), second = await addColumn('寫測試');
  const col = await make('自訂欄位', { status: '進行中' });
  ok(await kit.call(boss.token, `/api/cards/${col}/board-status`, 'PUT', { statusId: first }));
  assert.deepEqual([row(col).status, row(col).status_id], ['進行中', first]);
  await patch(col, { next: '只改下一步' });
  assert.equal(row(col).status_id, first, '沒換狀態不清欄位');
  ok(await kit.call(boss.token, `${columns}/${first}`, 'DELETE', { moveTo: second }));
  assert.deepEqual([row(col).status, row(col).status_id], ['進行中', second]);
  await patch(col, { status: '受阻' });
  assert.deepEqual([row(col).status, row(col).status_id], ['受阻', null]);

  // 10. 自動封存：完成滿 7 天且已驗收
  const old = await make('很久以前完成', { status: '進行中' });
  await patch(old, { status: '已完成' });
  const recent = await make('剛完成', { status: '進行中' });
  await patch(recent, { status: '已完成' });
  kit.sql("UPDATE cards SET verified_at = '2000-01-01T00:00:00.000Z', done_at = '2000-01-01T00:00:00.000Z' WHERE seq = ?", seqOf(old));
  await until(async () => { await kit.call(boss.token, '/api/cards'); return row(old).status === '已封存'; }, 15000, 'auto archive');
  assert.deepEqual(state(old), ['已封存', B, B]);
  assert.equal(row(recent).status, '已完成');

  // 11. 母卡結案，還沒結案的子卡一起完成
  const parent = await make('母卡', { status: '進行中' });
  const child = await make('子卡', { status: '待處理', parent });
  const closedChild = await make('已封存子卡', { status: '待處理', parent });
  await patch(closedChild, { status: '已封存' });
  await patch(parent, { status: '已完成', childAction: 'complete' });
  assert.deepEqual(state(child), ['已完成', B, B]);
  assert.equal(row(closedChild).status, '已封存');

  // 12. 移出專案、設唯讀、刪除 AI：手上未結案的卡退回待處理、未指派
  const released = id => [row(id).status, row(id).owner_id, row(id).status_id];
  const chenCard = await make('唯讀退回', { status: '進行中', ownerId: C });
  ok(await kit.call(boss.token, '/api/members/matrix', 'PUT', { changes: [{ id: C, readOnlyIn: [pj] }] }));
  assert.deepEqual(released(chenCard), ['待處理', null, null]);
  ok(await kit.call(boss.token, '/api/members/matrix', 'PUT', { changes: [{ id: C, readOnlyIn: [] }] }));
  const moved = await make('移出退回', { status: '受阻', ownerId: C });
  const done = await make('完成的不動', { status: '進行中', ownerId: C });
  await patch(done, { status: '已完成' });
  ok(await kit.call(boss.token, `/api/participants/${C}/projects`, 'PUT', { projects: ['第二專案'] }));
  assert.deepEqual(released(moved), ['待處理', null, null]);
  assert.equal(row(done).status, '已完成');
  const aiCard = await make('刪 AI 退回', { status: '進行中', ownerId: qa.id }, qa.token);
  ok(await kit.call(boss.token, `/api/my-ais/${qa.id}/delete`, 'POST', { confirmName: qa.name }));
  assert.deepEqual(released(aiCard), ['待處理', null, null]);

  // 13. 流程同步：狀態由流程算，走完自動結案
  const wf = `/api/projects/${path}/workflow`;
  const step = (id, dependsOn) => ({ id, name: id, scope: 'card', version: 2, action: 'custom', skipWhen: 'never', dependsOn,
    assignee: { kind: 'person', id: B }, approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] } });
  ok(await kit.call(boss.token, `/api/projects/${path}/flow-v2`, 'PUT', { on: true }));
  ok(await kit.call(boss.token, wf, 'PUT', { baseRevision: ok(await kit.call(boss.token, wf)).revision, mode: 'configured', repositories: [],
    flows: [{ id: 'dev', name: '開發流程', cardTypes: ['工作'], isDefault: true, emergency: false, steps: [step('one', []), step('two', ['one'])] }] }));
  const flow = await make('走流程');
  await get(flow);
  assert.deepEqual(state(flow), ['待處理', null, null]);
  await post(flow, 'steps', { stepId: 'one', status: 'done' });
  await get(flow);
  assert.deepEqual(state(flow), ['進行中', null, null]);
  await post(flow, 'steps', { stepId: 'two', status: 'done' });
  await get(flow);
  assert.deepEqual(state(flow), ['已完成', B, 'system']);

  // 14. 伺服器代開的卡（文件放進知識庫 → 自動開整理卡）
  ok(await kit.call(boss.token, `/api/projects/${path}/kb/settings`, 'PUT', { aiId: pg.id }));
  const upload = await fetch(`${kit.BASE}/api/projects/${path}/docs?name=deploy.md&declared=true&kb=1`,
    { method: 'POST', headers: { Authorization: `Bearer ${boss.token}`, 'Content-Type': 'text/markdown' }, body: '# 部署\n先建置再上傳。' });
  assert.ok(upload.status < 300, 'upload ' + upload.status);
  const organizing = () => kit.get("SELECT status FROM cards WHERE title LIKE '整理知識庫：%'");
  await until(async () => !!organizing(), 15000, 'knowledge base card');
  assert.equal(organizing().status, '待處理');

  // 15. 示範資料帶各種狀態
  ok(await kit.call(boss.token, '/api/admin/demo', 'POST'));
  for (const status of ['待處理', '進行中', '待確認', '受阻', '已完成']) {
    assert.ok(kit.get("SELECT COUNT(*) AS n FROM cards WHERE request_id LIKE 'demo:%' AND status = ?", status).n > 0, '示範卡：' + status);
  }

  console.log('PASS card-state-current-test');
} finally {
  await kit.stop();
}
