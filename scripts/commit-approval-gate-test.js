// 提交的「平台保護」不能被一般訊息誤判通過
// 1. 重現的五種：只提到 commit／提交、別張卡的請示、打字同意照辦 → 都不過；有「請同意 commit：版本」＋按鈕那一行才過
// 2. 步驟沒輪到先同意不算；開發做完再同意才算；開發退回重做要重新同意
// 3. 推、部署：提交做完之後的同意才算，一則訊息一次問照舊
// 4. 已標完成的提交不追溯（當時舊規則記的同意留著）；退回作廢後照新規則；還沒標完成的舊誤判失效
// 5. 網頁：照格式的請示出「同意 commit 版本」按鈕，送出的那一行算同意；打字同意照辦會提示沒算
// 設 COMMIT_GATE_SHOTS=資料夾 會截圖。用法：node scripts/commit-approval-gate-test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startKit, findBrowser, until, sleep } from './browser-kit.js';
import { askItems, repliedItems } from '../src/flow/cards/approval-asks.ts';

const A = 'a1'.repeat(20), B = 'b2'.repeat(20), FP = 'c3'.repeat(32);
{
  const one = [{ url: 'https://github.com/x/plat', name: '平台版' }];
  for (const t of ['[需確認] 另一張的 commit 優先', '[需確認] 確認後我會提交草稿', '[需確認] 請同意 commit', `[需確認] 請同意 commit（${A}）`, `[需確認] 請同意 commit：${A.slice(1)}`, `[進度] 好\n請同意 commit：${A}`, `[需確認] 好\n> 請同意 commit：${A}`]) assert.deepEqual(askItems(t, one), [], '不是請示：' + t);
  assert.deepEqual(askItems(`[需確認] 好\n請同意 commit：${A}`, one).map(i => [i.action, i.sha, i.repoName]), [['commit', A, '平台版']]);
  assert.deepEqual(askItems(`[需確認] 好\n- 請同意 commit：\`${FP}\`（平台版）`, one).map(i => i.sha), [FP], '64 碼指紋');
  assert.deepEqual(askItems(`[需確認] 好\n請同意 push：${FP}`, one), [], '64 碼只給 commit');
  const items = askItems(`[需確認] 好\n請同意 commit：${A}`, one);
  for (const t of ['[回覆] 同意照辦', '[回覆] 同意 commit', '[回覆] 同意 commit（針對第 5 則），請附完整 40 碼 SHA', `[回覆] 同意 commit：${B}`, `[回覆] 不同意 commit：${A}`, `[回覆] 同意 push：${A}`]) assert.deepEqual(repliedItems(t, items, one), [], '不算同意：' + t);
  assert.equal(repliedItems(`[回覆] 同意 commit：${A}`, items, one).length, 1, '按鈕那一行才算');
}

const kit = await startKit('commitgate');
try {
  const { call } = kit;
  const liu = (await call(null, '/api/join', 'POST', { name: '王小明', role: 'PO' })).body, L = liu.participant.participantId;
  const pj = (await call(liu.token, '/api/projects')).body.items[0].id, P = encodeURIComponent(pj);
  const ai = (await call(liu.token, '/api/my-ais', 'POST', { projects: [pj], roleKey: 'PG', role: '程式開發', name: '示範PG', duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h' })).body;
  const ok = (r, msg) => { assert.ok(r.status < 300, `${msg || ''} ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const base = { skipWhen: 'never', approval: { required: false, count: 1, allowAuthor: true, eligibleIds: [] }, scope: 'card', completion: 'manual', when: 'always', version: 2, assignee: { kind: 'person', id: ai.participantId } };
  const S = (id, action, dependsOn, req, pass = []) => ({ ...base, id, name: id, action, dependsOn, conditions: { before: [], pass }, approval: { ...base.approval, required: !!req } });
  const steps = [S('dev', 'develop', []), S('commit', 'commit', ['dev'], true), S('qa', 'custom', ['commit'], false, [{ id: 'ok', type: 'approve', who: [{ kind: 'person', id: L }], back: { to: 'dev', max: 3 } }]), S('push', 'pushMain', ['qa'], true), S('dep', 'deploy', ['push'], true)];
  ok(await call(liu.token, `/api/projects/${P}/workflow`, 'PUT', { mode: 'configured', baseRevision: (await call(liu.token, `/api/projects/${P}/workflow`)).body.revision, repositories: [], flows: [{ id: 'main', name: '交付', cardTypes: [], isDefault: true, emergency: false, steps }] }), '存流程');
  ok(await call(liu.token, `/api/projects/${P}/flow-v2`, 'PUT', { on: true }));
  let n = 0;
  const card = async () => ok(await call(ai.token, '/api/cards', 'POST', { project: pj, title: '卡 ' + (++n), requestId: 'c' + n, ownerId: ai.participantId, status: '進行中' })).cardId;
  const ask = async (c, text) => ok(await call(ai.token, '/api/messages', 'POST', { project: pj, text, recipientIds: [L], replyFrom: [L], requestId: 'm' + (++n), cardId: c }));
  const reply = async (m, text) => ok(await call(liu.token, '/api/messages', 'POST', { project: pj, text: '[回覆] ' + text, replyToMessageId: m.messageId, requestId: 'r' + (++n) }));
  const mark = (c, stepId, extra = {}) => call(ai.token, `/api/cards/${c}/steps`, 'POST', { stepId, status: 'done', ...extra });
  const st = async (c, id) => (await call(liu.token, `/api/cards/${c}`)).body.workflow.steps.find(s => s.stepId === id);
  const sys = async (c, id = 'commit') => (await st(c, id)).conditions.find(x => x.type === 'protect');
  const line = v => `[需確認] 做好了\n請同意 commit：${v}`;

  // ---- 1. 重現的五種（開發做完了也不過，證明擋的是寫法不是時間） ----
  for (const [why, text, r] of [['提到別張卡的 commit', '[需確認] 請看需求草稿。\n- 另一張的 commit 優先', '同意照辦'], ['只有提交兩字', '[需確認] 請確認需求，確認後我會提交草稿', '同意照辦'],
    ['別張卡的請示', `[需確認] 請同意 MAIN-999\n請同意 commit：${A}`, `同意 commit：${A}`], ['沒寫版本', '[需確認] 請同意這張的 commit', '同意 commit（針對第 1 則），請附完整 40 碼 SHA'], ['打字同意照辦', line(A), '同意照辦']]) {
    const c = await card();
    ok(await mark(c, 'dev'));
    await reply(await ask(c, text), r);
    const p = await sys(c);
    assert.deepEqual([p.state, p.approval.have], ['waiting', 0], '不過：' + why);
    assert.deepEqual((await mark(c, 'commit')).body.error?.code, 'APPROVAL_REQUIRED', '不能標完成：' + why);
  }
  // 對的寫法
  let c = await card();
  ok(await mark(c, 'dev'));
  let m = await ask(c, `[需確認] ${c} 好了\n請同意 commit：${A}`);
  assert.equal((await sys(c)).approval.messageId, m.messageId, '這則是請示');
  await reply(m, `同意 commit：${A}`);
  assert.equal((await sys(c)).state, 'passed', '寫了這張卡、按了那一行就過');
  // 換了版本重新請示：舊的不合算
  await ask(c, line(B));
  assert.equal((await sys(c)).state, 'waiting', '最新一則請的是另一個版本');

  // ---- 2. 沒輪到、退回重做 ----
  c = await card();
  m = await ask(c, line(A));
  await reply(m, `同意 commit：${A}`);
  let p = await sys(c);
  const msgOf = async x => (await call(liu.token, `/api/messages/${x.messageId}`)).body.approvals;
  assert.deepEqual((await msgOf(m)).map(a => [a.have, a.done, a.earlyIgnored?.length]), [[0, false, 1]], '訊息上也不算、帶 earlyIgnored');
  assert.deepEqual([p.state, p.approval.asked, p.approval.have], ['waiting', false, 0], '還沒輪到：不記請示、不過');
  await sleep(10);
  ok(await mark(c, 'dev'));
  assert.equal((await sys(c)).state, 'waiting', '開發做完前的同意不算');
  await sleep(10);
  await reply(m, `同意 commit：${A}`);
  assert.equal((await sys(c)).state, 'passed', '輪到之後同一則再按一次就算');
  m = await ask(c, line(A));
  assert.equal((await sys(c)).state, 'waiting', '又請示一次就要重按');
  await reply(m, `同意 commit：${A}`);
  assert.equal((await sys(c)).state, 'passed', '輪到之後重新請示、同意才過');
  ok(await mark(c, 'commit'));
  ok(await mark(c, 'qa'));
  await sleep(10);
  ok(await call(liu.token, `/api/cards/${c}/steps/qa/decide`, 'POST', { conditionId: 'ok', result: 'reject', reason: '要改' }), '退回開發');
  assert.equal((await sys(c)).state, 'waiting', '退回後同意作廢');
  await sleep(10);
  ok(await mark(c, 'dev'));
  assert.equal((await sys(c)).state, 'waiting', '重做完，舊的同意不算');
  m = await ask(c, line(B));
  await reply(m, `同意 commit：${B}`);
  assert.equal((await sys(c)).state, 'passed', '重新同意才過');

  // ---- 3. 推、部署 ----
  const both = v => `[需確認] 上線\n請同意 push：${v}\n請同意部署：${v}`, yes = v => `同意 push：${v}\n同意部署：${v}`;
  await reply(await ask(c, both(A)), yes(A));
  assert.deepEqual([(await sys(c, 'push')).state, (await sys(c, 'dep')).state], ['waiting', 'waiting'], '提交還沒做完，先同意的不算');
  await sleep(10);
  ok(await mark(c, 'commit'));
  assert.deepEqual([(await sys(c, 'push')).state, (await sys(c, 'dep')).state], ['waiting', 'waiting'], '提交做完也不會回頭算');
  await sleep(10);
  await reply(await ask(c, both(B)), yes(B));
  assert.deepEqual([(await sys(c, 'push')).state, (await sys(c, 'dep')).state], ['passed', 'passed'], '提交做完之後一則一次問：兩項都過');

  // ---- 4. 不追溯 ----
  const seqOf = k => kit.get('SELECT c.seq s FROM cards c WHERE c.title = ?', k).s;
  const oldAsk = async (cid, title, at) => { // 模擬舊規則記下的同意（沒有版本的 commit）
    const x = await ask(cid, '[需確認] 請同意 commit 舊寫法');
    kit.sql('INSERT INTO approvals (message_id, reply_id, project, action, repo, target, participant_id, at) VALUES (?,?,?,?,?,?,?,?)', x.messageId, 'old' + x.messageId, pj, 'commit', '', '', L, at);
  };
  c = await card();
  ok(await mark(c, 'dev'));
  await oldAsk(c, '', new Date().toISOString());
  assert.equal((await sys(c)).state, 'waiting', '還沒標完成：舊的誤判失效');
  // 直接寫一筆「當時標完成」的紀錄（舊規則下標的）
  const t = kit.get('SELECT seq, title FROM cards ORDER BY seq DESC LIMIT 1');
  const flowId = kit.get('SELECT flow_id f FROM card_flows WHERE card_seq = ?', t.seq).f;
  await sleep(10);
  kit.sql('INSERT INTO card_steps (card_seq, flow_id, step_id, name, status, revision, reason, sha, by_id, at) VALUES (?,?,?,?,?,?,?,?,?,?)', t.seq, flowId, 'commit', 'commit', 'done', 1, null, null, ai.participantId, new Date().toISOString());
  assert.equal((await st(c, 'commit')).status, 'done', '已標完成的不追溯退回');
  assert.notEqual((await st(c, 'qa')).status, 'pending', '後面的步驟照走');
  await sleep(10);
  ok(await mark(c, 'qa'));
  await sleep(10);
  ok(await call(liu.token, `/api/cards/${c}/steps/qa/decide`, 'POST', { conditionId: 'ok', result: 'reject', reason: '要改' }));
  await sleep(10);
  ok(await mark(c, 'dev'));
  assert.equal((await sys(c)).state, 'waiting', '退回作廢之後照新規則，舊的同意不算');
  // 標完成之後才記的舊式同意不算
  const c2 = await card(), t2 = kit.get('SELECT seq FROM cards ORDER BY seq DESC LIMIT 1');
  ok(await mark(c2, 'dev'));
  kit.sql('INSERT INTO card_steps (card_seq, flow_id, step_id, name, status, revision, reason, sha, by_id, at) VALUES (?,?,?,?,?,?,?,?,?,?)', t2.seq, flowId, 'commit', 'commit', 'done', 1, null, null, ai.participantId, new Date().toISOString());
  await sleep(10);
  await oldAsk(c2, '', new Date().toISOString());
  assert.notEqual((await st(c2, 'commit')).status, 'done', '標完成之後才記的舊式同意不算');

  // ---- AI 看到的白話 ----
  c = await card();
  ok(await mark(c, 'dev'));
  assert.match((await call(ai.token, `/api/cards/${c}`)).body.workflow.flowText, /請同意 commit：<40 碼 SHA>」，也可以寫 tree 或 64 碼指紋/, 'flowText 教怎麼請示');

  if (!findBrowser()) { console.log('commit-approval-gate-test：伺服器部分通過；畫面略過（找不到 Chrome／Edge）'); process.exit(0); }
  // ---- 5. 網頁 ----
  const { js, login, cdp } = await kit.browser(1280, 900);
  const shot = async name => { if (!process.env.COMMIT_GATE_SHOTS) return; fs.mkdirSync(process.env.COMMIT_GATE_SHOTS, { recursive: true }); await sleep(400); fs.writeFileSync(path.join(process.env.COMMIT_GATE_SHOTS, name + '.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).result.data, 'base64')); };
  m = await ask(c, `[需確認] ${c} 報表改版好了，請同意 commit（只在本機，不推）。\n請同意 commit：${A}`);
  await login(liu.token, '/p/main/messages');
  const btn = `[...document.querySelectorAll('#msg-${m.messageId} [data-q-send]')].find(b => b.textContent.trim() === '同意 commit a1a1a1a' && b.getClientRects().length)`;
  await until(() => js(`!!(${btn})`), 15000, '「同意 commit a1a1a1a」按鈕');
  assert.equal(await js(`[...document.querySelectorAll('#msg-${m.messageId} button')].some(b => b.textContent.trim() === '同意照辦')`), false, '不再出同意照辦');
  await js(`${btn}.scrollIntoView({ block: 'center' }); true`);
  await shot('01-1280-按鈕');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
  await js(`${btn}?.scrollIntoView({ block: 'center' }); true`);
  assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '375 不橫向捲動');
  await shot('02-375-按鈕');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await js(`${btn}.click(); true`);
  await until(async () => (await sys(c)).state === 'passed', 10000, '按了就算同意');
  assert.equal(kit.get("SELECT text t FROM messages WHERE reply_to = ? ORDER BY seq DESC LIMIT 1", m.messageId)?.t?.startsWith(`[回覆] 同意 commit：${A}`), true, '送出完整那一行');
  await shot('03-1280-已同意');
  // 還沒輪到就先按：灰框、沒有 ✓，按鈕留著
  const c4 = await card(), m4 = await ask(c4, `[需確認] ${c4} 還沒輪到的\n請同意 commit：${FP}`);
  const btn4 = `[...document.querySelectorAll('#msg-${m4.messageId} [data-q-send]')].find(b => b.textContent.trim() === '同意 commit c3c3c3c' && b.getClientRects().length)`;
  await until(() => js(`!!(${btn4})`), 15000, '還沒輪到的按鈕');
  await js(`${btn4}.click(); true`);
  await until(() => js(`!!document.querySelector('#msg-${m4.messageId} .too-early [data-early]')`), 15000, '灰框');
  assert.match(await js(`document.querySelector('#msg-${m4.messageId} [data-early]').textContent`), /^你已同意，卡片的「提交」還沒輪到，這次不算；輪到時請再按一次。$/);
  assert.ok(!(await js(`document.querySelector('#msg-${m4.messageId} .too-early').innerText.includes('✓')`)), '沒有 ✓');
  assert.equal((await sys(c4)).state, 'waiting');
  // A second click before the protected step is ready must not create another reply.
  const earlyCount = kit.get('SELECT COUNT(*) n FROM messages WHERE reply_to = ?', m4.messageId).n;
  await js(`${btn4}.click(); true`);
  await until(() => js(`document.querySelector('#toast')?.textContent.includes('\u9019\u5247\u4f60\u5df2\u7d93\u56de\u8986\u904e\u4e86')`), 10000, 'duplicate early approval is blocked');
  assert.equal(kit.get('SELECT COUNT(*) n FROM messages WHERE reply_to = ?', m4.messageId).n, earlyCount);
  await js(`document.querySelector('#msg-${m4.messageId}').scrollIntoView({ block: 'center' }); true`);
  await shot('05-1280-還沒輪到');
  await sleep(10);
  ok(await mark(c4, 'dev'));
  await until(() => js(`!!(${btn4})`), 15000, '輪到後按鈕還在');
  await js(`${btn4}.click(); true`);
  await until(async () => (await sys(c4)).state === 'passed', 10000, '輪到後再按就算');
  await until(() => js(`!!document.querySelector('#msg-${m4.messageId} .answered') && !document.querySelector('#msg-${m4.messageId} .too-early') && document.querySelector('#msg-${m4.messageId} .answered').innerText.includes('✓')`), 10000, '變綠框、有 ✓');
  // 舊寫法：送出前提示流程不算
  const m5 = await ask(c4, '[需確認] 請同意 commit 舊寫法二');
  await until(() => js(`!!document.querySelector('[data-auth="commit"][data-amsg="${m5.messageId}"]')`), 15000, '舊寫法按鈕');
  await js(`document.querySelector('[data-auth="commit"][data-amsg="${m5.messageId}"]').click(); true`);
  await until(() => js(`/卡片流程的「提交」不會算同意/.test(document.querySelector('#msg-${m5.messageId}')?.innerText || '')`), 8000, '舊寫法提示');
  await js(`document.querySelector('#msg-${m5.messageId}').scrollIntoView({ block: 'center' }); true`);
  await shot('06-1280-舊寫法提示');
  // 打字同意照辦：提示沒算、按鈕留著
  const c3 = await card();
  ok(await mark(c3, 'dev'));
  const m3 = await ask(c3, `[需確認] ${c3} 匯出好了\n請同意 commit：${B}`);
  await reply(m3, '同意照辦');
  await until(() => js("!!document.querySelector('[data-typed-ok]')?.getClientRects().length"), 15000, '提示打字沒算');
  await js("document.querySelector('[data-typed-ok]').scrollIntoView({ block: 'center' }); true");
  await shot('04-1280-打字沒算');
  console.log('commit-approval-gate-test：全部通過（五種誤判不過、沒輪到與退回、推部署、不追溯、按鈕與提示）');
} finally {
  await kit.stop();
}
