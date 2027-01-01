// 每人同意紀錄（伺服器算 1／2、還差誰）與每卡流程進度（card_get 的 workflow.next）
import assert from 'node:assert/strict';
import { startKit, until } from './browser-kit.js';
import { askItems, repliedItems, typedOk } from '../src/flow/cards/approval-asks.ts';

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
// 純函式：請示怎麼拆項目、回覆同意了哪幾項
{
  const repos = [{ url: 'https://github.com/x/plat', name: '平台版' }, { url: 'https://github.com/x/oss', name: '開源版' }];
  const items = askItems(`[需確認] 請同意這批\n請同意 push：${A}（平台版）\n請同意部署：${A}（平台版）\n- 請同意 push：\`${B}\`（https://github.com/x/oss/）`, repos);
  assert.deepEqual(items.map(i => [i.action, i.repoName, i.sha]), [['pushMain', '平台版', A], ['deploy', '平台版', A], ['pushMain', '開源版', B]]);
  assert.deepEqual(repliedItems('[回覆] 同意照辦', items), [], '上線三項只認寫明的同意行，打字的同意照辦不算');
  assert.deepEqual(repliedItems('[回覆] 同意照辦', askItems(`[需確認] 請看
請同意 commit：${A}（平台版）`, repos)), [], 'commit 也只認寫明的同意行');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}`, items).map(i => i.action + i.sha), ['pushMain' + A], '只同意寫出的那一行');
  assert.deepEqual(repliedItems('[回覆] 暫緩處理', items), []);
  // 兩庫同一個 SHA：同意行要對到程式庫；沒寫庫名分不出來就不入帳；泛用或不是同意的文字不入帳
  const both = askItems(`[需確認] 兩版上線\n請同意 push：${A}（平台版）\n請同意 push：${A}（開源版）`, repos);
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}（平台版）`, both, repos).map(i => i.repoName), ['平台版']);
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}（https://github.com/x/oss）`, both, repos).map(i => i.repoName), ['開源版'], '庫名寫網址也認得');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}`, both, repos), [], '多庫沒寫庫名：分不出是哪個，不入帳');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}（行內庫）`, both, repos), [], '寫了不在請示裡的庫：不入帳');
  // 請示這一項認不出是哪個庫：多庫請示沒寫庫名、請示寫了未設定的庫，回覆再怎麼寫都不入帳
  const noRepo = askItems(`[需確認] 上線\n請同意 push：${A}`, repos);
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}`, noRepo, repos), [], '多庫請示沒寫庫名：回覆沒寫庫名也不入帳');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}（平台版）`, noRepo, repos), [], '多庫請示沒寫庫名：回覆補庫名也不入帳');
  const unknownRepo = askItems(`[需確認] 上線\n請同意 push：${A}（行內庫）`, repos);
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}`, unknownRepo, repos), [], '請示寫了未設定的庫：回覆沒寫庫名不入帳');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}（行內庫）`, unknownRepo, repos), [], '請示寫了未設定的庫：回覆照抄庫名也不入帳');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}`, askItems(`[需確認] 上線\n請同意 push：${A}`, repos.slice(0, 1)), repos.slice(0, 1)).map(i => i.repoName), ['平台版'], '單庫沿用預設');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}`, askItems(`[需確認] 上線\n請同意 push：${A}`, []), []).length, 1, '專案沒設程式庫：沒寫庫名照算');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}（行內庫）`, askItems(`[需確認] 上線\n請同意 push：${A}（行內庫）`, []), []), [], '專案沒設程式庫：寫了庫名認不出，不入帳');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}（平台版）\n同意 push：${A}（開源版）`, both, repos).length, 2, '兩庫各自同意');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A.slice(0, 7)}（平台版）`, both, repos), [], '縮寫 SHA 不算');
  assert.deepEqual(repliedItems('[回覆] 好', both, repos), [], '泛用文字不入帳');
  assert.deepEqual(repliedItems(`[回覆] 先不要 push：${A}（平台版）`, both, repos), [], '不是同意句不入帳');
  assert.deepEqual(repliedItems(`[回覆] 不同意 push：${A}（平台版）`, both, repos), [], '不同意不入帳');
  // 逐行、整行完全符合才算：引用、否定、多一碼、非第一行帶 [回覆]、行尾多字都不算；提示只認真的打字「同意照辦」
  assert.deepEqual(repliedItems(`[回覆] 好\n> 同意 push：${A}（平台版）`, both, repos), [], '引用不算');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}0（平台版）`, both, repos), [], 'SHA 多一碼不算');
  assert.deepEqual(repliedItems(`[回覆] 好\n[回覆] 同意 push：${A}（平台版）`, both, repos), [], '只有第一行可以帶 [回覆]');
  assert.deepEqual(repliedItems(`[回覆] 同意 push：${A}（平台版）請盡快`, both, repos), [], '整行要完全符合');
  assert.deepEqual(repliedItems(`[回覆] 代答（林）：同意 push：${A}（平台版）`, both, repos).map(i => i.repoName), ['平台版'], '代答前綴照樣認');
  assert.deepEqual([typedOk('[回覆] 同意照辦'), typedOk('[回覆] 同意照辦。謝謝'), typedOk('[回覆] 代答（林）：同意照辦'), typedOk('[回覆] 我不是說同意照辦'), typedOk('[回覆] 不同意照辦')], [true, true, true, false, false]);
  assert.deepEqual(askItems(`[需確認] 請同意
請同意 push：${A}`, repos)[0].repo, '', '專案有兩個庫又沒寫庫名：不猜');
  assert.deepEqual(askItems(`[需確認] 請同意
請同意 push：${A}`, repos.slice(0, 1))[0].repoName, '平台版', '只有一個庫就是它');
  assert.deepEqual(askItems('[需確認] 請同意 commit 兩版', repos), [], '沒寫版本的不是請示');
  assert.deepEqual(askItems('[需確認] 要不要先 commit？\n選項：\n- 要\n- 不要', repos), [], '選項題不是請同意');
  assert.deepEqual(askItems(`[進度] 請同意 push：${A}`, repos), [], '只認 [需確認]');
}

const kit = await startKit('project');
try {
  const pj = '預設專案', P = encodeURIComponent(pj);
  const join = async (name, role) => (await kit.call(null, '/api/join', 'POST', { name, role })).body;
  const owner = await join('管理員', 'PO'), other = await join('設計', 'UX');
  const ownerId = owner.participant.participantId, otherId = other.participant.participantId;
  await kit.call(owner.token, `/api/participants/${otherId}/projects`, 'PUT', { projects: [pj] });
  const DEMO = { url: 'https://github.com/example/demo', branch: 'main', name: 'Demo', primary: true };
  const setRepos = async items => assert.equal((await kit.call(owner.token, `/api/projects/${P}/repo`, 'PUT', { items })).status, 200);
  const mkAi = async name => {
    const r = await kit.call(owner.token, '/api/my-ais', 'POST', { name, projects: [pj], roleKey: 'PG', role: 'PG', duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h' });
    assert.ok(r.body.participantId, JSON.stringify(r.body));
    return { id: r.body.participantId, token: await kit.aiToken(r.body.participantId) };
  };
  const ai = await mkAi('PG一號'), ai2 = await mkAi('PG二號');
  const probe = await mkAi('量字數'); // 讀接入設定會換發 Token，用另一隻量
  const obLen = async tool => [...(await kit.call(owner.token, `/api/my-ais/${probe.id}/onboarding?tool=${tool}`)).body.text].length;
  // 字數照 doc-rules 的條件量（專案還沒填程式庫）：沒設流程、設了流程都要在 7,500 字內
  const autoLen = { claude: await obLen('claude'), codex: await obLen('codex') };
  console.log('沒設流程的接入設定：', JSON.stringify(autoLen));
  for (const [tool, len] of Object.entries(autoLen)) assert.ok(len <= 7500, `${tool} 沒設流程 ${len} 字`);
  await setRepos([DEMO]);
  let n = 0;
  const post = async (token, text, extra = {}) => { const r = await kit.call(token, '/api/messages', 'POST', { project: pj, text, requestId: 'r494_' + (++n), ...extra }); assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.body)); return r.body.message || r.body; };
  const read = async id => (await kit.call(ai.token, '/api/messages/' + id)).body;
  const reply = (token, ask, text) => post(token, text, { replyToMessageId: ask.messageId });

  // 1. 沒設流程（AI 自己判斷）：只認所屬人類，同一人回幾次都算 1 位
  const ask1 = await post(ai.token, `[需確認] 請同意 push 和部署\n請同意 push：${A}\n請同意部署：${A}`, { replyFrom: [ownerId] });
  let ap = (await read(ask1.messageId)).approvals;
  assert.deepEqual(ap.map(x => [x.action, x.repoName, x.have, x.need]), [['pushMain', 'Demo', 0, 1], ['deploy', 'Demo', 0, 1]], JSON.stringify(ap));
  assert.deepEqual(ap[0].missing.map(x => x.name), ['管理員']);
  await reply(other.token, ask1, `[回覆] 同意 push：${A}\n同意部署：${A}`);
  ap = (await read(ask1.messageId)).approvals;
  assert.equal(ap[0].have, 0, '不是所屬人類：記下但不算');
  assert.deepEqual(ap[0].notCounted.map(x => x.name), ['設計']);
  await reply(ai2.token, ask1, '[回覆] 同意照辦');
  assert.equal(kit.get('SELECT COUNT(*) AS n FROM approvals WHERE participant_id = ?', ai2.id).n, 0, 'AI 不能代人同意');
  await reply(owner.token, ask1, `[回覆] 同意 push：${A}`);
  await reply(owner.token, ask1, `[回覆] 同意 push：${A}`);
  ap = (await read(ask1.messageId)).approvals;
  assert.deepEqual(ap.map(x => [x.have, x.done]), [[1, true], [0, false]], '只同意 push 那一行；回兩次只算一位');
  await reply(owner.token, ask1, '[回覆] 同意照辦');
  ap = (await read(ask1.messageId)).approvals;
  assert.deepEqual(ap.map(x => [x.action, x.done]), [['pushMain', true], ['deploy', false]], '打字同意照辦：部署不算');
  assert.deepEqual(ap[1].typedOkIgnored?.map(x => x.by.name), ['管理員'], '請示上標出哪則打字回覆沒算');
  await reply(owner.token, ask1, `[回覆] 同意部署：${A}`);
  ap = (await read(ask1.messageId)).approvals;
  assert.ok(ap.every(x => x.done) && !ap.some(x => x.typedOkIgnored), '補寫明的同意行後算數，提示消失');

  // 2. 照設定的流程：push main 要 2 位同意；作者本人預設不算
  const wf = `/api/projects/${P}/workflow`;
  const base = { dependsOn: [], skipWhen: 'never', approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] } };
  const steps = [
    { ...base, id: 'dev', name: '開發', action: 'develop', assignee: { kind: 'role', id: 'PG' }, completion: 'manual' },
    { ...base, id: 'commit', name: '提交', action: 'commit', assignee: { kind: 'role', id: 'PG' }, completion: 'shaReported', dependsOn: ['dev'], approval: { ...base.approval, required: true, eligibleIds: [ownerId] } },
    { ...base, id: 'check', name: '審查', action: 'custom', assignee: { kind: 'role', id: 'UX' }, completion: 'reviewPassed', dependsOn: ['commit'] },
    { ...base, id: 'ux', name: 'UX 驗收', action: 'ux', assignee: { kind: 'person', id: otherId }, completion: 'acceptancePassed', dependsOn: ['commit'], skipWhen: 'noUiChanges' },
    { ...base, id: 'push', name: 'push main', action: 'pushMain', assignee: { kind: 'role', id: 'PG' }, completion: 'manual', dependsOn: ['check', 'ux'], approval: { ...base.approval, required: true, count: 2 } },
  ];
  const saved = await kit.call(owner.token, wf, 'PUT', { mode: 'configured', baseRevision: 0, flows: [{ id: 'main', name: '交付', cardTypes: ['工作'], isDefault: true, emergency: false, steps }, { id: 'hot', name: '上線', cardTypes: ['阻塞'], isDefault: false, emergency: false, steps: [
    { ...base, id: 'hdev', name: '開發', action: 'develop', assignee: { kind: 'role', id: 'PG' }, completion: 'manual' },
    { ...base, id: 'hpush', name: 'push main', action: 'pushMain', assignee: { kind: 'role', id: 'PG' }, completion: 'manual', dependsOn: ['hdev'], skipWhen: 'noDbChanges', approval: { ...base.approval, required: true, count: 1 } },
  ] }], repositories: [] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  await setRepos([]);
  for (const tool of ['claude', 'codex']) { // 設了流程：接入設定只多一行「照 card_get 的 workflow.next 做」，仍在字數上限內
    const ob = (await kit.call(owner.token, `/api/my-ais/${probe.id}/onboarding?tool=${tool}`)).body.text;
    assert.ok(ob.includes('流程 v1：照 card_get 的 workflow.next 做，沒寫到就問專案負責人'), tool);
    const extra = [...ob].length - autoLen[tool];
    assert.ok(extra > 0 && extra <= 70, `${tool} 設了流程只多一行：多 ${extra} 字`);
    assert.ok([...ob].length <= 7500, `${tool} 設了流程 ${[...ob].length} 字`);
    console.log(`設了流程的接入設定（${tool}）：${[...ob].length} 字（沒設流程 ${autoLen[tool]} 字，多 ${extra} 字）`);
  }
  await setRepos([DEMO]);
  const ask2 = await post(ai.token, `[需確認] 請同意 push\n請同意 push：${B}（Demo）`);
  await reply(owner.token, ask2, `[回覆] 同意 push：${B}（Demo）`);
  ap = (await read(ask2.messageId)).approvals[0];
  assert.deepEqual([ap.have, ap.need, ap.missing.map(x => x.name)], [1, 2, ['設計']], JSON.stringify(ap));
  await reply(other.token, ask2, `[回覆] 同意 push：${B}（Demo）`);
  ap = (await read(ask2.messageId)).approvals[0];
  assert.deepEqual([ap.have, ap.done], [2, true]);

  // 3. 每卡進度：下一步由伺服器算；手動步驟標完成會記 revision；審查／驗收不能手動標
  const card = (await kit.call(ai.token, '/api/cards', 'POST', { project: pj, title: '494 測試卡', requestId: 'c494', ownerId: ai.id, status: '進行中' })).body;
  const cid = card.cardId;
  const flowOf = async () => (await kit.call(ai.token, '/api/cards/' + cid)).body.workflow;
  let w = await flowOf();
  assert.equal(w.flowId, 'main');
  assert.deepEqual(w.next.map(x => x.stepId), ['dev']);
  const mark = (token, stepId, status, reason) => kit.call(token, `/api/cards/${cid}/steps`, 'POST', { stepId, status, reason });
  assert.equal((await mark(other.token, 'dev', 'done')).status, 403, '不是卡片或這一步的負責人不能標');
  assert.equal((await mark(ai.token, 'check', 'done')).status, 400, '審查由平台判斷');
  assert.equal((await mark(ai.token, 'dev', 'skipped', '不用')).status, 400, '設定不能跳過');
  const marked = await mark(ai.token, 'dev', 'done');
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  w = marked.body;
  assert.equal(w.steps.find(s => s.stepId === 'dev').revision, 1);
  assert.deepEqual(w.next.map(x => [x.stepId, x.needsApproval, x.approval?.have, x.approval?.need]), [['commit', true, 0, 1]]);
  let gate = await mark(ai.token, 'commit', 'done');
  assert.deepEqual([gate.status, gate.body.error?.code], [409, 'APPROVAL_REQUIRED'], '要人同意的步驟：人數不夠不能標完成');
  gate = await mark(ai.token, 'push', 'done');
  assert.deepEqual([gate.status, gate.body.error?.code], [409, 'STEP_NOT_READY'], '前置步驟沒過不能標');
  const ask3 = await post(ai.token, `[需確認] 494 好了
請同意 commit：${A}`, { cardId: cid });
  await reply(owner.token, ask3, `[回覆] 同意 commit：${A}`);
  w = await flowOf();
  assert.deepEqual(w.next[0].approval.by.map(x => x.name), ['管理員'], '卡片的請示同意了就算進這一步');
  assert.equal((await mark(ai.token, 'commit', 'done')).status, 200);
  w = await flowOf();
  assert.deepEqual(w.next.map(x => x.stepId).sort(), ['check', 'ux'], '審查和 UX 同時進行');
  assert.equal((await mark(ai.token, 'ux', 'done')).status, 400, 'UX 驗收由平台判斷');
  assert.equal((await mark(ai.token, 'ux', 'skipped')).status, 400, '跳過要寫原因');
  assert.equal((await mark(ai.token, 'ux', 'skipped', '沒改畫面')).status, 200, '設了沒改畫面就跳過');
  w = await flowOf();
  assert.deepEqual(w.next.map(x => x.stepId), ['check']);
  assert.equal(w.steps.find(s => s.stepId === 'ux').reason, '沒改畫面');
  // 版本隔離與狀態轉換：push 是執行授權，只對這張卡最新一則請示的程式庫＋確切 SHA；跳過改完成也要過同意
  const hot = (await kit.call(ai.token, '/api/cards', 'POST', { project: pj, title: '494 版本隔離', type: '阻塞', blocker: '測試', requestId: 'c494h', ownerId: ai.id, status: '進行中' })).body;
  assert.ok(hot.cardId, JSON.stringify(hot));
  const hmark = (stepId, status, reason) => kit.call(ai.token, `/api/cards/${hot.cardId}/steps`, 'POST', { stepId, status, reason });
  const hflow = async () => (await kit.call(ai.token, '/api/cards/' + hot.cardId)).body.workflow;
  assert.equal((await hmark('hdev', 'done')).status, 200);
  assert.equal((await hmark('hpush', 'skipped', '這次沒有要上線')).status, 200);
  gate = await hmark('hpush', 'done');
  assert.deepEqual([gate.status, gate.body.error?.code], [409, 'APPROVAL_REQUIRED'], '跳過改完成：照這一步的規則檢查同意');
  const askX = await post(ai.token, `[需確認] 請同意 push\n請同意 push：${A}（Demo）`, { cardId: hot.cardId });
  await reply(owner.token, askX, `[回覆] 同意 push：${A}（Demo）`);
  let hstep = (await hflow()).steps.find(s => s.stepId === 'hpush');
  const askY = await post(ai.token, `[需確認] 請同意 push\n請同意 push：${C}（Demo）`, { cardId: hot.cardId });
  gate = await hmark('hpush', 'done');
  assert.deepEqual([gate.status, gate.body.error?.code], [409, 'APPROVAL_REQUIRED'], '換了 SHA：舊 SHA 的同意不算');
  assert.match(gate.body.error.message, /目前 0 位/);
  await reply(other.token, askY, `[回覆] 同意 push：${C}（Demo）`);
  assert.equal((await hmark('hpush', 'done')).status, 200, '新 SHA 有人同意後才能標完成');
  hstep = (await hflow()).steps.find(s => s.stepId === 'hpush');
  assert.equal(hstep.status, 'done');
  // 4. 改流程（revision 2）：已過的步驟不重來
  const cur = (await kit.call(owner.token, wf)).body;
  assert.equal((await kit.call(owner.token, wf, 'PUT', { mode: 'configured', baseRevision: cur.revision, flows: cur.flows.map(f => ({ ...f, name: '交付 v2' })), repositories: [] })).status, 200);
  w = await flowOf();
  assert.equal(w.revision, 2);
  assert.deepEqual(w.steps.filter(s => s.status === 'done' || s.status === 'skipped').map(s => [s.stepId, s.revision]), [['dev', 1], ['commit', 1], ['ux', 1]]);
  // 畫面：請示下方顯示伺服器算的「已同意 2／2」；按鈕列出動作＋庫＋SHA 前 7 碼；卡片有流程進度條與下一步
  const ask4 = await post(ai.token, `[需確認] 請同意部署\n請同意部署：${C}（Demo）`, { replyFrom: [ownerId] });
  const ask5 = await post(ai.token, `[需確認] 請同意正式庫遷移\n請同意正式庫遷移：${C}（Demo）`, { replyFrom: [ownerId] });
  const r5 = await reply(owner.token, ask5, '[回覆] 同意照辦');
  const { login, js } = await kit.browser(1280, 900);
  {
    await login(owner.token, '/p/main/messages');
    await until(() => js(`!!document.querySelector('[data-approvals]')`), 15000, '同意進度');
    assert.match(await js(`[...document.querySelectorAll('[data-approvals]')].map(x => x.innerText).join('|')`), /push Demo bbbbbbb：已同意 2／2 ✓/);
    await until(() => js(`[...document.querySelectorAll('button')].some(b => b.innerText.includes('同意部署 Demo ccccccc'))`), 15000, '同意按鈕帶庫名');
    await js(`[...document.querySelectorAll('button')].find(b => b.innerText.includes('同意部署 Demo ccccccc')).click(); true`);
    await until(() => js(`[...document.querySelectorAll('[data-approvals]')].some(x => x.innerText.includes('部署 Demo ccccccc：已同意 1／1'))`), 15000, '按同意後不用重新整理就看到已同意 1／1');
    // 打字「同意照辦」沒算進遷移：提示只出現一次、在按鈕下面、對到那則回覆；那則已回覆框改黃、寫「還沒算同意」；按了按鈕才算數
    const m5 = `document.getElementById('msg-${ask5.messageId}')`;
    await until(() => js(`!!${m5}?.querySelector('[data-typed-ok]')`), 15000, '打字同意照辦的提示');
    assert.equal(await js(`${m5}.querySelectorAll('[data-typed-ok]').length`), 1, '提示只出現一次');
    assert.equal(await js(`${m5}.querySelector('[data-typed-ok]').dataset.typedOk`), r5.messageId, '提示對到那則回覆');
    assert.match(await js(`${m5}.querySelector('[data-typed-ok]').innerText`), /打字的「同意照辦」不算同意/);
    assert.ok(await js(`(() => { const b = [...${m5}.querySelectorAll('button')].find(b => b.innerText.includes('同意正式庫遷移 Demo ccccccc')); const h = ${m5}.querySelector('[data-typed-ok]'); return !!b && !!(b.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING); })()`), '提示在按鈕下面');
    assert.ok(await js(`${m5}.querySelector('[data-answer-of="${r5.messageId}"]').classList.contains('not-counted')`), '那則已回覆框改黃');
    assert.match(await js(`${m5}.querySelector('[data-answer-of="${r5.messageId}"]').innerText`), /已回覆（還沒算同意）/);
    await js(`[...${m5}.querySelectorAll('button')].find(b => b.innerText.includes('同意正式庫遷移 Demo ccccccc')).click(); true`);
    await until(() => js(`${m5}.innerText.includes('正式庫遷移 Demo ccccccc：已同意 1／1') && !${m5}.querySelector('[data-typed-ok]') && !${m5}.querySelector('.not-counted')`), 15000, '按了按鈕才算數、提示消失、框變回綠色');
    await login(owner.token, '/p/main/work');
    await until(() => js(`!!document.querySelector('[data-card="${cid}"]')`), 15000, '工作頁卡片');
    await js(`document.querySelector('[data-card="${cid}"]').click(); true`);
    await until(() => js("!!document.querySelector('#card-drawer [data-flow]')"), 8000, '流程進度條');
    const bar = await js("document.querySelector('#card-drawer [data-flow]').innerText");
    assert.match(bar, /交付 v2/);
    const activeReview = '#card-drawer [data-flow-stepbox="check"]';
    await until(() => js(`!!document.querySelector('${activeReview}')`), 8000, '進行中的審查');
    assert.match(await js(`document.querySelector('${activeReview}').innerText`), /審查[\s\S]*等 設計/, '負責角色換成擔任的人');
    assert.equal(await js("document.querySelectorAll('#card-drawer .flow-step.done').length"), 2);
    assert.equal(await js("document.querySelectorAll('#card-drawer .flow-step.skipped').length"), 1);
    // 英文介面：同意進度、按鈕、進度條都有英文；步驟名稱、人名照原文
    await js("localStorage.setItem('aigile-lang', 'en'); true");
    await login(owner.token, '/p/main/messages');
    await until(() => js(`!!document.querySelector('[data-approvals]')`), 15000, 'Approval progress');
    assert.match(await js(`[...document.querySelectorAll('[data-approvals]')].map(x => x.innerText).join('|')`), /push Demo bbbbbbb: Approved 2\/2 ✓/);
    await until(() => js(`[...document.querySelectorAll('button')].some(b => b.innerText.includes('Approve deploy Demo ccccccc'))`), 15000, 'Approve button with repository');
    await login(owner.token, '/p/main/work');
    await until(() => js(`!!document.querySelector('[data-card="${cid}"]')`), 15000, 'Work card');
    await js(`document.querySelector('[data-card="${cid}"]').click(); true`);
    await until(() => js("!!document.querySelector('#card-drawer [data-flow]')"), 8000, 'Workflow bar');
    const barEn = await js("document.querySelector('#card-drawer [data-flow]').innerText");
    assert.match(barEn, /Workflow\s+交付 v2/);
    await until(() => js(`!!document.querySelector('${activeReview}')`), 8000, 'Current review');
    assert.match(await js(`document.querySelector('${activeReview}').innerText`), /審查[\s\S]*Waiting for 設計/);
    await js("localStorage.removeItem('aigile-lang'); true");
  }
  void ask4;
  // 唯讀：設計變唯讀後，他先前的同意不再算數，也不能標自己負責的步驟
  assert.equal((await kit.call(owner.token, '/api/members/matrix', 'PUT', { changes: [{ id: otherId, readOnlyIn: [pj] }] })).status, 200);
  ap = (await read(ask2.messageId)).approvals[0];
  assert.deepEqual([ap.have, ap.need, ap.notCounted?.map(x => x.name)], [1, 2, ['設計']], '失去資格的人重新計算時不算：' + JSON.stringify(ap));
  gate = await mark(other.token, 'ux', 'skipped', '沒改畫面');
  assert.deepEqual([gate.status, gate.body.error?.code], [403, 'READ_ONLY'], JSON.stringify(gate.body));
  assert.equal((await kit.call(owner.token, '/api/members/matrix', 'PUT', { changes: [{ id: otherId, readOnlyIn: [] }] })).status, 200);
  // 改流程拿掉 UX 驗收：先前「已跳過」的紀錄照樣列在 removed，不會整格不見
  const cur3 = (await kit.call(owner.token, wf)).body;
  const dropUx = list => list.filter(s => s.id !== 'ux').map(s => s.id === 'push' ? { ...s, dependsOn: ['check'] } : s);
  assert.equal((await kit.call(owner.token, wf, 'PUT', { mode: 'configured', baseRevision: cur3.revision, flows: cur3.flows.map(f => ({ ...f, steps: dropUx(f.steps) })), repositories: [] })).status, 200);
  w = await flowOf();
  assert.ok(!w.steps.some(s => s.stepId === 'ux'));
  assert.deepEqual(w.removed.map(s => [s.stepId, s.name, s.status, s.reason]), [['ux', 'UX 驗收', 'skipped', '沒改畫面']]);
  // 5. 沒套到流程的卡
  const note = (await kit.call(ai.token, '/api/cards', 'POST', { project: pj, title: '決策卡', type: '決策', question: 'q', options: ['a', 'b'], requestId: 'c494b' })).body;
  const other2 = await kit.call(owner.token, wf, 'PUT', { mode: 'configured', baseRevision: cur3.revision + 1, flows: [{ id: 'main', name: '交付', cardTypes: ['工作'], isDefault: false, emergency: false, steps: dropUx(steps) }], repositories: [] });
  assert.equal(other2.status, 200, JSON.stringify(other2.body));
  assert.match((await kit.call(ai.token, '/api/cards/' + note.cardId)).body.workflow.note, /沒套流程/);
  console.log('project-approvals-test：全部通過');
} finally {
  await kit.stop();
}
