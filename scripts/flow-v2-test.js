// 流程設定新版（version 2，試做分支）
// 1. 開關關著：存得了新版步驟，但卡片、流程跟現在一樣（不出新欄位、不鎖版本、新 API 回 FLOW_V2_OFF）；只有專案負責人能開關
// 2. 驗證與流程體檢：when／條件格式、要人點頭只能選人或角色、退回目標要在流程裡；體檢回白話 warnings 不擋存檔
// 3. LAB-9：8/9 → QA 寫原因退件 → 新版 9/9 → 核准；卡上查得到誰、依哪份、哪版；AI 不能點頭
// 4. 退回超過上限 → 升級；AI 不能處理、負責人放行
// 5. when 不走的系統步驟記 notRun，但要人同意照擋；卡片大小往小改只有負責人
// 6. 換流程版本、複製成新版；關掉開關 → 照舊版走並記卡上
// 7. 審查退件算退回次數：計次、退回、舊的審查作廢重送、超過上限升級、放行後不再擋
// 8. 逾時提醒：到時通知、最多 3 次、再沒動標紅進「要你處理」、有動靜就重算；沒設或關著都不動
// 10. 輪到某人點頭就通知他：一輪一次、退回重簽再通知、第一步就是點頭也通知、全部要簽一人一則
// 9. MCP：開了新版才多兩個步驟工具；回報、審查可以，點頭回 HUMAN_ONLY
// 用法：node scripts/flow-v2-test.js
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { startKit, until } from './browser-kit.js';
import { stepTimeout } from '../src/flow/state/flow-progress.ts';
import { MCP_TOOLS } from '../src/mcp/mcp.ts';
import { listeningAt } from './test-process.js';

const SHA_A = 'a'.repeat(40), SHA_B = 'b'.repeat(40);
const kit = await startKit('workflow');
try {
  const join = async (name, role) => (await kit.call(null, '/api/join', 'POST', { name, role })).body;
  const owner = await join('管理員', 'PO');
  const ownerId = owner.participant.participantId;
  const qa = await join('品管', 'QA');
  const qaId = qa.participant.participantId;
  const pj = (await kit.call(owner.token, '/api/projects')).body.items[0].id;
  const P = encodeURIComponent(pj), wf = `/api/projects/${P}/workflow`;
  assert.equal((await kit.call(owner.token, `/api/participants/${qaId}/projects`, 'PUT', { projects: [pj] })).status, 200, 'QA 加進專案');
  const setRole = await kit.call(owner.token, `/api/participants/${qaId}/project-roles`, 'PUT', { roles: { [pj]: 'QA' } });
  assert.equal(setRole.status, 200, '人類的專案角色設成 QA ' + JSON.stringify(setRole.body));
  const mkAi = async (name, roleKey) => {
    const r = await kit.call(owner.token, '/api/my-ais', 'POST', { name, projects: [pj], roleKey, role: roleKey, duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { id: r.body.participantId, token: await kit.aiToken(r.body.participantId) };
  };
  const pg = await mkAi('PG一號', 'PG'), qaAi = await mkAi('QA一號', 'QA');
  const ok = (r, msg) => { assert.equal(r.status, 200, (msg || '') + ' ' + JSON.stringify(r.body)); return r.body; };
  const code = (r, status, err, msg) => { assert.equal(r.status, status, (msg || '') + ' ' + JSON.stringify(r.body)); if (err) assert.equal(r.body.error?.code, err, msg); return r.body; };
  const base = { skipWhen: 'never', approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] } };
  const old = (id, name, action, completion, deps, extra = {}) => ({ ...base, id, name, action, assignee: { kind: 'role', id: 'PG' }, completion, dependsOn: deps, ...extra });
  const rev = async () => (await kit.call(owner.token, wf)).body.revision;
  const put = async (steps, extra = {}) => kit.call(owner.token, wf, 'PUT', { mode: 'configured', baseRevision: await rev(), repositories: [], flows: [{ id: 'main', name: '交付', cardTypes: [], isDefault: true, emergency: false, steps }], ...extra });
  let n = 0;
  const newCard = async title => (await kit.call(pg.token, '/api/cards', 'POST', { project: pj, title, requestId: 'p550-' + (++n), ownerId: pg.id, status: '進行中' })).body.cardId;
  const wfOf = async (cardId, token = owner.token) => (await kit.call(token, `/api/cards/${cardId}`)).body.workflow;
  const logHas = text => kit.get('SELECT COUNT(*) AS n FROM card_log WHERE text LIKE ?', `%${text}%`).n > 0;
  const st = (w, id) => w.steps.find(s => s.stepId === id);
  const toggle = (on, token = owner.token) => kit.call(token, `/api/projects/${P}/flow-v2`, 'PUT', { on });

  // ---- 1. 開關關著跟現在一樣 ----
  const oldFlow = [old('dev', '開發', 'develop', 'manual', []), old('commit', '提交', 'commit', 'shaReported', ['dev'], { approval: { ...base.approval, required: true } })];
  ok(await put(oldFlow));
  assert.equal((await kit.call(owner.token, wf)).body.flowV2, false, '預設關');
  const c0 = await newCard('舊流程的卡');
  const before0 = await wfOf(c0);
  code(await toggle(true, pg.token), 403, 'FORBIDDEN', 'AI 不能開關');
  code(await toggle(true, qa.token), 403, 'FORBIDDEN', '不是專案負責人不能開關');
  ok(await toggle(true));
  assert.deepEqual(await wfOf(c0), before0, '流程沒有新版步驟：開關打開也一樣');
  ok(await toggle(false));
  assert.deepEqual(await wfOf(c0), before0, '關回來也一樣');
  assert.equal(kit.get('SELECT COUNT(*) n FROM card_flows').n, 0, '沒有新版步驟不鎖版本');

  // 新版流程：開發（交 SHA＋測試報告）→ 提交（只有小改才走，要人同意）→ QA 驗收（開始前要有 SHA＋測試；QA 角色點頭，退回上一步最多 2 次）
  const v2 = (id, name, action, deps, extra) => ({ ...base, id, name, action, assignee: { kind: 'role', id: extra.role || 'PG' }, dependsOn: deps, version: 2, ...extra, role: undefined });
  const dev = v2('dev', '開發', 'develop', [], { conditions: { pass: [{ id: 'c1', type: 'check', items: [{ key: 'sha' }, { key: 'tests', label: '測試報告與受測版本' }] }] } });
  const commit = v2('commit', '提交', 'commit', ['dev'], { when: 'minor', approval: { ...base.approval, required: true } });
  const qaStep = v2('qa', 'QA 驗收', 'custom', ['commit'], { role: 'QA', conditions: {
    before: [{ id: 'in', type: 'require', items: [{ key: 'sha' }, { key: 'tests' }] }],
    pass: [{ id: 'a1', type: 'approve', who: [{ kind: 'role', id: 'QA' }], back: { to: 'prev', max: 2 } }] } });

  // ---- 2. 驗證與體檢 ----
  code(await put([{ ...dev, when: 'sometimes' }, commit, qaStep]), 400, null, 'when 只能是 always／major／minor／db');
  code(await put([dev, commit, { ...qaStep, conditions: { pass: [{ id: 'a1', type: 'approve', who: [{ kind: 'person', id: qaAi.id }] }] } }]), 400, null, '要人點頭不能選 AI');
  code(await put([dev, commit, { ...qaStep, conditions: { pass: [{ id: 'a1', type: 'approve', who: [{ kind: 'role', id: 'QA' }], back: { to: 'nope' } }] } }]), 400, null, '退回目標要在流程裡');
  code(await put([{ ...dev, conditions: { pass: [{ id: 'c1', type: 'check', items: [{ key: 'written' }] }] } }, commit, qaStep]), 400, null, '自己寫的項目要有字');
  code(await put([{ ...dev, conditions: { pass: [{ id: 'c1', type: 'check', items: [{ key: 'sha' }] }, { id: 'c1', type: 'check', items: [{ key: 'tests' }] }] } }, commit, qaStep]), 400, null, '條件 id 不能重複');
  let saved = ok(await put([dev, commit, { ...qaStep, conditions: { ...qaStep.conditions, before: [{ id: 'in', type: 'require', items: [{ key: 'spec' }] }] } }]));
  assert.ok(saved.warnings.some(w => w.code === 'requireNoSource' && w.key === 'spec' && /規格文件/.test(w.message)), '體檢：規格文件沒人交 ' + JSON.stringify(saved.warnings));
  saved = ok(await put([dev, commit, qaStep]));
  assert.deepEqual(saved.warnings.map(x => x.code), ['backToConditional'], '只提醒：退回上一步是條件步驟（提交只有小改才走）');
  const savedDev = saved.flows[0].steps[0];
  assert.equal(savedDev.version, 2);
  assert.equal(savedDev.completion, 'manual', '舊欄位補預設');
  assert.equal(savedDev.when, 'always');
  assert.equal(saved.flows[0].steps[2].conditions.pass[0].mode, 'any');
  assert.ok(!saved.flows[0].steps[1].conditions.pass.some(c => c.type === 'protect'), '平台保護不存，由伺服器加');

  // 開關關著：存了新版也照舊
  const cOff = await newCard('關著的卡');
  const offWf = await wfOf(cOff);
  assert.ok(offWf.steps.every(s => s.conditions === undefined && s.version === undefined), '關著不出新欄位');
  assert.equal(offWf.flowV2, undefined);
  code(await kit.call(pg.token, `/api/cards/${cOff}/steps/dev/report`, 'POST', { conditionId: 'c1', items: [{ key: 'sha', value: SHA_A }] }), 409, 'FLOW_V2_OFF');
  code(await kit.call(owner.token, `/api/cards/${cOff}/size`, 'PUT', { size: 'major', touchesDb: true }), 409, 'FLOW_V2_OFF');
  ok(await kit.call(pg.token, `/api/cards/${cOff}/steps`, 'POST', { stepId: 'dev', status: 'done' }), '關著照舊可以直接標完成');
  assert.equal(kit.get('SELECT COUNT(*) n FROM card_flows').n, 0, '關著不鎖版本');

  // ---- 3. LAB-9 ----
  ok(await toggle(true));
  const card = await newCard('LAB-9');
  let w = await wfOf(card, pg.token);
  assert.equal(w.flowV2.revision, saved.revision, '開卡鎖版本');
  assert.equal(st(w, 'dev').status, 'ready');
  assert.equal(st(w, 'dev').phase, 'doing');
  assert.equal(st(w, 'commit').status, 'notRun', '大改不走「只有小改」的提交');
  assert.equal(st(w, 'qa').status, 'pending');
  assert.ok(w.next.find(x => x.stepId === 'dev').v2Note.includes('要交'), 'next 寫要交什麼');
  code(await kit.call(pg.token, `/api/cards/${card}/steps`, 'POST', { stepId: 'dev', status: 'done' }), 409, 'CONDITIONS_PENDING', '沒交齊不能標完成');
  code(await kit.call(pg.token, `/api/cards/${card}/steps/dev/report`, 'POST', { conditionId: 'c1', items: [{ key: 'sha', value: 'abc' }] }), 400, null, 'SHA 要 40 碼');
  code(await kit.call(qaAi.token, `/api/cards/${card}/steps/dev/report`, 'POST', { conditionId: 'c1', items: [{ key: 'sha', value: SHA_A }] }), 403, 'FORBIDDEN', '不是負責人不能回報');
  ok(await kit.call(pg.token, `/api/cards/${card}/steps/dev/report`, 'POST', { conditionId: 'c1', items: [{ key: 'sha', value: SHA_A }, { key: 'tests', value: '8/9 通過，受測 ' + SHA_A }] }));
  ok(await kit.call(pg.token, `/api/cards/${card}/steps`, 'POST', { stepId: 'dev', status: 'done' }));
  w = await wfOf(card, qa.token);
  assert.equal(st(w, 'dev').status, 'done');
  assert.equal(st(w, 'qa').phase, 'pass', '前面交了 SHA＋測試，QA 這關開始');
  assert.equal(st(w, 'qa').conditions.find(c => c.id === 'in').state, 'passed');
  const a1 = () => st(w, 'qa').conditions.find(c => c.id === 'a1');
  assert.equal(a1().canDecide, true, 'QA 能點頭');
  assert.equal((await wfOf(card, pg.token)).steps.find(s => s.stepId === 'qa').conditions.find(c => c.id === 'a1').canDecide, false, 'AI 看到不能點頭');
  code(await kit.call(qaAi.token, `/api/cards/${card}/steps/qa/decide`, 'POST', { conditionId: 'a1', result: 'approve' }), 403, 'HUMAN_ONLY', 'AI 就算是 QA 也不能點頭');
  code(await kit.call(owner.token, `/api/cards/${card}/steps/qa/decide`, 'POST', { conditionId: 'a1', result: 'approve' }), 403, 'NOT_APPROVER', '不是 QA 的人不能點頭');
  code(await kit.call(qa.token, `/api/cards/${card}/steps/qa/decide`, 'POST', { conditionId: 'a1', result: 'reject' }), 400, null, '退回要寫原因');
  w = ok(await kit.call(qa.token, `/api/cards/${card}/steps/qa/decide`, 'POST', { conditionId: 'a1', result: 'reject', reason: '8/9，登入逾時那條沒過' }));
  assert.equal(st(w, 'dev').status, 'ready', '退回開發');
  assert.equal(st(w, 'dev').conditions[0].state, 'missing', '之前交的作廢要重交');
  assert.ok(st(w, 'dev').history.some(h => h.ev === 'report' && h.void), '舊的回報留在 history');
  assert.equal(st(w, 'qa').status, 'pending');
  assert.equal(st(w, 'qa').backCount.a1, 1);
  assert.equal(a1().rejects[0].reason, '8/9，登入逾時那條沒過');
  assert.ok(kit.get("SELECT COUNT(*) n FROM messages WHERE text LIKE '%退回到「開發」%'").n >= 1, '通知卡片負責人');
  ok(await kit.call(pg.token, `/api/cards/${card}/steps/dev/report`, 'POST', { conditionId: 'c1', items: [{ key: 'sha', value: SHA_B }, { key: 'tests', value: '9/9 通過，受測 ' + SHA_B }] }));
  ok(await kit.call(pg.token, `/api/cards/${card}/steps`, 'POST', { stepId: 'dev', status: 'done' }));
  w = ok(await kit.call(qa.token, `/api/cards/${card}/steps/qa/decide`, 'POST', { conditionId: 'a1', result: 'approve' }));
  assert.equal(st(w, 'qa').status, 'done', '核准後 QA 這步完成 ' + JSON.stringify(st(w, 'qa')));
  assert.equal(a1().by[0].participantId, qaId, '查得到誰點頭');
  assert.equal(a1().rejects.length, 1, '退件紀錄留著');
  assert.equal(st(w, 'dev').conditions[0].reported.find(r => r.key === 'sha').value, SHA_B, '依哪份：新版 SHA');
  assert.equal(st(w, 'qa').flowRevision, saved.revision, '哪版');
  assert.ok(logHas('退回到「開發」（第 1 次）'), '卡片紀錄包含退回');
  assert.ok(logHas('點頭（a1）'), '卡片紀錄包含點頭');

  // ---- 4. 退回超過上限 → 升級 ----
  const card2 = await newCard('退好多次');
  const cycle = async () => {
    ok(await kit.call(pg.token, `/api/cards/${card2}/steps/dev/report`, 'POST', { conditionId: 'c1', items: [{ key: 'sha', value: SHA_A }, { key: 'tests', value: '1/9' }] }));
    ok(await kit.call(pg.token, `/api/cards/${card2}/steps`, 'POST', { stepId: 'dev', status: 'done' }));
    return ok(await kit.call(qa.token, `/api/cards/${card2}/steps/qa/decide`, 'POST', { conditionId: 'a1', result: 'reject', reason: '還是沒過' }));
  };
  await cycle(); await cycle();
  w = await cycle();
  const esc = st(w, 'qa').conditions.find(c => c.id === 'a1');
  assert.equal(esc.state, 'escalated', '第 3 次超過上限 2 次');
  assert.equal(st(w, 'dev').status, 'done', '升級時不再退');
  assert.ok(kit.get("SELECT COUNT(*) n FROM messages WHERE text LIKE '%退回超過上限%'").n >= 1, '通知升級的人');
  code(await kit.call(qa.token, `/api/cards/${card2}/steps/qa/decide`, 'POST', { conditionId: 'a1', result: 'approve' }), 409, 'CONDITION_NOT_READY', '升級中不能點頭');
  code(await kit.call(pg.token, `/api/cards/${card2}/steps/qa/escalation`, 'POST', { conditionId: 'a1', choice: 'release', reason: 'x' }), 403, 'FORBIDDEN', 'AI 不能處理升級');
  code(await kit.call(owner.token, `/api/cards/${card2}/steps/qa/escalation`, 'POST', { conditionId: 'a1', choice: 'release' }), 400, null, '放行要寫原因');
  w = ok(await kit.call(owner.token, `/api/cards/${card2}/steps/qa/escalation`, 'POST', { conditionId: 'a1', choice: 'release', reason: '已知問題另開卡' }));
  assert.equal(st(w, 'qa').conditions.find(c => c.id === 'a1').state, 'released');
  assert.equal(st(w, 'qa').status, 'done', '放行後完成');

  // ---- 5. notRun 的系統步驟照擋；卡片大小 ----
  const card3 = await newCard('小改');
  code(await kit.call(pg.token, `/api/cards/${card3}/steps`, 'POST', { stepId: 'commit', status: 'done', sha: SHA_A }), 409, 'APPROVAL_REQUIRED', 'notRun 不等於不用問人');
  code(await kit.call(pg.token, `/api/cards/${card3}/size`, 'PUT', { size: 'minor', touchesDb: false, reason: '只改字' }), 403, 'MANAGER_ONLY', 'AI 不能往小改');
  code(await kit.call(owner.token, `/api/cards/${card3}/size`, 'PUT', { size: 'minor', touchesDb: false }), 400, null, '往小改要寫原因');
  w = ok(await kit.call(owner.token, `/api/cards/${card3}/size`, 'PUT', { size: 'minor', touchesDb: false, reason: '只改字' }));
  assert.equal(st(w, 'commit').status, 'pending', '小改要走提交');
  assert.equal(st(w, 'commit').conditions.at(-1).type, 'protect', '提交最後一關是平台保護');
  assert.equal(w.flowV2.size.size, 'minor');
  ok(await kit.call(pg.token, `/api/cards/${card3}/size`, 'PUT', { size: 'major', touchesDb: true }), '往大改誰都可以');

  // ---- 6. 換版本、複製成新版、關掉開關 ----
  code(await kit.call(pg.token, `/api/cards/${card3}/flow-version`, 'POST', { revision: saved.revision }), 403, 'FORBIDDEN', '只有專案負責人能換版本');
  code(await kit.call(owner.token, `/api/cards/${card3}/flow-version`, 'POST', { revision: saved.revision - 1 }), 409, 'REVISION_CONFLICT');
  w = ok(await kit.call(owner.token, `/api/cards/${card3}/flow-version`, 'POST', { revision: saved.revision, fromStepId: 'dev' }));
  assert.equal(w.flowV2.fromStepId, 'dev');
  const copy = ok(await kit.call(owner.token, `${wf}/copy-v2`, 'POST', { flowId: 'main' }));
  assert.equal(copy.flow.name, '交付（新版）');
  assert.equal(copy.flow.isDefault, false);
  assert.ok(copy.flow.steps.every(s => s.version === 2));
  // 專案負責人（kind: lead）當點頭的人：算專案負責人裡的人類
  const leadQa = { ...qaStep, conditions: { pass: [{ id: 'a1', type: 'approve', who: [{ kind: 'lead' }], back: { to: 'prev', max: 2, escalate: { kind: 'lead' } } }] } };
  const savedLead = ok(await put([dev, commit, leadQa]));
  assert.deepEqual(savedLead.flows[0].steps[2].conditions.pass[0].who, [{ kind: 'lead' }]);
  const card4 = await newCard('負責人點頭');
  // BM3C 抓到的：後面只有「要人點頭」的步驟，前面還沒做完不能先簽（沒有開始前要有也一樣）
  w = await wfOf(card4);
  assert.equal(st(w, 'qa').status, 'pending', '前面沒做完：QA 不提早變等關卡');
  assert.equal(st(w, 'qa').conditions.find(c => c.id === 'a1').canDecide, false, '前面沒做完不能點頭');
  code(await kit.call(owner.token, `/api/cards/${card4}/steps/qa/decide`, 'POST', { conditionId: 'a1', result: 'approve' }), 409, 'CONDITION_NOT_READY', '伺服器也擋');
  ok(await kit.call(pg.token, `/api/cards/${card4}/steps/dev/report`, 'POST', { conditionId: 'c1', items: [{ key: 'sha', value: SHA_A }, { key: 'tests', value: '9/9' }] }));
  ok(await kit.call(pg.token, `/api/cards/${card4}/steps`, 'POST', { stepId: 'dev', status: 'done' }));
  code(await kit.call(qa.token, `/api/cards/${card4}/steps/qa/decide`, 'POST', { conditionId: 'a1', result: 'approve' }), 403, 'NOT_APPROVER', 'QA 不是專案負責人');
  w = ok(await kit.call(owner.token, `/api/cards/${card4}/steps/qa/decide`, 'POST', { conditionId: 'a1', result: 'approve' }));
  assert.equal(st(w, 'qa').status, 'done', '專案負責人點頭');

  // ---- 7. 審查退件算退回次數 ----
  const rvDev = v2('dev', '開發', 'develop', [], { conditions: { pass: [{ id: 'c1', type: 'check', items: [{ key: 'sha' }] }] } });
  const rvStep = v2('rv', '審查', 'custom', ['dev'], { conditions: { pass: [{ id: 'r1', type: 'review', who: 'any', need: 1, differ: 'any', skipWhen: 'never', back: { to: 'prev', max: 1 } }] } });
  const endStep = v2('end', '收尾', 'custom', ['rv'], { conditions: { pass: [{ id: 'a1', type: 'approve', who: [{ kind: 'lead' }], back: { to: 'dev', max: 2 } }] } });
  ok(await put([rvDev, rvStep, endStep]));
  const card5 = await newCard('審查退件');
  const r1 = x => st(x, 'rv').conditions.find(c => c.id === 'r1');
  const SHA_C = 'c'.repeat(40), SHA_D = 'd'.repeat(40);
  const askReview = async (cardId, sha) => { const q = await kit.call(pg.token, `/api/cards/${cardId}/review-request`, 'POST', { version: sha, note: '改好了', reviewerId: qaAi.id }); assert.ok(q.status < 300, JSON.stringify(q.body)); };
  const redo = async sha => {
    ok(await kit.call(pg.token, `/api/cards/${card5}/steps/dev/report`, 'POST', { conditionId: 'c1', items: [{ key: 'sha', value: sha }] }));
    ok(await kit.call(pg.token, `/api/cards/${card5}/steps`, 'POST', { stepId: 'dev', status: 'done' }));
    ok(await kit.call(pg.token, `/api/cards/${card5}/steps`, 'POST', { stepId: 'rv', status: 'done' }));
  };
  const answer = (sha, result) => kit.call(qaAi.token, `/api/cards/${card5}/review`, 'POST', { version: sha, result, comment: result === 'pass' ? '可以' : '錯誤訊息沒寫' });
  await redo(SHA_A);
  await askReview(card5, SHA_A);
  ok(await answer(SHA_A, 'changes'));
  w = await wfOf(card5);
  assert.equal(st(w, 'dev').status, 'ready', '審查退件：退回上一步 ' + JSON.stringify(st(w, 'dev')));
  assert.equal(st(w, 'dev').conditions[0].state, 'missing', '要重交');
  assert.equal(st(w, 'rv').backCount.r1, 1, '計 1 次');
  assert.equal(r1(w).rejects[0].reason, '錯誤訊息沒寫');
  assert.equal(r1(w).rejects[0].by.participantId, qaAi.id, '查得到誰退的');
  assert.match(kit.get("SELECT text t FROM messages WHERE text LIKE '%審查：要改%' ORDER BY seq DESC LIMIT 1").t, /流程退回到「開發」（第 1 次）/);
  await redo(SHA_B);
  await askReview(card5, SHA_B);
  assert.equal(r1(await wfOf(card5)).state, 'waiting', '重送後等新一輪');
  ok(await answer(SHA_B, 'pass'));
  assert.equal(st(await wfOf(card5), 'rv').status, 'done', '新一輪通過');
  // 後面的人退回到開發：審查通過也作廢，要重新送審
  w = ok(await kit.call(owner.token, `/api/cards/${card5}/steps/end/decide`, 'POST', { conditionId: 'a1', result: 'reject', reason: '文案不對' }));
  assert.equal(st(w, 'dev').status, 'ready');
  await redo(SHA_C);
  w = await wfOf(card5);
  assert.equal(r1(w).state, 'waiting', '退回前的審查不算數 ' + JSON.stringify(r1(w)));
  assert.equal(st(w, 'end').conditions.find(c => c.id === 'a1').canDecide, false, '沒重審不能往下點頭');
  await askReview(card5, SHA_C);
  ok(await answer(SHA_C, 'changes'));
  w = await wfOf(card5);
  assert.equal(r1(w).state, 'escalated', '第 2 次超過上限 1 次就升級');
  assert.equal(st(w, 'dev').status, 'done', '升級不再退');
  w = ok(await kit.call(owner.token, `/api/cards/${card5}/steps/rv/escalation`, 'POST', { conditionId: 'r1', choice: 'release', reason: '文案下一版改' }));
  assert.equal(r1(w).state, 'released');
  assert.equal(st(w, 'rv').status, 'done', '放行就過');
  // 放行之後再被退回：放行作廢
  w = ok(await kit.call(owner.token, `/api/cards/${card5}/steps/end/decide`, 'POST', { conditionId: 'a1', result: 'reject', reason: '再改' }));
  assert.notEqual(r1(w).state, 'released', '退回後放行作廢');

  // ---- 8. 逾時提醒 ----
  const slow = v2('dev', '開發', 'develop', [], { conditions: { pass: [{ id: 'c1', type: 'check', items: [{ key: 'sha' }] }], trouble: { timeout: { after: '1d', notify: { kind: 'person', id: qaId } } } } });
  ok(await put([slow, v2('end', '收尾', 'custom', ['dev'], {})]));
  const card6 = await newCard('沒動靜的卡');
  w = await wfOf(card6);
  assert.equal(st(w, 'dev').timeout.reminded, 0);
  assert.equal(st(w, 'dev').timeout.red, false);
  assert.equal(st(w, 'dev').timeout.remindNow, undefined, '排程用的欄位不出現在 API');
  assert.equal(st(w, 'end').timeout, undefined, '沒設逾時就沒有');
  // 別的步驟有沒附內容的退回、暫停、停掉：不算這一步有動靜，也不能出錯
  const began = '2026-01-01T00:00:00.000Z', quiet = ['reject', 'hold', 'stop'].map((ev, i) => ({ seq: i + 1, ev, step_id: 'end', value: null, at: '2026-01-01T12:00:00.000Z' }));
  const late = stepTimeout({ flow: { steps: [slow, { id: 'end' }], edges: [] }, step: slow, startAt: began, marks: [], events: quiet, now: Date.parse('2026-01-02T01:00:00Z') });
  assert.deepEqual([late.since, late.remindNow], [began, true]);
  const seq6 = kit.get("SELECT seq FROM cards WHERE title = '沒動靜的卡'").seq;
  const ago = hours => new Date(Date.now() - hours * 3600_000).toISOString();
  const age = hours => { // 把這張卡的時間整個往前推
    kit.sql('UPDATE card_flows SET at = ? WHERE card_seq = ?', ago(hours), seq6);
    kit.sql('UPDATE card_log SET at = ? WHERE card_seq = ?', ago(hours), seq6);
    kit.sql("UPDATE card_step_events SET at = ? WHERE card_seq = ? AND ev != 'timeout'", ago(hours), seq6);
  };
  const ageReminders = hours => kit.sql("UPDATE card_step_events SET at = ? WHERE card_seq = ? AND ev = 'timeout'", ago(hours), seq6);
  const reminders = () => kit.get("SELECT COUNT(*) n FROM card_step_events WHERE card_seq = ? AND ev = 'timeout'", seq6).n;
  const sweep = async () => { // 另開一份伺服器讀同一個庫：啟動時就跑一次排程
    const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '..', 'server.js')], { env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: path.join(kit.dir, 'data') }, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = ''; child.stdout.on('data', text => { out += text; });
    try {
      await until(() => listeningAt(out), 15000, '第二份伺服器');
      await new Promise(done => setTimeout(done, 1500));
    } finally { const gone = new Promise(done => child.once('exit', done)); child.kill(); await gone; }
  };
  await sweep();
  assert.equal(reminders(), 0, '還沒到時不提醒');
  age(25);
  await sweep();
  assert.equal(reminders(), 1, '到時提醒 1 次');
  const note = kit.get("SELECT text t, reply_from rf FROM messages WHERE text LIKE '%沒有動靜（第 1 次提醒%'");
  assert.match(note.t, /超過 1 天沒有動靜/);
  assert.equal(JSON.parse(note.rf)[0], qaId, '通知設定的人');
  await sweep();
  assert.equal(reminders(), 1, '同一段時間不重複提醒');
  age(100);
  for (const want of [2, 3, 3]) { ageReminders(25); await sweep(); assert.equal(reminders(), want, '每過同樣時間再提醒，最多 3 次'); }
  w = await wfOf(card6);
  assert.equal(st(w, 'dev').timeout.red, true, '3 次後再沒動標紅 ' + JSON.stringify(st(w, 'dev').timeout));
  assert.deepEqual(ok(await kit.call(qa.token, '/api/flow-v2/overdue')).items.map(x => [x.cardId, x.stepId]), [[card6, 'dev']], '掛在通知對象的「要你處理」');
  assert.equal(ok(await kit.call(owner.token, '/api/flow-v2/overdue')).items.length, 0, '別人的不出現');
  ok(await kit.call(pg.token, `/api/cards/${card6}/steps/dev/report`, 'POST', { conditionId: 'c1', items: [{ key: 'sha', value: SHA_A }] }));
  assert.equal(st(await wfOf(card6), 'dev').timeout.reminded, 0, '有動靜重新起算');
  assert.equal(ok(await kit.call(qa.token, '/api/flow-v2/overdue')).items.length, 0);

  // ---- 10. 輪到點頭就通知 ----
  const asks = (title, id) => kit.get("SELECT COUNT(*) n FROM messages m JOIN message_recipients r ON r.message_id = m.id WHERE m.text LIKE ? AND m.text LIKE '%輪到你點頭%' AND r.participant_id = ?", `%${title}%`, id).n;
  assert.equal(asks(card5, ownerId), 1, '審查通過那一刻輪到負責人就通知；自己放行的不通知自己');
  const qaAsk = v2('qa2', 'QA 簽', 'custom', ['dev'], { role: 'QA', conditions: { pass: [{ id: 'a1', type: 'approve', who: [{ kind: 'role', id: 'QA' }], back: { to: 'prev', max: 2 } }] } });
  ok(await put([rvDev, qaAsk]));
  const card9 = await newCard('通知點頭');
  const give = async sha => {
    ok(await kit.call(pg.token, `/api/cards/${card9}/steps/dev/report`, 'POST', { conditionId: 'c1', items: [{ key: 'sha', value: sha }] }));
    assert.equal(asks(card9, qaId), given, '還沒輪到不通知');
    ok(await kit.call(pg.token, `/api/cards/${card9}/steps`, 'POST', { stepId: 'dev', status: 'done' }));
  };
  let given = 0;
  await give(SHA_A);
  assert.equal(asks(card9, qaId), 1, '輪到 QA 就通知');
  assert.equal(asks(card9, qaAi.id), 0, 'AI 不能點頭，不通知');
  assert.equal(JSON.parse(kit.get("SELECT reply_from rf FROM messages WHERE text LIKE ? AND text LIKE '%輪到你點頭%'", `%${card9}%`).rf)[0], qaId, '標要他回覆');
  ok(await kit.call(owner.token, `/api/cards/${card9}/size`, 'PUT', { size: 'major', touchesDb: true }));
  assert.equal(asks(card9, qaId), 1, '同一輪不重複通知');
  ok(await kit.call(qa.token, `/api/cards/${card9}/steps/qa2/decide`, 'POST', { conditionId: 'a1', result: 'reject', reason: '再改' }));
  given = 1;
  await give(SHA_B);
  assert.equal(asks(card9, qaId), 2, '退回重簽是新的一輪，再通知一次');
  ok(await put([rvDev, { ...qaAsk, dependsOn: [], id: 'first', name: '先核准', conditions: { pass: [{ id: 'a1', type: 'approve', mode: 'all', who: [{ kind: 'role', id: 'QA' }, { kind: 'lead' }] }] } }]));
  const card10 = await newCard('第一步就點頭');
  await wfOf(card10, pg.token);
  await wfOf(card10, pg.token);
  assert.equal(asks(card10, qaId), 1, '第一步就是點頭：一開始就通知');
  assert.equal(asks(card10, ownerId), 1, '全部要簽：另一位也通知');
  assert.equal(kit.get("SELECT COUNT(*) n FROM messages WHERE text LIKE ? AND text LIKE '%輪到你點頭%'", `%${card10}%`).n, 2, '一人一則');

  // ---- 9. MCP ----
  const rpc = async (token, method, params = {}) => (await kit.call(token, '/api/mcp', 'POST', { jsonrpc: '2.0', id: 1, method, params })).body;
  const tool = async (token, name, args) => { const x = await rpc(token, 'tools/call', { name, arguments: args }); return { err: !!(x.error || x.result?.isError), text: x.result?.content?.[0]?.text || x.error?.message }; };
  const names = async t => (await rpc(t, 'tools/list')).result.tools.map(x => x.name);
  assert.deepEqual((await names(pg.token)).slice(-5), ['aigile_step_report', 'aigile_step_ask', 'aigile_step_done', 'aigile_step_assign', 'aigile_step_decide'], '開了新版多四個工具');
  const createdMcp = await tool(pg.token, 'aigile_card_create', { project: pj, title: 'MCP flow guide', requestId: 'mcp-flow-guide' });
  assert.ok(!createdMcp.err, createdMcp.text);
  assert.match(JSON.parse(createdMcp.text).flowText, /流程|輪到/);
  const retryMcp = await tool(pg.token, 'aigile_card_create', { project: pj, title: 'MCP flow guide', requestId: 'mcp-flow-guide' });
  assert.equal(JSON.parse(retryMcp.text).duplicate, true);
  assert.ok(JSON.parse(retryMcp.text).flowText);

  const card7 = await newCard('MCP 的卡');
  let t = await tool(pg.token, 'aigile_step_report', { cardId: card7, stepId: 'dev', conditionId: 'c1', items: [{ key: 'sha', value: SHA_A }] });
  assert.ok(!t.err, t.text);
  assert.equal(JSON.parse(t.text).state, 'passed');
  t = await tool(qaAi.token, 'aigile_step_decide', { cardId: card4, stepId: 'qa', conditionId: 'a1', result: 'approve' });
  assert.ok(t.err && /HUMAN_ONLY/.test(t.text), 'AI 用 MCP 也不能點頭 ' + t.text);
  ok(await put([rvDev, { ...rvStep, id: 'rv2' }, v2('lead2', '負責人簽', 'custom', ['rv2'], { conditions: { pass: [{ id: 'a1', type: 'approve', who: [{ kind: 'lead' }] }] } })])); // 拿掉過的步驟 id 不能再用
  const card8 = await newCard('MCP 審查');
  await askReview(card8, SHA_D);
  await wfOf(card8);
  t = await tool(qaAi.token, 'aigile_step_decide', { cardId: card8, stepId: 'rv2', conditionId: 'r1', result: 'approve' });
  assert.ok(t.err && /version/.test(t.text), '審查要帶版本 ' + t.text);
  t = await tool(qaAi.token, 'aigile_step_decide', { cardId: card8, stepId: 'rv2', conditionId: 'r1', result: 'approve', version: SHA_D });
  assert.ok(!t.err, t.text);

  // 審過了、步驟都標完成 → 輪到負責人
  ok(await kit.call(pg.token, `/api/cards/${card8}/steps/dev/report`, 'POST', { conditionId: 'c1', items: [{ key: 'sha', value: SHA_D }] }));
  ok(await kit.call(pg.token, `/api/cards/${card8}/steps`, 'POST', { stepId: 'dev', status: 'done' }));
  ok(await kit.call(pg.token, `/api/cards/${card8}/steps`, 'POST', { stepId: 'rv2', status: 'done' }));
  assert.equal(asks(card8, ownerId), 1, '審查過了才輪到負責人');

  ok(await toggle(false));
  assert.deepEqual(await names(pg.token), MCP_TOOLS.map(x => x.name), '關著：工具清單跟以前一樣');
  t = await tool(pg.token, 'aigile_step_report', { cardId: card7, stepId: 'dev', conditionId: 'c1', items: [{ key: 'sha', value: SHA_A }] });
  assert.ok(t.err && /沒有這個工具/.test(t.text));
  age(100);
  kit.sql("DELETE FROM card_step_events WHERE card_seq = ? AND ev = 'timeout'", seq6);
  await sweep();
  assert.equal(reminders(), 0, '關著不提醒');
  assert.equal(ok(await kit.call(qa.token, '/api/flow-v2/overdue')).items.length, 0);
  w = await wfOf(card);
  assert.ok(w.steps.every(s => s.conditions === undefined), '關掉後照舊版走');
  assert.equal(w.flowV2, undefined);
  assert.ok(logHas('流程新版已關，改照舊版走'), '卡片紀錄包含流程切換');
  assert.ok(kit.get('SELECT COUNT(*) n FROM card_step_events').n > 0, '新表的紀錄保留');
  ok(await toggle(true));
  const pg2 = await mkAi('PG二號', 'PG');
  const simple1 = v2('pick-start', 'Start', 'custom', [], { assignee: { kind: 'person', id: pg.id } });
  const simple2 = v2('pick-next', 'Next', 'custom', ['pick-start'], {});
  ok(await put([simple1, simple2]));
  const pickCard = await newCard('MCP pick next');
  const selected = await tool(pg.token, 'aigile_step_done', { cardId: pickCard, stepId: 'pick-start', assigneeId: pg2.id });
  assert.ok(!selected.err, selected.text);
  assert.equal(st(await wfOf(pickCard), 'pick-next').doer.participantId, pg2.id);
  const invalidCard = await newCard('MCP invalid next');
  const invalidPick = await tool(pg.token, 'aigile_step_done', { cardId: invalidCard, stepId: 'pick-start', assigneeId: qaAi.id });
  assert.ok(invalidPick.err, invalidPick.text);



  const decStep = v2('mcp-decision', 'Decision', 'custom', [], {
    kind: 'decision', decision: { options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
      who: [{ kind: 'person', id: ownerId }], ai: { who: { kind: 'person', id: pg.id }, waitMin: 10 } },
  });
  const nextDecision = v2('decision-next', 'Implementation', 'custom', ['mcp-decision'], { via: { 'mcp-decision': ['yes'] } });
  ok(await put([decStep, nextDecision]));
  const decisionCard = await newCard('MCP decision assignment');
  const result = await tool(pg.token, 'aigile_step_decide', { cardId: decisionCard, stepId: 'mcp-decision', optionId: 'yes', reason: 'Choose yes', assigneeId: pg2.id });
  assert.ok(!result.err, result.text);
  assert.equal(st(await wfOf(decisionCard), 'decision-next').doer.participantId, pg2.id);
  const invalidDecision = await newCard('MCP decision invalid assignment');
  const rejected = await tool(pg.token, 'aigile_step_decide', { cardId: invalidDecision, stepId: 'mcp-decision', optionId: 'yes', reason: 'Choose yes', assigneeId: qaAi.id });
  assert.ok(rejected.err, rejected.text);

  console.log('flow v2 test passed');
} finally {
  await kit.stop();
}
