import { manualStatus } from './flow-status.ts';
// 流程新版的卡片 API：交東西、點頭／退回、超過上限、換流程版本、卡片大小
// 只有開關打開、卡片鎖了新版流程時才能用；開關關著回 409 FLOW_V2_OFF，舊的 API 照舊。
// 人寫的字（退回原因、回報內容）只當資料：存表、記卡片紀錄、放進通知，不組成給 AI 照做的指令。
import { registerFlowQa } from './flow-qa-cards.js';
import { JUDGE_WAIT_MS } from './flow-judge-calls.ts';
import { judgeVote } from './flow-judge.ts';
import { notReadyText } from './flow-guide.ts';
import { delegationPrincipals } from './flow-delegation.js';
const PROTECT_LABEL = { commit: 'commit', pushMain: 'push', deploy: '部署', migrate: '正式庫遷移' };
import { backTarget, DEFAULT_BACK } from './flow-back.ts';
import { choicesOf, deadOf, resetsOf, REMIND_MAX } from './flow-progress.ts';
import { countReportImages, isReportImage, MAX_REPORT_DOCS } from './flow-report-images.ts';
import { descendants, hasV2, isDecision, isV2, pathState, routeTo, runs } from './flow-rules.ts';
import { evalDecisionRules } from './flow-decision-rules.ts';
import { sheetOf } from './flow-sheet.ts';
import { dbAncestors } from './card-db.js';
import { skillUse, skillUseWrites } from './flow-skills.ts';

const SHA40 = /^[0-9a-f]{40}$/;
const PROTECT_ACTIONS = new Set(['commit', 'pushMain', 'migrate', 'deploy']);
const text = (v, max) => (typeof v === 'string' ? v.trim() : '').slice(0, max);
function ancestorsOf(flow, id) {
  const byId = new Map(flow.steps.map(s => [s.id, s])), seen = new Set(), stack = [...(byId.get(id)?.dependsOn || [])];
  while (stack.length) {
    const x = stack.pop();
    if (seen.has(x) || !byId.has(x)) continue;
    seen.add(x);
    stack.push(...(byId.get(x).dependsOn || []));
  }
  return seen;
}

export function registerFlowV2Cards({ route, orm, db, approvals, workflowRead, flowFor, except, v2On, v2Projects, ready, cardSeqByKey, cardKey, projectsOf, isManager, assertWritable, roIn, roleNamesIn, peopleMap, projectName, createMessage, checkDocs = async () => {}, ApiError, invalid, readJson, nowIso }) {
  const off = () => new ApiError(409, 'FLOW_V2_OFF', '這張卡沒用流程新版（開關關著，或流程沒有新版步驟）');
  async function cardOf(id, me) {
    const seq = await cardSeqByKey(id);
    const c = seq ? await db.get('SELECT * FROM cards WHERE seq = ?', seq) : null;
    if (!c || !projectsOf(me).includes(c.project)) throw new ApiError(404, 'NOT_FOUND', '找不到這張卡');
    return c;
  }
  async function stepOf(c, stepId, me, ctx) {
    const loaded = await approvals.loadFlow(c, ctx);
    if (!loaded.v2) throw off();
    const step = loaded.flow.steps.find(s => s.id === stepId);
    if (!step || !isV2(step)) throw invalid('stepId 不是這張卡流程裡的新版步驟；可用的見 GET /api/cards/:id 的 workflow.steps（version: 2）');
    await approvals.blocked(c); // 上游改版：先讓人選
    const now = await approvals.cardWorkflow(c, ctx, loaded, me, { stepsOnly: true });
    if (now.steps.some(s => s.stopped && s.stepId !== step.id)) throw new ApiError(409, 'CARD_STOPPED', '這張卡已整張停掉，要專案負責人處理'); // 好幾步同時走時，停掉是整張一起停
    return { loaded, step, cur: now.steps.find(s => s.stepId === step.id), steps: now.steps };
  }
  // 一個動作要寫好幾筆時，用下面兩個組成語句交給 db.batch 一次寫完，中途斷掉就整個沒寫
  const EVENT_COLS = 'INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at)';
  const eventStmt = (c, stepId, conditionId, ev, round, value, reason, byId, at = nowIso()) => [`${EVENT_COLS} VALUES (?,?,?,?,?,?,?,?,?)`, [c.seq, stepId, conditionId, ev, round, value, reason, byId, at]];
  const logArgs = (c, me, t, at = nowIso()) => [c.seq, at, me.id, me.kind === 'human' ? '網頁' : 'API', t.slice(0, 500)];
  const logStmt = (c, me, t) => ['INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', logArgs(c, me, t)];
  const log = (c, me, t) => { const [sql, args] = logStmt(c, me, t); return db.run(sql, ...args); };
  // 前一句是「沒人搶先才寫」時，後面的紀錄和事件只在那一筆真的寫進去才寫
  const WRITTEN_EV = 'WHERE EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND ev = ? AND by_id = ? AND at = ?)';
  const ifWritten = (args, c, stepId, ev, byId, at) => [`INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,? ${WRITTEN_EV}`, [...args, c.seq, stepId, ev, byId, at]];
  const approvalChoice = (cond, body) => body?.onBehalf ? cond.choices?.find(choice => choice.ownerId === body.onBehalf) : cond.choices?.[0];
  function approvalValue(choice, sha = null) {
    if (choice.ownerId === choice.actorId) return sha;
    return JSON.stringify({ onBehalf: choice.ownerId, ...(choice.delegationId ? { delegationId: choice.delegationId } : {}), ...(sha ? { sha } : {}) });
  }
  async function attribution(ctx, me, choice) {
    if (choice.ownerId === me.id) return '';
    const person = (await peopleMap(ctx)).get(choice.ownerId);
    const dates = choice.from && choice.until ? `，代理 ${choice.from}–${choice.until}` : '';
    return `（${me.name} 代 ${person?.name || choice.ownerId}${dates}）`;
  }
  async function managers(ctx, project) {
    const people = await peopleMap(ctx);
    const out = [];
    for (const p of people.values()) if (p.kind === 'human' && p.status === 'active' && projectsOf(p).includes(project) && !roIn(p, project) && await isManager(ctx, p, project)) out.push(p.id);
    return out;
  }
  async function whoIds(ctx, c, w) {
    if (!w || w.kind === 'lead') return managers(ctx, c.project);
    if (w.kind === 'person') return [w.id];
    const people = await peopleMap(ctx);
    return [...people.values()].filter(p => p.kind === 'human' && p.status === 'active' && projectsOf(p).includes(c.project) && !roIn(p, c.project) && roleNamesIn(p, c.project).includes(w.id)).map(p => p.id);
  }
  // 通知：失敗不影響已寫進表的結果（例如收件人不在專案）
  async function notify(ctx, me, c, ids, body, requestId, ask = true) {
    const to = [...new Set(ids)].filter(id => id && id !== me.id);
    if (!to.length) return;
    const send = () => createMessage(ctx, me, { project: c.project, text: body, recipientIds: to, replyFrom: ask ? [to[0]] : [], requestId }).catch(() => null);
    if (ctx?.deferNotification) ctx.deferNotification(send);
    else await send();
  }
  const key = c => cardKey(c);
  // 決策點選好了：還沒處理的「請你先建議／輪到你選／由你直接選」通知收掉，AI 不會在人選完後才被叫醒（只查這些人待處理的通知，走 recipient 索引）
  async function dropAsks(c, stepId, ids) {
    const to = [...new Set(ids.filter(Boolean))];
    if (!to.length) return;
    const pre = [`flowv2_ask_${c.seq}_${stepId}_`, `flowv2_aichoose_ask_${c.seq}_${stepId}_`];
    await db.run(`UPDATE notifications SET status = 'acked', acked_at = ? WHERE status = 'pending' AND recipient_id = ANY(?)
      AND message_id IN (SELECT id FROM messages WHERE id IN (SELECT message_id FROM notifications WHERE status = 'pending' AND recipient_id = ANY(?)) AND (substr(request_id, 1, ?) = ? OR substr(request_id, 1, ?) = ?))`,
    nowIso(), to, to, pre[0].length, pre[0], pre[1].length, pre[1]);
  }

  // 退回：寫一筆 back（range＝要作廢重來的步驟），叫醒卡片負責人
  async function applyBack(ctx, me, c, loaded, step, back, reason, round, skip = [], before = []) {
    const walks = runs(loaded.v2.size), dead = deadOf(loaded.flow, choicesOf(loaded.flow, loaded.v2.events), loaded.v2.size);
    const t = backTarget(loaded.flow, step.id, back, s => walks(s) && !dead.has(s.id));
    const name = id => loaded.flow.steps.find(s => s.id === id)?.name || id;
    const at = nowIso();
    const line = `流程「${name(step.id)}」退回到「${t.tos.map(name).join('、')}」${round ? `（第 ${round} 次）` : ''}${t.note ? '；' + t.note : ''}：${reason}`;
    await db.batch([...before,
      eventStmt(c, step.id, null, 'back', round || null, JSON.stringify({ to: t.to, ...(t.tos.length > 1 ? { tos: t.tos } : {}), range: t.range, from: step.id, ...(t.note ? { note: t.note } : {}) }), reason, me.id, at),
      logStmt(c, me, line)]);
    await notify(ctx, me, c, [c.owner_id].filter(id => !skip.includes(id)), `[通知] ${key(c)} ${line}\n要重做的步驟：${t.range.map(name).join('、')}；之前的點頭作廢、要重簽。`, 'flowv2_back_' + c.seq + '_' + step.id + '_' + Date.parse(at));
    return t;
  }
  // 退件或缺件退回：計次，超過上限就升級找人（不退）
  async function rejectAndBack(ctx, me, c, loaded, step, cond, reason, skip = []) {
    const back = { ...DEFAULT_BACK, ...(cond.back || {}) };
    const round = (cond.backCount || 0) + 1; // back.max 是 null＝不設上限
    const over = back.max !== null && back.max !== undefined && round > back.max, at = nowIso();
    const rejected = eventStmt(c, step.id, cond.id, 'reject', over ? null : round, null, reason, me.id, at); // 超過上限那次沒有退，不佔次數
    if (over) {
      await db.batch([rejected, eventStmt(c, step.id, cond.id, 'escalate', round, null, reason, me.id),
        logStmt(c, me, `流程「${step.name}」不同意，退回已到上限 ${back.max} 次，升級找人：${reason}`)]);
      await notify(ctx, me, c, await whoIds(ctx, c, back.escalate), `[需確認] ${key(c)}「${step.name}」退回超過上限（${back.max} 次），要你決定。\n選項：\n- 再給一次\n- 放行（寫原因）\n- 整張停掉`, 'flowv2_escalate_' + c.seq + '_' + step.id + '_' + cond.id + '_' + round);
      return { escalated: true, round };
    }
    return { escalated: false, round, back: await applyBack(ctx, me, c, loaded, step, back, reason, round, skip, [rejected]) };
  }

  // 輪到某人點頭就通知他：同一關、同一輪每人只通知一次（退回重簽算新的一輪）；自己動手的人不通知自己
  // 全部／N 位：一人一則；任一：一則、第一位要回覆，其他知會
  async function closeJudgeCalls(c, stepId, cond, reset) {
    const requests = (cond.judgeCalls || []).map(call => call.requestId ||
      `flowv2_ask_${c.seq}_${stepId}_${cond.id}_${reset}_${call.participantId}`.slice(0, 120));
    if (!requests.length) return;
    await db.run(`UPDATE notifications SET status = 'acked', acked_at = ? WHERE status = 'pending'
      AND message_id IN (SELECT id FROM messages WHERE request_id = ANY(?))`, nowIso(), requests);
  }

  async function dispatchJudge(c, loaded, s, cond, reset, me, ctx) {
    const { to, reason, after: prior } = cond.judgeNext;
    const at = nowIso(), requestId = `flowv2_judge_${c.seq}_${s.stepId}_${cond.id}_${reset}_${prior}`.slice(0, 120);
    const target = to ? [to] : await managers(ctx, c.project);
    const author = [me?.id, c.owner_id, ...loaded.people.keys()].map(id => loaded.people.get(id))
      .find(p => p?.status === 'active' && projectsOf(p).includes(c.project) && !roIn(p, c.project) && !target.includes(p.id));
    const old = cond.judgeAssignment?.previous?.who?.name, name = loaded.people.get(to)?.name;
    const why = { timeout: '30 分鐘未判', unavailable: '已不能接單', noOnline: '沒有在線的 AI', specifiedOffline: '指定範圍暫無 AI 在線' }[reason];
    const line = `流程「${s.name}」檢查項目（${cond.id}）${old ? `${old}${why || ''}，改請` : '請'}${name || '專案負責人'}${to ? '判' : '勾'}${!old && why ? `（${why}）` : ''}`;
    // 鎖住同一張卡，避免同時的請求和排程各叫一次。既有事件表就是這張卡的派工紀錄。
    const [, saved] = await db.batch([
      ['UPDATE card_flows SET revision = revision WHERE card_seq = ?', [c.seq]],
      [`INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ?
          AND ((ev = 'judgeDispatch' AND seq > ?) OR (ev = 'judge' AND seq > ?)))`,
      [c.seq, s.stepId, cond.id, 'judgeDispatch', null, JSON.stringify({ to, reason, requestId }), why || null, 'system', at, c.seq, s.stepId, cond.id, Math.max(prior, reset), reset]]
    ]);
    if (!saved) return false;
    await closeJudgeCalls(c, s.stepId, cond, reset);
    await db.run('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', c.seq, at, 'system', '系統', line);
    if (author) await notify(ctx, author, c, target, `[通知] ${key(c)} ${line}。\n${to ? `輪到你判檢查項目：用 aigile_step_decide 回報（conditionId=${cond.id}，理由必填）。` : '沒有別的 AI 可以判，請打開卡片勾選並寫原因。'}`, requestId);
    return true;
  }

  async function gates(c, loaded, steps, me, ctx, options) {
    if (manualStatus(loaded.v2.events)) return;
    if (!me) return;
    if ((loaded.v2?.events || []).filter(e => e.ev === 'pause' || e.ev === 'resume').at(-1)?.ev === 'pause') return;
    const resets = resetsOf(loaded.v2.events);
    // 輪到人選、輪到 AI 建議：一輪一次
    for (const s of steps) {
      const d = s.decision;
      if (!d?.open || d.chosen || s.status === 'notRun') continue;
      const seq = resets.seq.get(s.stepId) || 0, say = async (cid, ids, what) => {
        const fresh = [];
        for (const id of ids) {
          if (id === me.id) continue;
          const v = JSON.stringify({ to: id }), r = await db.run(`INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?
            WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'ask' AND value = ? AND seq > ?)`,
          c.seq, s.stepId, cid, 'ask', null, v, null, me.id, nowIso(), c.seq, s.stepId, cid, v, seq);
          if (r.changes) fresh.push(id);
        }
        await notify(ctx, me, c, fresh, `[通知] ${key(c)}「${s.name}」${what}`, `flowv2_ask_${c.seq}_${s.stepId}_${cid}_${seq}_${fresh.join('_')}`.slice(0, 120));
      };
      if (d.rules) { // 平台照規則選（有符合或預設答案＝直接選、不通知、往下走；都不符合交給人）
        const step = loaded.flow.steps.find(x => x.id === s.stepId);
        const atts = await db.all('SELECT d.ext FROM card_attachments a CROSS JOIN docs d WHERE d.id = a.doc_id AND a.card_seq = ? AND d.project = ? AND d.deleted_at IS NULL AND a.human_only = 0', c.seq, c.project);
        const people = await peopleMap(ctx), owner = c.owner_id ? people.get(c.owner_id) : null;
        const ownerRole = owner ? (roleNamesIn(owner, c.project)[0] || owner.role_key || '') : '';
        const res = evalDecisionRules({
          flow: loaded.flow, step, cardType: c.type, ownerRole,
          hasAttachments: atts.length > 0, hasImages: atts.some(x => ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(String(x.ext || '').toLowerCase())),
          marks: loaded.marks, events: loaded.v2.events, versions: loaded.v2.versions || [],
        });
        if (res && (res.matched || res.fallback?.kind === 'option')) {
          const at = nowIso(), last = loaded.v2.events.filter(e => e.step_id === s.stepId && ['choose', 'back'].includes(e.ev)).at(-1)?.seq || 0;
          const val = JSON.stringify({ optionId: res.optionId, label: res.label, rules: true, ruleIndex: res.index || 0, ruleReason: res.reason });
          const ins = await db.run(`INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?
            WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND ev IN ('choose', 'back') AND seq > ?)`,
          c.seq, s.stepId, null, 'choose', null, val, res.reason, 'system', at, c.seq, s.stepId, last);
          if (ins.changes) {
            await db.run('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', c.seq, at, 'system', '系統', `流程「${s.name}」平台照規則選「${res.label}」（${res.reason}${res.index ? `，第 ${res.index} 條` : ''}）`.slice(0, 500));
            return after(c, ctx, me, loaded, options);
          }
          continue;
        }
      }
      if (d.ai?.turn) { // 等 AI 直接選：記下開始等的時間（自己是那隻 AI 也記），叫醒它；人先不叫
        const id = d.ai.who.participantId, v = JSON.stringify({ to: id });
        const r = await db.run(`INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?
          WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = 'aichoose' AND ev = 'ask' AND seq > ?)`,
        c.seq, s.stepId, 'aichoose', 'ask', null, v, null, me.id, nowIso(), c.seq, s.stepId, seq);
        if (r.changes && id !== me.id) await notify(ctx, me, c, [id], `[通知] ${key(c)}「${s.name}」這個決策點設定由你直接選：用 aigile_card_get 看這張卡，再用 aigile_step_decide 回（optionId、reason 必填，300 字內），哪個答案都能選。不確定就不要選：帶 result=decline 與 reason 交給人。${d.ai.waitMin} 分鐘沒選會改請人選。`, `flowv2_aichoose_ask_${c.seq}_${s.stepId}_${seq}`);
        continue;
      }
      const pool = d.who.map(p => p.participantId);
      await say('choose', pool.length ? pool : await managers(ctx, c.project), d.rules?.unmatched ? '平台的規則都不符合，輪到你選：打開這張卡，在流程那一題選答案。' : d.ai?.handoff ? `AI 沒選（${({ none: '沒有可選的 AI', gone: 'AI 不在專案', token: 'AI 的登入碼過期', declined: 'AI 說不確定', late: d.ai.waitMin + ' 分鐘沒選' })[d.ai.handoff.why] || ''}），輪到你選：打開這張卡，在流程那一題選答案。` : '輪到你選：打開這張卡，在流程那一題選答案。');
      if (d.suggesters?.length && !d.suggestion) await say('suggest', d.suggesters, `請你先建議選哪個：用 aigile_card_get 看這張卡，再用 aigile_step_decide 回（optionId、理由必填），人按了才算。`);
    }
    let assigned = false;
    for (const s of steps) for (const x of s.conditions || []) {
      if (!['approve', 'judge', 'protect'].includes(x.type) || !x.open || (x.type === 'protect' && (!x.sha || x.held))) continue;
      if (x.type === 'judge' && x.judgeAssignment) {
        if (x.judgeNext && await dispatchJudge(c, loaded, s, x, resets.seq.get(s.stepId) || 0, me, ctx)) assigned = true;
        continue;
      }
      const pool = x.type === 'protect' ? [...new Set((x.delegates || []).map(item => item.actorId))]
        : x.type === 'approve' ? (x.pending || x.eligible).map(p => p.participantId) : x.turn === 'ai' ? x.judges.ai.slice(0, 1).map(p => p.participantId) // 多隻 AI 能判只叫一隻
        : x.turn === 'human' ? x.judges.human.map(p => p.participantId) : await managers(ctx, c.project);
      const seq = resets.seq.get(s.stepId) || 0, at = nowIso(), fresh = [];
      for (const id of pool) {
        if (id === me.id) continue;
        const r = await db.run(`INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?
          WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'ask' AND value = ? AND seq > ?)`,
        c.seq, s.stepId, x.id, 'ask', null, JSON.stringify({ to: id }), null, me.id, at, c.seq, s.stepId, x.id, JSON.stringify({ to: id }), seq);
        if (r.changes) fresh.push(id);
      }
      const what = x.type !== 'judge' ? '輪到你點頭：打開這張卡，在流程那一步按同意或退回。' : x.turn === 'ai' ? `輪到你判檢查項目：用 aigile_card_get 看這張卡，再用 aigile_step_decide 回（conditionId=${x.id}，理由必填）。` : x.turn === 'lead' ? '沒有別的 AI 可以判檢查項目，請你打開這張卡勾（要寫原因）。' : '輪到你勾檢查項目：打開這張卡，在流程那一步勾。';
      for (const ids of x.type === 'judge' || (x.mode === 'any' && !x.delegates?.length) ? (fresh.length ? [fresh] : []) : fresh.map(id => [id])) {
        const deputized = x.delegates?.find(item => ids.includes(item.actorId));
        const proxy = deputized ? `你代 ${loaded.people.get(deputized.ownerId)?.name || deputized.ownerId} 處理${x.type === 'protect' ? '平台保護' : '同意'}。` : '';
        await notify(ctx, me, c, ids, `[通知] ${key(c)}「${s.name}」${proxy}${what}`, `flowv2_ask_${c.seq}_${s.stepId}_${x.id}_${seq}_${ids.join('_')}`.slice(0, 120), !deputized?.delegationId);
      }
    }
    if (assigned) return after(c, ctx, me, loaded, options);
  }
  async function after(c, ctx, me, previous = null, options) {
    // 設定沿用同一次請求的快照，步驟、點頭與退回事件重新讀。
    const loaded = await approvals.loadFlow(c, ctx, previous);
    const w = await approvals.cardWorkflow(c, ctx, loaded, me, options);
    ctx?.mark?.('flow-refresh');
    const advanced = loaded.v2 && await gates(c, loaded, w.steps, me, ctx, options);
    await clearAsks(c, w.steps);
    ctx?.mark?.('flow-notices');
    return advanced || w;
  }
  // 自己動手之後，已經走過的步驟那幾則「輪到你做／輪到你選／請你點頭」從「要你處理」拿掉（只查自己待處理的通知）
  const likeEsc = t => String(t).replace(/[!%_]/g, m => '!' + m); // LIKE 用 ! 當跳脫字元
  async function clearApprovalAsks(c, stepId, conditionId, ids) {
    if (!ids.length) return;
    const pattern = `flowv2!_ask!_${c.seq}!_${likeEsc(stepId)}!_${likeEsc(conditionId)}!_%`;
    await db.run(`UPDATE notifications SET status = 'acked', acked_at = ? WHERE status = 'pending'
      AND recipient_id = ANY(?)
      AND message_id IN (SELECT id FROM messages WHERE request_id ILIKE ? ESCAPE '!')`, nowIso(), ids, pattern);
  }

  async function recordApproval(ctx, c, me, loaded, step, cond, choice, reason, sha = null) {
    const reset = resetsOf(loaded.v2.events).seq.get(step.id) || 0;
    const last = loaded.v2.events.at(-1)?.seq || 0;
    const principal = choice.ownerId, proxyMatch = `%"onBehalf":"${likeEsc(principal)}"%`;
    const shaMatch = sha ? `AND (v.value = ? OR v.value ILIKE ?) AND NOT EXISTS
      (SELECT 1 FROM card_step_events w WHERE w.card_seq = v.card_seq AND w.step_id = v.step_id AND w.condition_id = v.condition_id AND w.by_id = v.by_id AND w.ev = 'withdraw' AND w.seq > v.seq)` : '';
    const note = await attribution(ctx, me, choice), at = nowIso();
    const [saved] = await db.batch([[`${EVENT_COLS} SELECT ?,?,?,?,?,?,?,?,?
      WHERE NOT EXISTS (SELECT 1 FROM card_step_events v WHERE v.card_seq = ? AND v.step_id = ? AND v.condition_id = ? AND v.ev = 'approve' AND v.seq > ?
        AND ((v.by_id = ? AND COALESCE(v.value, '') NOT ILIKE '%"onBehalf":%') OR v.value ILIKE ? ESCAPE '!') ${shaMatch})
      AND NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND seq > ?
        AND (ev IN ('back', 'version', 'jump', 'pause') OR (step_id = ? AND condition_id = ? AND ev = 'transfer')))`,
    [c.seq, step.id, cond.id, 'approve', null, approvalValue(choice, sha), reason, me.id, at, c.seq, step.id, cond.id, reset, principal, proxyMatch,
      ...(sha ? [sha, `%"sha":"${sha}"%`] : []), c.seq, last, step.id, cond.id]],
    ifWritten(logArgs(c, me, sha ? `流程「${step.name}」同意 ${PROTECT_LABEL[step.action] || step.action} ${sha.slice(0, 7)}${note || '（卡片上按）'}` : `流程「${step.name}」點頭${note || `（${cond.id}）`}`), c, step.id, 'approve', me.id, at)]);
    if (!saved) throw new ApiError(409, 'APPROVAL_CHANGED', '剛剛有人處理這一票，請重新開卡確認');
    const actors = new Set([principal, me.id, ...(cond.delegates || []).filter(x => x.ownerId === principal).map(x => x.actorId)]);
    const pendingOther = new Set((cond.delegates || []).filter(x => x.ownerId !== principal).map(x => x.actorId));
    await clearApprovalAsks(c, step.id, cond.id, [...actors].filter(id => !pendingOther.has(id)));
  }
  // 步驟已經過了（完成、跳過、不走）或卡片結案，平台發給任何人的「輪到你做／請你判／請你點頭」都不用再回；不分是誰動手的
  async function clearAsks(c, steps) {
    const closed = ['已完成', '已取消', '已封存'].includes(c.status);
    const over = (steps || []).filter(s => closed || ['done', 'skipped', 'notRun'].includes(s.status)).map(s => s.stepId);
    if (!over.length) return;
    const pats = over.flatMap(id => [`flowdoer!_${c.seq}!_${likeEsc(id)}!_%`, `flowv2!_%!_${c.seq}!_${likeEsc(id)}!_%`]);
    await db.run(`UPDATE notifications SET status = 'acked', acked_at = ? WHERE id IN (SELECT n.id FROM notifications n JOIN messages m ON m.id = n.message_id
      WHERE n.status = 'pending' AND m.request_id ILIKE 'flow%' AND EXISTS (SELECT 1 FROM json_array_elements_text(?::json) AS p(value) WHERE m.request_id ILIKE p.value ESCAPE '!'))`, new Date().toISOString(), JSON.stringify(pats)).catch(e => console.error('clear flow asks failed:', e.message));
  }

  approvals.setV2Hooks({
    gates, after,
    // 標完成時缺件：back＝退回上一步（跟這一步的退回共用次數）；owner＝轉給專案負責人
    async onMissing(c, loaded, step, cur, cond, me, ctx) {
      const reason = `缺件：${cond.missing.join('、')}`;
      if (cond.onMissing === 'back') {
        const shared = (cur.conditions || []).find(x => ['judge', 'review', 'approve'].includes(x.type)) || { ...cond, back: DEFAULT_BACK, backCount: cur.backCount?.[cond.id] || 0 };
        const r = await rejectAndBack(ctx, me, c, loaded, step, shared, reason);
        return r.escalated ? '退回超過上限，已升級找人' : '已退回到「' + (loaded.flow.steps.find(s => s.id === r.back.to)?.name || r.back.to) + '」';
      }
      await log(c, me, `流程「${step.name}」${reason}，轉給專案負責人`);
      await notify(ctx, me, c, await managers(ctx, c.project), `[需確認] ${key(c)}「${step.name}」${reason}，要你處理。\n選項：\n- 補交後再標完成\n- 退回上一步\n- 先停下這張卡`, 'flowv2_missing_' + c.seq + '_' + step.id + '_' + cond.id + '_' + cond.missing.join('_'));
      return '已轉給專案負責人';
    },
  });

  // 交東西：做的人逐條回報（sha／tests／req／spec／link／written）；diff 由腳本上傳，不能手動回報
  route('POST', '/api/cards/:id/steps/:stepId/report', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    const { loaded, step, cur, steps } = await stepOf(c, params.stepId, me, ctx);
    const cond = (cur.conditions || []).find(x => x.id === body?.conditionId);
    const receipt = async at => skillUseWrites(orm, c, step, me, at,
      await skillUse(orm, c.project, step.skills, me, body.skills),
      loaded.v2.events, resetsOf(loaded.v2.events).seq.get(step.id) || 0);
    // 沒有「要交 版本」的保護步驟，版本直接交在平台保護上
    if (cond?.type === 'protect') {
      if (!cond.canReportSha) throw new ApiError(cur.status === 'pending' ? 409 : 403, cur.status === 'pending' ? 'STEP_NOT_READY' : 'FORBIDDEN', cur.status === 'pending' ? notReadyText(steps, step.id) : '現在不能在這裡交版本：只有做這一步的人能交，而且要在同意和標完成之前；步驟有「要交 版本」的交在那個條件');
      const item = Array.isArray(body.items) && body.items.length === 1 ? body.items[0] : null, value = String(item?.value || '').trim().toLowerCase();
      if (item?.key !== 'sha' || !SHA40.test(value)) throw invalid('平台保護只收一筆版本：items [{ key: "sha", value: 40 碼的 commit SHA }]');
      const at = nowIso();
      await db.batch([['INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)',
        [c.seq, step.id, 'sys', 'report', null, JSON.stringify({ ref: 'sha', key: 'sha', value }), null, me.id, at]], ...await receipt(at)]);
      await log(c, me, `流程「${step.name}」回報 sha ${value.slice(0, 7)}`);
      return after(c, ctx, me);
    }
    if (!cond || cond.type !== 'check') throw invalid('conditionId 要是這一步「做完要過」裡的交出檢查（type: check）');
    if (!cond.canReport && cur.status === 'pending') throw new ApiError(409, 'STEP_NOT_READY', notReadyText(steps, step.id)); // 還沒輪到不說成沒權限
    if (!cond.canReport) throw new ApiError(cur.phase === 'done' || cur.phase === 'pass' ? 409 : 403, cur.phase === 'done' || cur.phase === 'pass' ? 'STEP_CLOSED' : 'FORBIDDEN', cur.phase === 'done' || cur.phase === 'pass' ? '這一步已標完成，要改先退回' : '只有卡片負責人、這一步的負責人或專案負責人能回報');
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 20) throw invalid('items 要是 1～20 筆 { key, value }');
    const refs = new Map(cond.items.map(x => [x.ref, x]));
    // 每一項可以附專案文件區的檔（docIds，全部最多 4 個），下一步在卡上直接看到縮圖
    const docIds = [...new Set(body.items.flatMap(x => (x?.docIds === undefined ? [] : Array.isArray(x.docIds) ? x.docIds : [null])))];
    if (docIds.some(id => typeof id !== 'string' || !/^doc_[A-Za-z0-9_-]{1,64}$/.test(id))) throw invalid('docIds 要是專案文件區的 docId 陣列（doc_ 開頭）');
    if (docIds.length > MAX_REPORT_DOCS) throw invalid('附的文件全部最多 4 個');
    if (docIds.length) await checkDocs(me, docIds, c.project);
    const docMeta = new Map((docIds.length ? await db.all(`SELECT id, name, ext FROM docs WHERE id IN (${docIds.map(() => '?').join(',')})`, ...docIds) : []).map(d => [d.id, { docId: d.id, name: d.name, ext: d.ext }]));
    const rows = body.items.map(x => {
      const item = refs.get(x?.key);
      if (!item) throw invalid(`key 要是這個條件的項目：${[...refs.keys()].join('、')}`);
      if (item.key === 'diff') throw invalid('diff（程式比較）不用回報：在程式庫跑審查腳本 --upload-only，帶 cardId，版本要跟交的 SHA 一樣');
      let value = text(x.value, 500);
      const docs = [...new Set(Array.isArray(x.docIds) ? x.docIds : [])].map(id => docMeta.get(id)).filter(Boolean);
      if (docs.length && item.key === 'sha') throw invalid('sha 不能附文件');
      if (item.key === 'image') {
        const need = item.minImages ?? 1;
        const missing = Math.max(0, need - countReportImages(docs));
        if (missing || !docs.every(isReportImage)) {
          throw invalid(`圖片／截圖至少要 ${need} 張，目前還缺 ${missing} 張。只收本專案的 PNG 或 JPG；請先用 aigile_doc_upload 上傳，再帶 docIds，移除其他格式的文件。`);
        }
      }
      if (!value && !docs.length) throw invalid('value 要是 1～500 字（或帶 docIds 附文件）');
      if (item.key === 'sha') { value = value.toLowerCase(); if (!SHA40.test(value)) throw invalid('sha 要是 40 碼的 commit SHA'); }
      return { ref: item.ref, key: item.key, ...(item.key === 'written' ? { label: item.label } : {}), value, ...(docs.length ? { docs } : {}) };
    });
    const at = nowIso();
    await db.batch([...rows.map(r => ['INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)',
      [c.seq, step.id, cond.id, 'report', null, JSON.stringify(r), null, me.id, at]]), ...await receipt(at)]);
    await log(c, me, `流程「${step.name}」回報 ${rows.map(r => r.ref + (r.key === 'sha' ? ' ' + r.value.slice(0, 7) : '') + (r.docs ? `（附 ${r.docs.length} 個文件）` : '')).join('、')}`);
    return after(c, ctx, me);
  });

  // 點頭／退回：approve 只有人能按；review 照舊用審查 API
  route('POST', '/api/cards/:id/steps/:stepId/decide', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    const { loaded, step, cur } = await stepOf(c, params.stepId, me, ctx);
    ctx?.mark?.('flow-check');
    const cond = (cur.conditions || []).find(x => x.id === body?.conditionId);
    if (!cond || !['approve', 'review'].includes(cond.type)) throw invalid(cond?.type === 'judge' ? '檢查項目用 POST /api/cards/:id/steps/:stepId/judge' : 'conditionId 要是這一步的要人點頭（type: approve）');
    if (cond.type === 'review') throw invalid('審查照舊用審查 API 回覆（aigile_review）；這裡只處理要人點頭');
    if (me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '要人點頭只有人能按，AI 不能代按');
    await assertWritable(me, c.project);
    if (!['approve', 'reject'].includes(body.result)) throw invalid('result 只能是 approve 或 reject');
    const choice = approvalChoice(cond, body);
    if (!choice && body.result === 'approve' && cond.by.some(p => p.participantId === me.id && (!body.onBehalf || (p.onBehalf || me.id) === body.onBehalf))) return after(c, ctx, me, loaded);
    if (!choice) throw new ApiError(403, 'NOT_APPROVER', '你不在這一關能點頭的人裡，或這一票已按過');
    if (!cond.canDecide) throw new ApiError(409, 'CONDITION_NOT_READY', cond.state === 'escalated' ? '退回超過上限，等升級處理' : '還沒輪到這一關（前面的條件要先過、這一步要先標完成）');
    if (body.result === 'approve') {
      await recordApproval(ctx, c, me, loaded, step, cond, choice, text(body.reason, 500) || null);
    } else {
      const reason = text(body.reason, 500);
      if (!reason) throw invalid('退回一定要寫原因（reason）');
      const note = await attribution(ctx, me, choice);
      await rejectAndBack(ctx, me, c, loaded, step, cond, reason + note);
    }
    return after(c, ctx, me, loaded);
  });

  // 等同意的轉給別人（限人類、必填原因），轉一次只移動原本的一票。
  route('POST', '/api/cards/:id/steps/:stepId/transfer', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    if (me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '只有人能轉給別人同意');
    const { step, cur } = await stepOf(c, params.stepId, me, ctx);
    const cond = (cur.conditions || []).find(x => x.id === body?.conditionId);
    if (!cond) throw invalid('找不到這個同意條件');
    if (!['approve', 'protect'].includes(cond.type)) throw invalid('只能轉「要人同意」或平台保護的條件');
    const choice = approvalChoice(cond, body);
    if (!choice) throw new ApiError(403, 'NOT_APPROVER', '你不在這一關能點頭的人裡');
    if (!cond.open || cond.held) throw new ApiError(409, 'CONDITION_NOT_READY', '這一關現在不能轉交');
    const toId = String(body?.toId || '').trim();
    if (!toId || toId === me.id) throw invalid('請選擇另一位專案成員');
    const ppl = await peopleMap(ctx);
    const to = ppl.get(toId);
    if (!to || to.kind !== 'human' || to.status !== 'active' || !projectsOf(to).includes(c.project) || roIn(to, c.project)) throw invalid('只能轉給同專案內可操作的人類成員');
    const reason = text(body?.reason, 500);
    if (!reason) throw invalid('轉給別人同意一定要寫原因（reason）');
    const at = nowIso();
    await db.batch([
      eventStmt(c, step.id, cond.id, 'transfer', null, JSON.stringify({ fromId: choice.ownerId, toId }), reason, me.id, at),
      logStmt(c, me, `流程「${step.name}」${me.name} 把同意轉給 ${to.name}（原因：${reason}）${await attribution(ctx, me, choice)}`)]);
    await clearApprovalAsks(c, step.id, cond.id, [...new Set([choice.ownerId, me.id, ...(cond.delegates || []).filter(x => x.ownerId === choice.ownerId).map(x => x.actorId)])].filter(id => id !== toId));
    await notify(ctx, me, c, [toId], `[通知] ${key(c)}「${step.name}」的同意已由 ${me.name} 轉給你（原因：${reason}）。`, `flowv2_xfer_${c.seq}_${step.id}_${cond.id}_${at}`);
    return after(c, ctx, me);
  });

  // 決策點：人選（改選、專案負責人代選要寫原因）；改選＝後面做過的作廢重來
  route('POST', '/api/cards/:id/steps/:stepId/choose', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    return choose(ctx, me, c, params, body);
  });
  // 人選，或設定由這隻 AI 直接選（理由必填、哪個答案都能選；選了知會卡片負責人，不叫醒）
  async function choose(ctx, me, c, params, body) {
    const { loaded, step, cur, steps } = await stepOf(c, params.stepId, me, ctx);
    if (!isDecision(step)) throw invalid('這一步不是決策點');
    const d = cur.decision, opt = step.decision.options.find(o => o.id === body?.optionId), byAi = me.kind === 'ai';
    if (byAi && !d.ai) throw new ApiError(403, 'HUMAN_ONLY', '只有人能選；流程有請你建議的話用 aigile_step_decide 帶 optionId、reason，沒有就等人選，你不用動');
    if (byAi && !d.canChoose) throw new ApiError(403, 'NOT_CHOOSER', d.ai.turn ? `這個決策點設定由 ${d.ai.who?.name || '指定的 AI'} 選，你不能代選，你不用動` : d.chosen ? '已經選過了；要改選由人改' : '這個決策點已經改請人選，你不用動');
    if (cur.branch) throw new ApiError(409, 'CONDITION_NOT_READY', '這張卡不走這一題');
    if (!opt) throw invalid('optionId 要是這一題的答案：' + step.decision.options.map(o => `${o.id}（${o.label}）`).join('、'));
    if (!d.open) throw new ApiError(409, 'CONDITION_NOT_READY', '還沒輪到這一題（前面的步驟要先做完）');
    if (!d.canChoose) throw new ApiError(403, 'NOT_CHOOSER', '只有設定的人或專案負責人能選');
    const reason = text(body.reason, byAi ? 300 : 500);
    const choice = approvalChoice(d, body);
    const onBehalf = choice && choice.ownerId !== me.id ? choice.ownerId : null;
    if (body.onBehalf && !choice) throw new ApiError(403, 'NOT_CHOOSER', '你不是指定的代理人');
    if (d.needsReason && !reason) throw invalid(byAi ? '要寫理由（reason，300 字內）；不確定就不要選，帶 result=decline 與 reason 交給人' : d.chosen ? '改選要寫原因（reason）' : '代選要寫原因（reason）');
    if (d.chosen?.optionId === opt.id) throw new ApiError(409, 'SAME_CHOICE', '已經選這個答案了');
    const picks = approvals.assign() ? await approvals.assign().plan(c, loaded, steps, step.id, me, body.next, { choice: opt.id, must: false }) : []; // 選的人也可以順便指定下一步給誰，沒指定由平台挑
    const at = nowIso(), range = [...descendants(loaded.flow, step.id)];
    const value = JSON.stringify({ optionId: opt.id, label: opt.label, ...(onBehalf ? { onBehalf, delegationId: choice.delegationId } : {}), ...(d.proxy ? { proxy: true } : {}), ...(byAi ? { ai: true } : {}), ...(d.suggestion ? { suggested: d.suggestion.label } : {}), ...(d.chosen ? { was: d.chosen.label, ...(d.chosen.ai ? { aiWas: { by: d.chosen.by?.name || '', reason: d.chosen.reason || '' } } : {}), ...(d.chosen.rules ? { rulesWas: { reason: d.chosen.ruleReason || '', index: d.chosen.ruleIndex || 0 } } : {}) } : {}) });
    // 兩個人同時按：讀到的那次選擇（或沒選過）還是最後一次才寫
    const last = loaded.v2.events.filter(e => e.step_id === step.id && ['choose', 'back'].includes(e.ev)).at(-1)?.seq || 0;
    const line = `流程「${step.name}」${d.chosen ? `改選「${opt.label}」（原本${d.chosen.rules ? '平台照規則選' : ''}「${d.chosen.label}」${d.chosen.ai ? '，AI 選的' : ''}），後面重來` : `${byAi ? '由 AI 直接' : ''}選「${opt.label}」`}${byAi ? '：' + reason : ''}${d.proxy ? '（專案負責人代選）' : ''}${d.suggestion ? `；AI 建議「${d.suggestion.label}」` : ''}${reason ? '：' + reason : ''}`;
    const note = onBehalf ? await attribution(ctx, me, choice) : '';
    const [saved] = await db.batch([
      [`${EVENT_COLS} SELECT ?,?,?,?,?,?,?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND seq > ? AND ((step_id = ? AND ev = 'choose') OR ev IN ('back', 'version')))`,
      [c.seq, step.id, null, 'choose', null, value, reason || null, me.id, at, c.seq, Math.max(last, loaded.v2.events.at(-1)?.seq || 0), step.id]],
      ifWritten(logArgs(c, me, line + note), c, step.id, 'choose', me.id, at),
      ...(d.chosen && range.length ? [[`${EVENT_COLS} SELECT ?,?,?,?,?,?,?,?,? ${WRITTEN_EV}`,
        [c.seq, step.id, null, 'back', null, JSON.stringify({ to: step.id, tos: [], range, from: step.id, why: 'rechoose' }), reason, me.id, at, c.seq, step.id, 'choose', me.id, at]]] : []),
      ...(picks.length ? approvals.assign().writes(c, loaded, me, picks, [' ' + WRITTEN_EV, [c.seq, step.id, 'choose', me.id, at]]) : []),
    ]);
    if (!saved) throw new ApiError(409, 'CHANGED', '剛剛有人動過這張卡，請重新整理再選');
    await dropAsks(c, step.id, [...(d.suggesters || []), ...(d.ai?.who ? [d.ai.who.participantId] : []), ...(d.who || []).map(p => p.participantId)]);
    if (d.chosen) await notify(ctx, me, c, [c.owner_id], `[通知] ${key(c)} ${line}`, `flowv2_choose_${c.seq}_${step.id}_${Date.parse(at)}`);
    else if (byAi) await notify(ctx, me, c, [c.owner_id], `[通知] ${key(c)}「${step.name}」由 ${me.name}（AI）選「${opt.label}」：${reason}
人可以在卡片上改選（要寫原因）。`, `flowv2_aichoose_${c.seq}_${step.id}_${Date.parse(at)}`, false);
    return after(c, ctx, me);
  }
  // AI 先建議：要寫理由，人按了才算（起前一步做事的同一隻也能建議）
  route('POST', '/api/cards/:id/steps/:stepId/suggest', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    if (me.kind !== 'ai') throw new ApiError(403, 'AI_ONLY', '建議是給 AI 的，人直接選');
    const { step, cur } = await stepOf(c, params.stepId, me, ctx);
    if (!isDecision(step)) throw invalid('這一步不是決策點');
    const d = cur.decision, opt = step.decision.options.find(o => o.id === body?.optionId);
    if (!opt && !(d?.ai && body?.decline === true)) throw invalid('optionId 要是這一題的答案：' + step.decision.options.map(o => `${o.id}（${o.label}）`).join('、'));
    if (d?.ai) { // 設定由 AI 直接選：被指定的那隻選或說不確定，其他 AI 擋
      if (!d.open) throw new ApiError(409, 'CONDITION_NOT_READY', '還沒輪到這一題，等前面的步驟做完；現在在哪看 workflow.flowText');
      if (body.decline !== true) return choose(ctx, me, c, params, body);
      if (!d.ai.turn || d.ai.who?.participantId !== me.id) throw new ApiError(403, 'NOT_CHOOSER', d.ai.turn ? `這個決策點設定由 ${d.ai.who?.name || '指定的 AI'} 選，你不能代選，你不用動` : '這個決策點已經不等 AI 選了，你不用動');
      const why = text(body.reason, 300);
      if (!why) throw invalid('不選要寫為什麼（reason，300 字內），人看了才好選');
      await db.batch([eventStmt(c, step.id, null, 'decline', null, null, why, me.id), logStmt(c, me, `流程「${step.name}」AI 沒有選，交給人選：${why}`)]);
      return after(c, ctx, me);
    }
    if (!d?.open || d.chosen) throw new ApiError(409, 'CONDITION_NOT_READY', d?.chosen ? '已經選過了，不用再建議' : '還沒輪到這一題，等前面的步驟做完；現在在哪看 workflow.flowText');
    if (!d.canSuggest) throw new ApiError(403, 'NOT_SUGGESTER', '這一題沒有請你建議；你不用動，等人選');
    const reason = text(body.reason, 500);
    if (!reason) throw invalid('建議要寫理由（reason）');
    await db.batch([eventStmt(c, step.id, null, 'suggest', null, JSON.stringify({ optionId: opt.id, label: opt.label }), reason, me.id),
      logStmt(c, me, `流程「${step.name}」建議選「${opt.label}」：${reason}`)]);
    return after(c, ctx, me);
  });

  // 自動步驟失敗：設定的人或專案負責人 再跑／放行／停掉
  route('POST', '/api/cards/:id/steps/:stepId/auto', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    if (me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '自動步驟失敗只有人能處理：再跑、放行、停掉由卡片上的人按，你不用動；知道原因就在卡上發 [進度] 說明');
    if (!['retry', 'release', 'stop'].includes(body?.choice)) throw invalid('choice 只能是 retry、release 或 stop');
    const { step, cur } = await stepOf(c, params.stepId, me, ctx);
    if (!step.auto) throw invalid('這一步不是自動步驟');
    if (cur.auto?.state !== 'failed' || !cur.auto.open) throw new ApiError(409, 'CONDITION_NOT_READY', '這一步現在沒有在等人決定');
    if (!cur.auto.canDecide) throw new ApiError(403, 'NOT_APPROVER', '只有設定的人或專案負責人能處理');
    const reason = text(body.reason, 500);
    if (body.choice !== 'retry' && !reason) throw invalid('放行、整張停掉要寫原因（reason）');
    await approvals.ext().decide(c, step, me, body.choice, reason);
    return after(c, ctx, me);
  });

  // 檢查項目：人和 AI 同一支；AI 判要寫理由、做的 AI 不能判，人最後勾（推翻要寫原因）。不符合就照這步的退回走，跟「不同意」共用次數
  route('POST', '/api/cards/:id/steps/:stepId/judge', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    const { loaded, step, cur } = await stepOf(c, params.stepId, me, ctx);
    const cond = (cur.conditions || []).find(x => x.id === body?.conditionId);
    if (!cond || cond.type !== 'judge') throw invalid('conditionId 要是這一步的檢查項目（type: judge）');
    const reason = text(body.reason, 500);
    const v = judgeVote(cond, me, body.result, reason, new Set(cond.doers), body.managerOverride === true);
    if (v.error) throw new ApiError(...v.error);
    const reset = resetsOf(loaded.v2.events).seq.get(step.id) || 0;
    const sameTurn = v.stage === 'ai' || (v.stage === 'human' && (cond.turn === 'lead' || (v.managerOverride && !cond.ai))) ? ['ai', 'human'] : [v.stage];
    const [, saved] = await db.batch([
      ['UPDATE card_flows SET revision = revision WHERE card_seq = ?', [c.seq]],
      [`INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'judge' AND seq > ?
          AND (value::json ->> 'stage') IN (${sameTurn.map(() => '?').join(',')}))`,
      [c.seq, step.id, cond.id, 'judge', null, JSON.stringify({ stage: v.stage, result: body.result, ...(v.overrode ? { overrode: true } : {}) }), reason || null, me.id, nowIso(),
        c.seq, step.id, cond.id, reset, ...sameTurn]]
    ]);
    if (!saved) throw new ApiError(409, 'CONDITION_NOT_READY', '這一條已經有人先判過了');
    await closeJudgeCalls(c, step.id, cond, reset);
    const decision = v.managerOverride ? (body.result === 'pass' ? '負責人放行' : '負責人退回') : ({ ai: 'AI 判', human: '人勾', self: '自己確認' }[v.stage]);
    await log(c, me, `流程「${step.name}」檢查項目（${cond.id}）${decision}：${body.result === 'pass' ? '符合' : '不符合'}${v.overrode ? '（推翻 AI）' : ''}${reason ? '：' + reason : ''}`);
    if (v.final === 'fail') await rejectAndBack(ctx, me, c, loaded, step, cond, reason || cond.ai?.reason || '檢查項目不符合');
    return after(c, ctx, me);
  });

  // 審核單：同一個人的檢查和同意一次送。全部勾完（都符合）才能同意；推翻 AI 要寫原因；退回只算一次
  route('POST', '/api/cards/:id/steps/:stepId/sheet', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    if (me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '審核單只有人能送，AI 不能代按');
    if (!['approve', 'reject'].includes(body?.result)) throw invalid('result 只能是 approve 或 reject');
    if (body.checks !== undefined && (!Array.isArray(body.checks) || body.checks.length > 20)) throw invalid('checks 要是最多 20 筆 { conditionId, result, reason }');
    const { loaded, step, cur } = await stepOf(c, params.stepId, me, ctx);
    const conds = cur.conditions || [], sheet = sheetOf(conds, me.id), find = id => conds.find(x => x.id === id);
    if (!sheet.checks.length && !sheet.approve) throw new ApiError(403, 'NOT_APPROVER', '這一步現在沒有要你審的');
    if (sheet.waitOthers) throw new ApiError(409, 'CONDITION_NOT_READY', '別人的檢查或前面的關卡還沒完');
    if (!sheet.checks.length && !find(sheet.approve).canDecide) throw new ApiError(409, 'CONDITION_NOT_READY', '還沒輪到這一關（前面的條件要先過、這一步要先標完成）');
    const given = new Map((body.checks || []).map(x => [x?.conditionId, x]));
    if (given.size !== (body.checks || []).length || [...given.keys()].some(id => !sheet.checks.includes(id))) throw invalid('checks 只能放這張審核單上要你勾的項目，一項一筆');
    const left = sheet.checks.filter(id => !given.has(id));
    if (body.result === 'approve' && (left.length || [...given.values()].some(x => x.result !== 'pass'))) throw new ApiError(409, 'CHECKS_UNFINISHED', '檢查項目都勾符合才能同意；有不符合就按退回');
    const reason = text(body.reason, 500);
    if (body.result === 'reject' && !reason) throw invalid('退回一定要寫原因（reason）');
    const approval = sheet.approve && body.result === 'approve' ? find(sheet.approve) : null;
    const choice = approval ? approvalChoice(approval, body) : null;
    if (approval && !choice) throw new ApiError(403, 'NOT_APPROVER', '你不在這一關能點頭的人裡');
    const at = nowIso(), rows = [];
    for (const [id, x] of given) {
      const cond = find(id), r = text(x.reason, 500) || (x.result === 'fail' ? reason : ''), v = judgeVote(cond, me, x.result, r, new Set(cond.doers));
      if (v.error) throw new ApiError(...v.error);
      rows.push([id, 'judge', JSON.stringify({ stage: v.stage, result: x.result, ...(v.overrode ? { overrode: true } : {}) }), r || null,
        `流程「${step.name}」檢查項目（${id}）人勾：${x.result === 'pass' ? '符合' : '不符合'}${v.overrode ? '（推翻 AI）' : ''}${r ? '：' + r : ''}`]);
    }
    if (rows.length) await db.batch(rows.flatMap(([id, ev, value, why, line]) => [
      ['INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)', [c.seq, step.id, id, ev, null, value, why, me.id, at]],
      ['INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', [c.seq, at, me.id, '網頁', line.slice(0, 500)]]]));
    if (approval) await recordApproval(ctx, c, me, loaded, step, approval, choice, reason || null);
    if (body.result === 'reject') await rejectAndBack(ctx, me, c, loaded, step, find(sheet.approve || [...given.values()].find(x => x.result === 'fail')?.conditionId || sheet.checks[0]), reason);
    return after(c, ctx, me);
  });

  // 平台保護不同意：退回前一步、先擋著（解除後回到等同意）、停掉；都要原因，只認人。同意照舊回請示
  route('POST', '/api/cards/:id/steps/:stepId/protect', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    if (me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '平台保護只有人能按，AI 不能代按');
    if (!['approve', 'withdraw', 'back', 'hold', 'unhold', 'stop'].includes(body?.choice)) throw invalid('choice 只能是 approve、withdraw、back、hold、unhold 或 stop');
    const { loaded, step, cur } = await stepOf(c, params.stepId, me, ctx);
    const cond = (cur.conditions || []).find(x => x.type === 'protect');
    if (!cond?.approval) throw invalid('這一步沒有平台保護');
    // 卡上直接同意，綁這一步交的 sha（同時算這一步的點頭）；只有能同意的人，專案負責人不能代按
    if (body.choice === 'approve') {
      if (cond.approval.done && cond.approval.by.some(p => p.participantId === me.id)) return after(c, ctx, me);
      if (!cond.open) throw new ApiError(409, 'CONDITION_NOT_READY', cur.phase === 'done' || cur.phase === 'pass' ? '這一步已標完成，不用再同意' : '還沒輪到這一步：前面的步驟做完才能同意');
      if (cond.held) throw new ApiError(409, 'CONDITION_NOT_READY', '先擋著了，要先解除');
      const choice = approvalChoice(cond, body);
      if (!choice) throw new ApiError(403, 'NOT_APPROVER', '你不在這一步能同意的人裡，或這一票已按過');
      const sha = cond.sha;
      if (!sha) throw new ApiError(409, 'SHA_REQUIRED', '還沒交版本（sha）：做的人交了才能同意');
      if (body.sha && body.sha !== sha) throw new ApiError(409, 'SHA_MISMATCH', '版本已變更，請重新開卡核對 SHA 後再同意');
      await recordApproval(ctx, c, me, loaded, step, cond, choice, text(body.reason, 500) || null, sha);
      return after(c, ctx, me);
    }
    // 撤回同意（只有提交、只能撤自己的、做的人標完成前）。卡上按的和請示按的是同一筆，一起撤
    if (body.choice === 'withdraw') {
      if (!cond.canWithdraw) throw new ApiError(409, 'CONDITION_NOT_READY', '現在沒有可以撤回的同意：只有提交、你自己同意過、而且做的人還沒標完成');
      const sha = cond.sha || null;
      const line = `流程「${step.name}」撤回同意 commit${sha ? ' ' + sha.slice(0, 7) : ''}`;
      await db.batch([
        eventStmt(c, step.id, 'sys', 'withdraw', null, sha, text(body.reason, 500) || null, me.id),
        [`DELETE FROM approvals WHERE action = 'commit' AND participant_id = ?${sha ? ' AND target = ?' : ''} AND message_id IN (SELECT message_id FROM card_msgs WHERE card_seq = ?)`, sha ? [me.id, sha, c.seq] : [me.id, c.seq]],
        logStmt(c, me, line)]);
      await notify(ctx, me, c, [c.owner_id], `[通知] ${key(c)} ${line}：先不要 commit，重新有人同意才能做。`, `flowv2_withdraw_${c.seq}_${step.id}_${Date.now()}`, false);
      return after(c, ctx, me);
    }
    if (!(body.choice === 'unhold' ? cond.canUnhold : cond.canDecide)) {
      if (!cond.open) throw new ApiError(409, 'CONDITION_NOT_READY', '這一步現在不是等平台保護同意');
      if (body.choice === 'unhold' ? !cond.held : !!cond.held) throw new ApiError(409, 'CONDITION_NOT_READY', cond.held ? '先擋著了，要先解除' : '現在沒有擋著');
      throw new ApiError(403, 'NOT_APPROVER', '只有能同意這一步的人或專案負責人能按');
    }
    const reason = text(body.reason, 500);
    if (!reason) throw invalid('要寫原因（reason）');
    if (body.choice === 'back') await rejectAndBack(ctx, me, c, loaded, step, cond, reason);
    else {
      const at = nowIso();
      const line = `流程「${step.name}」平台保護：${{ hold: '先擋著', unhold: '解除擋著，回到等同意', stop: '整張停掉' }[body.choice]}：${reason}`;
      await db.batch([eventStmt(c, step.id, 'sys', body.choice, null, null, reason, me.id, at), logStmt(c, me, line)]);
      await notify(ctx, me, c, [c.owner_id], `[通知] ${key(c)} ${line}`, `flowv2_protect_${c.seq}_${step.id}_${Date.parse(at)}`, false);
    }
    return after(c, ctx, me);
  });

  // 超過上限：escalate 指定的人或專案負責人選 再給一次／放行／整張停掉
  route('POST', '/api/cards/:id/steps/:stepId/escalation', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    const { loaded, step, cur } = await stepOf(c, params.stepId, me, ctx);
    const cond = (cur.conditions || []).find(x => x.id === body?.conditionId);
    if (cond?.type === 'gate') { // 要先符合沒過：專案負責人或卡片負責人（人類）寫原因放行，留紀錄
      if (body.choice !== 'release') throw invalid('要先符合的條件只能放行（choice: release）');
      if (cond.state !== 'missing') throw new ApiError(409, 'NOT_MISSING', cond.state === 'released' ? '已經放行過了' : '這個條件已經過了，不用放行');
      if (!cond.canRelease) throw new ApiError(403, 'FORBIDDEN', '只有專案負責人或卡片負責人（人類）能放行，而且要在這一步標完成之前');
      const reason = text(body.reason, 500);
      if (!reason) throw invalid('放行要寫原因（reason）');
      await db.batch([eventStmt(c, step.id, cond.id, 'release', null, null, reason, me.id),
        logStmt(c, me, `流程「${step.name}」要先符合「${cond.stepName}」${cond.kind === 'review' ? '審查通過' : cond.kind === 'trigger' ? '外面觸發過關' : '自動做完成功'}沒過，放行：${reason}`)]);
      return after(c, ctx, me);
    }
    if (!cond || cond.state !== 'escalated') throw new ApiError(409, 'NOT_ESCALATED', '這個條件沒有在等升級處理');
    if (!cond.canEscalate) throw new ApiError(403, 'FORBIDDEN', '只有升級指定的人或專案負責人能處理');
    if (!['retry', 'release', 'stop'].includes(body.choice)) throw invalid('choice 只能是 retry、release 或 stop');
    const reason = text(body.reason, 500);
    if (body.choice !== 'retry' && !reason) throw invalid('放行、整張停掉要寫原因（reason）');
    const decided = [eventStmt(c, step.id, cond.id, body.choice, null, null, reason || null, me.id),
      logStmt(c, me, `流程「${step.name}」升級處理：${{ retry: '再給一次', release: '放行', stop: '整張停掉' }[body.choice]}${reason ? '：' + reason : ''}`)];
    if (body.choice === 'retry') await applyBack(ctx, me, c, loaded, step, cond.back, reason || '再給一次', (cond.backCount || 0) + 1, [], decided); // 上限加 1，接著算第 N+1 次
    else await db.batch(decided);
    return after(c, ctx, me);
  });

  // 換新版時把舊版同名步驟的完成紀錄與事件對應到新版 step_id，只有新版真的沒有的才留在「流程已拿掉」
  function mapOldStepIds(oldFlow, oldMarks, newFlow) {
    const map = new Map(), newById = new Map(newFlow.steps.map(s => [s.id, s])), used = new Set();
    const oldSteps = oldFlow?.steps || [];
    for (const s of oldSteps) if (newById.has(s.id)) { map.set(s.id, s.id); used.add(s.id); }
    for (const s of oldSteps) {
      if (map.has(s.id)) continue;
      const m = newFlow.steps.find(x => !used.has(x.id) && (x.name === s.name && x.action === s.action));
      if (m) { map.set(s.id, m.id); used.add(m.id); }
    }
    for (const mk of oldMarks) {
      if (map.has(mk.step_id) || !mk.name) continue;
      const m = newFlow.steps.find(x => !used.has(x.id) && x.name === mk.name);
      if (m) { map.set(mk.step_id, m.id); used.add(m.id); }
    }
    return map;
  }

  // 換流程版本：只有專案負責人；換到目前的版本，從哪一步開始重走（那一步和後面的作廢重來、退回次數歸零）
  route('POST', '/api/cards/:id/flow-version', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    if (me.kind !== 'human' || roIn(me, c.project) || !await isManager(ctx, me, c.project)) throw new ApiError(403, 'FORBIDDEN', '只有專案負責人能換流程版本');
    if (!await v2On(c.project)) throw off();
    const definition = await workflowRead(c.project);
    if (body?.revision !== definition.revision) throw new ApiError(409, 'REVISION_CONFLICT', `只能換到目前的流程版本 v${definition.revision}`);
    // 給 flowId＝換成清單裡任何一條；沒給照舊（類型對到的那條）
    const flow = definition.mode !== 'configured' ? null : body.flowId != null ? definition.flows.find(f => f.id === body.flowId) : flowFor(definition, c, await except(c.seq));
    if (!hasV2(flow)) throw invalid(body.flowId != null ? 'flowId 要是目前清單裡有新版步驟的流程' : '這張卡現在對到的流程沒有新版步驟');
    const from = body.fromStepId ?? flow.steps[0]?.id;
    const target = flow.steps.find(s => s.id === from);
    if (!target) throw invalid('fromStepId 不在新版流程裡');
    const old = await db.get('SELECT flow_id, revision, snapshot FROM card_flows WHERE card_seq = ?', c.seq);
    const oldFlow = old?.snapshot ? (() => { try { return JSON.parse(old.snapshot); } catch { return null; } })() : null;
    const oldMarks = old ? await db.all('SELECT step_id, name, status, revision, reason, sha, by_id, at FROM card_steps WHERE card_seq = ? AND flow_id = ?', c.seq, old.flow_id) : [];
    ctx?.mark?.('flow-version-read');
    const idMap = old ? mapOldStepIds(oldFlow, oldMarks, flow) : new Map();
    const newById = new Map(flow.steps.map(s => [s.id, s]));
    const upgrading = !!old && (old.revision !== definition.revision || old.flow_id !== flow.id);
    const preserved = new Set();
    const changedChecks = new Set();
    if (upgrading) {
      const oldById = new Map((oldFlow?.steps || []).map(s => [s.id, s]));
      const settings = ({ id, name, dependsOn, ...step }) => JSON.stringify(step);
      for (const [oid, nid] of idMap) {
        const previous = oldById.get(oid), next = newById.get(nid);
        if (previous && JSON.stringify([previous.conditions, previous.approval]) !== JSON.stringify([next.conditions, next.approval])) {
          changedChecks.add(nid);
        }
        // Retain existing evidence only for equivalent requirements. Protected actions
        // in the restarted range must still use the normal approval checks.
        if (previous && !PROTECT_ACTIONS.has(next.action) && settings(previous) === settings(next)) {
          preserved.add(nid);
        }
      }
    }
    // 即使使用者選了後面的步驟，先前改過的檢查或保護仍需重新通過。
    const range = [...new Set([from, ...descendants(flow, from), ...changedChecks])].filter(id => !preserved.has(id));
    const retainedNames = [...preserved].map(id => newById.get(id).name);
    const at = nowIso();
    const stmts = [
      ['INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, from_step, set_by, at) VALUES (?,?,?,?,?,?,?) ON CONFLICT (card_seq) DO UPDATE SET flow_id = excluded.flow_id, revision = excluded.revision, snapshot = excluded.snapshot, from_step = excluded.from_step, set_by = excluded.set_by, at = excluded.at',
        [c.seq, flow.id, definition.revision, JSON.stringify(flow), from, me.id, at]],
    ];
    for (const m of oldMarks) {
      const nid = idMap.get(m.step_id);
      if (!nid || (nid === m.step_id && old.flow_id === flow.id)) continue;
      stmts.push(['DELETE FROM card_steps WHERE card_seq = ? AND flow_id = ? AND step_id = ?', [c.seq, old.flow_id, m.step_id]]);
      stmts.push(['INSERT INTO card_steps (card_seq, flow_id, step_id, name, status, revision, reason, sha, by_id, at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (card_seq, flow_id, step_id) DO UPDATE SET name = excluded.name, status = excluded.status, revision = excluded.revision, reason = excluded.reason, sha = excluded.sha, by_id = excluded.by_id, at = excluded.at',
        [c.seq, flow.id, nid, newById.get(nid)?.name || m.name, m.status, m.revision, m.reason, m.sha, m.by_id, m.at]]);
    }
    const remapped = [...idMap.entries()].filter(([oid, nid]) => oid !== nid);
    if (remapped.length) {
      for (const [oid, nid] of remapped) {
        stmts.push(['UPDATE card_step_events SET step_id = ? WHERE card_seq = ? AND step_id = ?', [nid, c.seq, oid]]);
      }
      const evRows = await db.all("SELECT seq, ev, step_id, value FROM card_step_events WHERE card_seq = ? AND (ev IN ('back', 'version', 'jump') OR ev = 'choose')", c.seq);
      for (const ev of evRows) {
        let v; try { v = ev.value ? JSON.parse(ev.value) : null; } catch { v = null; }
        if (!v) continue;
        let changed = false;
        if (Array.isArray(v.range)) {
          const nr = v.range.map(x => idMap.get(x) || x);
          if (nr.some((x, i) => x !== v.range[i])) { v.range = nr; changed = true; }
        }
        if (ev.ev === 'choose' && v.optionId && v.label) {
          const targetStep = newById.get(idMap.get(ev.step_id) || ev.step_id);
          if (isDecision(targetStep) && !targetStep.decision.options.some(o => o.id === v.optionId)) {
            const byLabel = targetStep.decision.options.find(o => o.label === v.label);
            if (byLabel) { v.optionId = byLabel.id; changed = true; }
          }
        }
        if (changed) stmts.push(['UPDATE card_step_events SET value = ? WHERE seq = ?', [JSON.stringify(v), ev.seq]]);
      }
    }
    stmts.push(
      ['INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)',
        [c.seq, from, null, 'version', null, JSON.stringify({ from: old?.revision ?? null, to: definition.revision, fromStepId: from, range, ...(retainedNames.length ? { preserved: [...preserved] } : {}) }), null, me.id, at]],
      ['INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', [c.seq, at, me.id, '網頁', `流程版本 ${old ? 'v' + old.revision : '（沒鎖）'} → v${definition.revision}${old && old.flow_id !== flow.id ? `，換流程「${oldFlow?.name || '已刪除'}」→「${flow.name}」` : ''}，從「${target.name}」重走${retainedNames.length ? ` 保留：${retainedNames.join('、')}` : ''}`.slice(0, 500)]],
    );
    await db.batch(stmts);
    // 前面若有新版新增或尚未完成的步驟，補上跳過／決策預設值，確保選的 fromStepId 成為目前步驟
    const ancIds = ancestorsOf(flow, from);
    let loaded = null;
    if (ancIds.size && !upgrading) {
      loaded = await approvals.loadFlow(c, ctx);
      const now = await approvals.cardWorkflow(c, ctx, loaded, me);
      const stMap = new Map(now.steps.map(s => [s.stepId, s]));
      const subNodes = [target, ...flow.steps.filter(s => ancIds.has(s.id))];
      const fixStmts = [];
      for (const s of flow.steps) {
        if (!ancIds.has(s.id)) continue;
        if (['done', 'skipped', 'notRun'].includes(stMap.get(s.id)?.status)) continue;
        if (isDecision(s)) {
          const viaNode = subNodes.find(x => x.via?.[s.id]?.length);
          const optId = viaNode?.via?.[s.id]?.[0] || s.decision?.options?.[0]?.id;
          const opt = s.decision?.options?.find(o => o.id === optId);
          if (opt) {
            fixStmts.push(['INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)',
              [c.seq, s.id, null, 'choose', null, JSON.stringify({ optionId: opt.id, label: opt.label, jump: true }), `換到 v${definition.revision} 時視為選了「${opt.label}」`, me.id, at]]);
          }
        } else {
          fixStmts.push(['INSERT INTO card_steps (card_seq, flow_id, step_id, name, status, revision, reason, sha, by_id, at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (card_seq, flow_id, step_id) DO UPDATE SET name = excluded.name, status = excluded.status, revision = excluded.revision, reason = excluded.reason, sha = excluded.sha, by_id = excluded.by_id, at = excluded.at',
            [c.seq, flow.id, s.id, s.name, 'skipped', definition.revision, `換到 v${definition.revision}（從「${target.name}」開始）略過`, null, me.id, at]]);
        }
      }
      if (fixStmts.length) await db.batch(fixStmts);
    }
    return after(c, ctx, me, loaded);
  });

  // 人工介入：暫停／繼續（限人類專案負責人；暫停必填原因，不改步驟狀態、不往下推進）
  route('POST', '/api/cards/:id/flow-pause', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    if (me.kind !== 'human' || roIn(me, c.project) || !await isManager(ctx, me, c.project)) throw new ApiError(403, 'FORBIDDEN', '只有專案負責人能暫停或繼續流程');
    const loaded = await approvals.loadFlow(c, ctx);
    if (!loaded.v2) throw off();
    if (typeof body?.paused !== 'boolean') throw invalid('paused 需為 true 或 false');
    const at = nowIso();
    if (body.paused) {
      if (['已完成', '已封存'].includes(c.status)) throw new ApiError(409, 'CARD_CLOSED', '這張卡已結案，不能暫停');
      const reason = text(body.reason, 500);
      if (!reason) throw invalid('暫停一定要寫原因（reason）');
      const now = await approvals.cardWorkflow(c, ctx, loaded, me);
      const notifyIds = Array.isArray(body.notifyIds) ? [...new Set(body.notifyIds.map(String).filter(Boolean))] : null;
      await db.batch([
        eventStmt(c, '__flow__', '__pause__', 'pause', null, notifyIds ? JSON.stringify({ notifyIds }) : null, reason, me.id, at),
        logStmt(c, me, `暫停流程（原因：${reason}）`),
      ]);
      const targets = notifyIds || [...new Set([c.owner_id, ...now.steps.filter(s => ['ready', 'review'].includes(s.status) && s.doer?.participantId).map(s => s.doer.participantId)].filter(Boolean))];
      if (targets.length) await notify(ctx, me, c, targets, `[通知] ${key(c)} 流程已暫停（原因：${reason}），先不要往下做，等專案負責人繼續。`, `flowv2_pause_${c.seq}_${at}`);
      return approvals.cardWorkflow(c, ctx, null, me);
    }
    await db.batch([eventStmt(c, '__flow__', '__pause__', 'resume', null, null, null, me.id, at), logStmt(c, me, '繼續流程')]);
    return after(c, ctx, me);
  });

  route('POST', '/api/cards/:id/collection-upgrade-ack', async ({ ctx, me, params }) => {
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    const loaded = await approvals.loadFlow(c, ctx);
    if (!loaded.v2) throw off();
    if (!loaded.v2.events.some(e => e.ev === 'collectionUpgradeAck')) {
      await db.run('INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)',
        c.seq, '__flow__', '__upgrade__', 'collectionUpgradeAck', null, null, null, me.id, nowIso());
    }
    return { ok: true };
  });

  async function createFlowLock(project, type, chosen, me, uid, at) {
    const enabled = await v2On(project);
    if (!enabled && chosen === undefined) return null;
    const definition = await workflowRead(project);
    const flowId = chosen !== undefined ? chosen : definition.typeDefaults?.[type];
    if (flowId === undefined) return null;
    if (definition.mode !== 'configured' || !enabled || ['決策', '人類紀錄'].includes(type)) throw invalid('這張卡目前無法選擇流程。');
    if (chosen !== undefined && me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '只有人類能指定新卡的流程。');
    const flow = definition.flows.find(f => f.id === flowId);
    if (flowId !== null && !hasV2(flow)) throw invalid('flowId 需是專案的新版流程，或 null（不走流程）。');
    return {
      manual: flowId === null,
      statement: ['INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, set_by, at) SELECT seq,?,?,?,?,? FROM cards WHERE uid = ?',
        [flowId ?? '', definition.revision, JSON.stringify(flow ?? null), chosen === undefined ? 'system' : me.id, at, uid]],
    };
  }

  async function manualFlowStatus(ctx, me, c, status, reason, childSelection) {
    if (me.kind !== 'human' || status === '已封存' || c.status === '已封存') return false;
    const loaded = await approvals.loadFlow(c, ctx);
    if (!loaded.v2) return false;
    await approvals.cardWorkflow(c, ctx, loaded, me);
    if (c.status === status) return true;
    if (status === '已完成') {
      await closeFlow(ctx, me, c, loaded, { reason }, childSelection);
      return true;
    }
    const waiting = status === '進行中';
    const value = JSON.stringify({ status, waiting });
    const at = nowIso(), guard = 'EXISTS (SELECT 1 FROM cards WHERE seq = ? AND version = ?)';
    const [added] = await db.batch([
      ['INSERT INTO card_step_events (card_seq, step_id, ev, value, reason, by_id, at) SELECT ?,?,?,?,?,?,? WHERE ' + guard,
        [c.seq, '__flow__', 'manualStatus', value, reason, me.id, at, c.seq, c.version]],
      ['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,? WHERE ' + guard,
        [c.seq, at, me.id, '網頁', ('狀態 ' + c.status + ' → ' + status + '（人工）' + (reason ? '，原因：' + reason : '')).slice(0, 500), c.seq, c.version]],
      ['UPDATE cards SET version = version + 1 WHERE seq = ? AND version = ?', [c.seq, c.version]],
    ]);
    if (!added) throw new ApiError(409, 'CONFLICT', '這張卡片剛被別人修改過，請重新讀取後再試。');
    await approvals.syncFlow(c.seq, ctx);
    return true;
  }

  route('POST', '/api/cards/:id/flow-wake', async ({ ctx, me, params }) => {
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    if (me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '只有人類能叫醒負責的 AI。');
    const loaded = await approvals.loadFlow(c, ctx);
    if (!loaded.v2) throw off();
    const manual = manualStatus(loaded.v2.events);
    if (!manual?.waiting) throw new ApiError(409, 'NOT_WAITING_FOR_WAKE', '這張卡目前沒有等待人工叫醒。');
    const w = await approvals.cardWorkflow(c, ctx, loaded, me);
    const state = w.flowV2.state;
    const step = w.steps.find(s => s.stepId === state?.stepId);
    const id = step?.doer?.participantId || state?.owner?.participantId || (state?.waits?.length === 1 ? state.waits[0].participantId : null);
    if (!step || loaded.people.get(id)?.kind !== 'ai' || loaded.people.get(id)?.status !== 'active') throw invalid('目前的步驟沒有負責 AI。');
    const latestManual = "SELECT MAX(seq) FROM card_step_events WHERE card_seq = ? AND ev IN ('manualStatus','manualWake','jump','version')";
    const at = nowIso();
    const claimed = await db.run(`INSERT INTO card_step_events (card_seq, step_id, ev, by_id, at) SELECT ?,?,?,?,? WHERE (${latestManual}) = ?`,
      c.seq, '__flow__', 'manualWake', me.id, at, c.seq, manual.seq);
    if (!claimed.changes) throw new ApiError(409, 'NOT_WAITING_FOR_WAKE', '這張卡的通知狀態已變更。');
    try {
      await createMessage(ctx, me, {
        project: c.project,
        text: '[通知] ' + key(c) + ' 已重新打開，請繼續「' + step.name + '」。',
        recipientIds: [id], replyFrom: [id], requestId: 'flow_manual_wake_' + c.seq + '_' + manual.seq,
      });
    } catch (error) {
      const claimSeq = claimed.lastID ?? claimed.meta?.last_row_id;
      await db.run(`INSERT INTO card_step_events (card_seq, step_id, ev, value, by_id, at) SELECT ?,?,?,?,?,? WHERE (${latestManual}) = ?`,
        c.seq, '__flow__', 'manualStatus', JSON.stringify({ status: manual.status, waiting: true }), me.id, nowIso(), c.seq, claimSeq);
      throw error;
    }
    await log(c, me, '通知負責人繼續「' + step.name + '」');
    return approvals.cardWorkflow(c, ctx, null, me);
  });

  // 直接結案：沒走完的步驟標「略過」、沒選的決策點視為選第一個，不執行任何步驟
  async function closeFlow(ctx, me, c, loaded, body, childSelection) {
    if (['已完成', '已取消', '已封存'].includes(c.status)) throw new ApiError(409, 'CARD_CLOSED', '這張卡已經結案');
    const reason = text(body.reason, 500);
    if (!reason) throw invalid('結案一定要寫原因（reason）');
    const result = body.result ?? 'done';
    if (!['done', 'dropped'].includes(result)) throw invalid('result 只能是 done 或 dropped');
    const now = await approvals.cardWorkflow(c, ctx, loaded, me);
    const stMap = new Map(now.steps.map(s => [s.stepId, s]));
    const at = nowIso(), skipped = [], stmts = [];
    const guard = ' WHERE EXISTS (SELECT 1 FROM cards WHERE seq = ? AND version = ?)';
    const version = [c.seq, c.version];
    const ev = (stepId, cond, kind, value, why) => stmts.push(['INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?' + guard, [c.seq, stepId, cond, kind, null, value, why, me.id, at, ...version]]);
    if ((loaded.v2.events || []).filter(e => e.ev === 'pause' || e.ev === 'resume').at(-1)?.ev === 'pause') ev('__flow__', '__pause__', 'resume', null, null);
    for (const s of loaded.flow?.steps || []) {
      if (['done', 'skipped', 'notRun'].includes(stMap.get(s.id)?.status)) continue;
      if (isDecision(s)) {
        const opt = s.decision?.options?.[0];
        if (opt) ev(s.id, null, 'choose', JSON.stringify({ optionId: opt.id, label: opt.label, jump: true }), `直接結案時視為選了「${opt.label}」`);
        continue;
      }
      stmts.push(['INSERT INTO card_steps (card_seq, flow_id, step_id, name, status, revision, reason, sha, by_id, at) SELECT ?,?,?,?,?,?,?,?,?,?' + guard + ' ON CONFLICT (card_seq, flow_id, step_id) DO UPDATE SET name = excluded.name, status = excluded.status, revision = excluded.revision, reason = excluded.reason, sha = excluded.sha, by_id = excluded.by_id, at = excluded.at',
        [c.seq, loaded.flow.id, s.id, s.name, 'skipped', loaded.v2.lock?.revision ?? loaded.definition?.revision ?? 1, `直接結案略過：${reason}`, null, me.id, at, ...version]]);
      skipped.push(s.name);
    }
    ev('__flow__', '__jump__', 'jump', JSON.stringify({ dir: 'close', skipped, result, ...(childSelection ? { childSelection } : {}) }), reason);
    stmts.push(['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,?' + guard, [c.seq, at, me.id, '網頁', `流程直接結案，${result === 'dropped' ? '不做了' : '已完成'}（原因：${reason}${skipped.length ? `；略過：${skipped.join('、')}` : ''}）`.slice(0, 500), ...version]]);
    stmts.push(['UPDATE cards SET version = version + 1 WHERE seq = ? AND version = ?', version]);
    const changed = (await db.batch(stmts)).at(-1);
    if (!changed) throw new ApiError(409, 'CONFLICT', '這張卡片剛被別人修改過，請重新讀取後再試。');
    c.version += 1;
    // 大家還掛著的「輪到你做／請你點頭」一起收掉，不要事後又把人或 AI 叫起來
    const pats = (loaded.flow?.steps || []).flatMap(s => [`flowdoer!_${c.seq}!_${likeEsc(s.id)}!_%`, `flowv2!_%!_${c.seq}!_${likeEsc(s.id)}!_%`]);
    if (pats.length) {
      await db.run(`UPDATE notifications SET status = 'acked', acked_at = ? WHERE id IN (SELECT n.id FROM notifications n JOIN messages m ON m.id = n.message_id
        WHERE n.status = 'pending' AND m.request_id ILIKE 'flow%' AND EXISTS (SELECT 1 FROM json_array_elements_text(?::json) AS p(value) WHERE m.request_id ILIKE p.value ESCAPE '!'))`, at, JSON.stringify(pats));
    }
    const w = await after(c, ctx, me);
    // 只告訴負責的人（不要求回覆）；負責人是 AI 就不發，不叫醒任何 AI
    if (c.owner_id && c.owner_id !== me.id && (await peopleMap(ctx)).get(c.owner_id)?.kind === 'human') await notify(ctx, me, c, [c.owner_id], `[通知] ${key(c)} 已由專案負責人直接結案（原因：${reason}），不用再做。`, `flowv2_close_${c.seq}_${at}`, false);
    return w;
  }

  // 人工介入：跳到某一步（限人類專案負責人；保護動作不可當目的地也不可跨越；往前可跨決策點）
  route('POST', '/api/cards/:id/flow-jump', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    if (me.kind !== 'human' || roIn(me, c.project) || !await isManager(ctx, me, c.project)) throw new ApiError(403, 'FORBIDDEN', '只有專案負責人能跳轉流程');
    const loaded = await approvals.loadFlow(c, ctx);
    if (!loaded.v2) throw off();
    if (body?.stepId === '__close__') return closeFlow(ctx, me, c, loaded, body, await approvals.closeSelection(me, c, body)); // 直接結案
    const target = loaded.flow.steps.find(s => s.id === body?.stepId);
    if (!target) throw invalid('stepId 不在這張卡的流程裡');
    if (isDecision(target) || target.auto || PROTECT_ACTIONS.has(target.action)) throw invalid('這一步不能當跳轉目的地（保護動作、決策點或自動步驟不開放）');
    const reason = text(body.reason, 500);
    if (!reason) throw invalid('跳轉一定要寫原因（reason）');

    const now = await approvals.cardWorkflow(c, ctx, loaded, me);
    const stMap = new Map(now.steps.map(s => [s.stepId, s]));
    const targetCur = stMap.get(target.id);
    const closedCard = ['已完成', '已封存'].includes(c.status);
    // 目標在決策點沒選到的分支：算出沿路要改選哪些答案，不然記了「已跳」流程又彈回原來那條
    const chosen = Object.fromEntries([...choicesOf(loaded.flow, loaded.v2.events)].map(([k, v]) => [k, v.optionId]));
    const route = routeTo(loaded.flow, target.id, chosen, loaded.v2.size);
    const switches = loaded.flow.steps.filter(s => route[s.id] && chosen[s.id] && route[s.id] !== chosen[s.id]);
    const reached = pathState(loaded.flow, { choice: { ...chosen, ...route }, closed: () => true, size: loaded.v2.size });
    if (['dead', 'skip'].includes(reached.get(target.id))) throw new ApiError(409, 'JUMP_BLOCKED', `這張卡不會走到「${target.name}」，不能跳過去`);
    const wasDead = new Set(deadOf(loaded.flow, choicesOf(loaded.flow, loaded.v2.events), loaded.v2.size));
    // 這一步要不要在往前跳時處理：改選後走不到的、本來就因大小改不走的，不用管
    const pending = s => !['done', 'skipped'].includes(stMap.get(s.id)?.status) && !['dead', 'skip'].includes(reached.get(s.id))
      && (stMap.get(s.id)?.status !== 'notRun' || wasDead.has(s.id));
    const ancIds = ancestorsOf(loaded.flow, target.id);
    const descIds = [...descendants(loaded.flow, target.id)];
    const hasActiveDesc = descIds.some(id => ['ready', 'review', 'stuck', 'done', 'skipped'].includes(stMap.get(id)?.status));
    const redo = closedCard || ['done', 'skipped', 'ready', 'review', 'stuck'].includes(targetCur?.status) || hasActiveDesc;
    const isBackward = redo && !switches.length; // 換分支一律照往前跳處理（新分支前面沒做的要標略過）
    const pathSteps = isBackward ? [] : loaded.flow.steps.filter(s => ancIds.has(s.id) && (pending(s) || switches.includes(s)));
    const blocked = pathSteps.find(s => PROTECT_ACTIONS.has(s.action) || s.auto);
    if (blocked) throw new ApiError(409, 'JUMP_BLOCKED', `中間有「${blocked.name}」要先經過，不能直接跳過`);
    const at = nowIso();
    const stmts = [];
    const wasPaused = (loaded.v2.events || []).filter(e => e.ev === 'pause' || e.ev === 'resume').at(-1)?.ev === 'pause';
    if (wasPaused) {
      stmts.push(eventStmt(c, '__flow__', '__pause__', 'resume', null, null, null, me.id, at));
    }

    // 換分支又碰到後面已經在走或走過的步驟：先作廢它們
    if (switches.length && redo) {
      stmts.push(eventStmt(c, target.id, '__jump__', 'jump', null, JSON.stringify({ dir: 'back', range: [target.id, ...descIds] }), reason, me.id, at));
    }
    if (isBackward) {
      const range = [target.id, ...descIds];
      stmts.push(eventStmt(c, target.id, '__jump__', 'jump', null, JSON.stringify({ dir: 'back', range }), reason, me.id, at));
      stmts.push(logStmt(c, me, `流程跳到「${target.name}」重走（原因：${reason}）`));
    } else {
      const subNodes = [target, ...pathSteps];
      const autoChoices = [], skipped = [];
      for (const s of pathSteps) {
        if (isDecision(s)) {
          const viaNode = subNodes.find(x => x.via?.[s.id]?.length);
          const optId = route[s.id] || viaNode?.via?.[s.id]?.[0] || s.decision?.options?.[0]?.id;
          const opt = s.decision?.options?.find(o => o.id === optId);
          if (opt) {
            const note = switches.includes(s) ? `跳到另一條分支，改選「${opt.label}」` : `跳步時視為選了「${opt.label}」`;
            stmts.push(eventStmt(c, s.id, null, 'choose', null, JSON.stringify({ optionId: opt.id, label: opt.label, jump: true }), note, me.id, at));
            autoChoices.push(`${s.name}${switches.includes(s) ? '改選' : '→'}${opt.label}`);
          }
        } else {
          stmts.push(['INSERT INTO card_steps (card_seq, flow_id, step_id, name, status, revision, reason, sha, by_id, at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (card_seq, flow_id, step_id) DO UPDATE SET name = excluded.name, status = excluded.status, revision = excluded.revision, reason = excluded.reason, sha = excluded.sha, by_id = excluded.by_id, at = excluded.at',
            [c.seq, loaded.flow.id, s.id, s.name, 'skipped', loaded.flow.revision || 1, `跳步略過：${reason}`, null, me.id, at]]);
          skipped.push(s.name);
        }
      }
      stmts.push(eventStmt(c, target.id, '__jump__', 'jump', null, JSON.stringify({ dir: 'forward', skipped, autoChoices }), reason, me.id, at));
      const extra = [skipped.length ? `略過：${skipped.join('、')}` : '', autoChoices.length ? autoChoices.join('、') : ''].filter(Boolean).join('；');
      stmts.push(logStmt(c, me, `流程跳到「${target.name}」（原因：${reason}${extra ? '；' + extra : ''}）`));
    }
    await db.batch(stmts);
    const w = await after(c, ctx, me);
    const nextStep = w.steps.find(s => s.stepId === target.id);
    const notifyTargets = new Set([c.owner_id, nextStep?.doer?.participantId].filter(Boolean));
    if (body.notifyMembers) {
      const ppl = await peopleMap(ctx);
      for (const p of ppl.values()) if (p.status === 'active' && projectsOf(p).includes(c.project) && !roIn(p, c.project)) notifyTargets.add(p.id);
    }
    notifyTargets.delete(me.id);
    if (notifyTargets.size) await notify(ctx, me, c, [...notifyTargets], `[通知] ${key(c)} 流程已跳到「${target.name}」（原因：${reason}）`, `flowv2_jump_${c.seq}_${target.id}_${at}`);
    return w;
  });

  // 卡片大小：沒設＝大改、資料庫不確定（照有動走，誰都可以標沒動）。往大改、勾上有動資料庫誰都可以；往小改、取消有動資料庫只有專案負責人（要寫原因）
  route('PUT', '/api/cards/:id/size', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const c = await cardOf(params.id, me);
    await assertWritable(me, c.project);
    if (!await v2On(c.project)) throw off();
    if (!['major', 'minor'].includes(body?.size)) throw invalid('size 只能是 major 或 minor');
    if (typeof body.touchesDb !== 'boolean') throw invalid('touchesDb 需為 true／false');
    const cur = await db.get('SELECT size, touches_db FROM card_sizes WHERE card_seq = ? ORDER BY seq DESC LIMIT 1', c.seq) || { size: 'major', touches_db: 0 };
    const down = (cur.size === 'major' && body.size === 'minor') || (!!cur.touches_db && !body.touchesDb);
    const reason = text(body.reason, 300);
    if (down && (me.kind !== 'human' || roIn(me, c.project) || !await isManager(ctx, me, c.project))) throw new ApiError(403, 'MANAGER_ONLY', '改成小改、取消「有動資料庫」只有專案負責人能改');
    if (down && !reason) throw invalid('改成小改、取消「有動資料庫」要寫原因（reason）');
    const at = nowIso();
    const up = body.touchesDb && !cur.touches_db ? await dbAncestors(db, c, cardKey(c), me.id, at) : { seqs: [], stmts: [] };
    await db.batch([
      ['INSERT INTO card_sizes (card_seq, size, touches_db, reason, by_id, at) VALUES (?,?,?,?,?,?)', [c.seq, body.size, body.touchesDb ? 1 : 0, reason || null, me.id, at]],
      logStmt(c, me, `卡片大小：${body.size === 'major' ? '大改' : '小改'}、${body.touchesDb ? '有動資料庫' : '沒動資料庫'}${reason ? '：' + reason : ''}`),
      ...up.stmts,
    ]);
    for (const seq of up.seqs) await approvals.syncFlow(seq, ctx);
    return after(c, ctx, me);
  });

  // 審查退件（AI 或人）：新版步驟掛了「要審查」就計次、照設定退回；超過上限升級。作者另外會收到審查的通知，不重複叫
  async function reviewed({ c, stepId, pass, reason, me, ctx, authorId }) {
    const loaded = await approvals.loadFlow(c, ctx);
    if (pass) { if (loaded.v2) await after(c, ctx, me); return null; } // 審過了，後面可能輪到人點頭
    const step = loaded.v2 ? loaded.flow.steps.find(s => s.id === stepId) : null;
    if (!step || !isV2(step)) return null;
    const now = await approvals.cardWorkflow(c, ctx, loaded, me);
    const cond = now.steps.find(s => s.stepId === stepId)?.conditions?.find(x => x.type === 'review');
    if (!cond || cond.state === 'escalated') return null;
    const r = await rejectAndBack(ctx, me, c, loaded, step, cond, reason, [authorId]);
    await approvals.syncFlow(c.seq, ctx);
    return { text: r.escalated ? '退回超過上限，已找人決定' : `流程退回到「${loaded.flow.steps.find(s => s.id === r.back.to)?.name || r.back.to}」（第 ${r.round} 次）` };
  }

  // 逾時提醒（排程每 10 分鐘）：沒有專案開新版就只多讀一次設定。通知發給設定的人，沒設找專案負責人
  const OPEN = "('待整理','待處理','進行中','待確認','受阻')";
  async function remindTimeouts() {
    const on = await v2Projects();
    if (!on.length) return 0;
    await ready(); // 排程沒有經過登入：專案清單要自己載入
    const cards = await db.all(`SELECT c.* FROM card_flows f JOIN cards c ON c.seq = f.card_seq WHERE c.project IN (${on.map(() => '?').join(',')}) AND c.status IN ${OPEN} AND f.snapshot ILIKE '%"timeout":%' ORDER BY c.seq DESC LIMIT 200`, ...on);
    let n = 0;
    const judgeDue = new Date(Date.parse(nowIso()) - JUDGE_WAIT_MS).toISOString();
    const judging = await db.all(`SELECT c.* FROM card_flows f JOIN cards c ON c.seq = f.card_seq
      WHERE c.project IN (${on.map(() => '?').join(',')}) AND c.status IN ${OPEN} AND f.snapshot ILIKE '%"type":"judge"%'
      AND EXISTS (SELECT 1 FROM card_step_events e WHERE e.card_seq = c.seq AND e.at <= ?
        AND CASE WHEN pg_input_is_valid(e.value, 'json') THEN (e.value::json ->> 'to') END IS NOT NULL
        AND (e.ev = 'judgeDispatch' OR (e.ev = 'ask' AND ((f.state::json ->> 'kind') = 'aiJudging' OR (f.state::json ->> 'act') = 'noJudge')))
        AND NOT EXISTS (SELECT 1 FROM card_step_events newer WHERE newer.card_seq = e.card_seq AND newer.step_id = e.step_id
          AND newer.condition_id = e.condition_id AND newer.seq > e.seq AND newer.ev IN ('judgeDispatch','judge')))
      ORDER BY c.seq LIMIT 200`, ...on, judgeDue);
    for (const c of judging) {
      try {
        const ctx = {}, loaded = await approvals.loadFlow(c, ctx);
        if (!loaded.v2 || manualStatus(loaded.v2.events)) continue;
        const view = await approvals.cardWorkflow(c, ctx, loaded, null);
        if (!view?.steps?.some(s => s.conditions?.some(x => x.open && x.judgeNext))) continue;
        const actor = loaded.people.get(c.owner_id) || [...loaded.people.values()].find(p => p.status === 'active' && projectsOf(p).includes(c.project));
        if (actor) { await gates(c, loaded, view.steps, actor, ctx); n++; }
      } catch (e) { console.error('flow judge timeout failed:', c.seq, e.message); }
    }
    // AI 直接選等太久就改請人（通知借卡片負責人的名義，不能是收件人自己）
    for (const c of await db.all(`SELECT c.* FROM card_flows f JOIN cards c ON c.seq = f.card_seq WHERE c.project IN (${on.map(() => '?').join(',')}) AND c.status IN ${OPEN} AND f.snapshot ILIKE '%"ai":{%' ORDER BY c.seq DESC LIMIT 200`, ...on)) {
      try {
        const loaded = await approvals.loadFlow(c, {});
        if (!loaded.v2 || manualStatus(loaded.v2.events)) continue;
        const steps = (await approvals.cardWorkflow(c, {}, loaded, null)).steps, late = steps.filter(s => s.decision?.ai?.handoff?.why === 'late');
        if (!late.length) continue;
        const to = new Set(late.flatMap(s => s.decision.who.map(p => p.participantId))), people = loaded.people;
        const author = [c.owner_id, ...people.keys()].find(id => people.get(id)?.status === 'active' && projectsOf(people.get(id)).includes(c.project) && !to.has(id));
        if (author) { await gates(c, loaded, steps, people.get(author), {}); n += late.length; }
      } catch (e) { console.error('flow ai choose timeout failed:', c.seq, e.message); }
    }
    for (const c of cards) {
      try {
        const loaded = await approvals.loadFlow(c, {});
        if (!loaded.v2 || manualStatus(loaded.v2.events)) continue;
        for (const s of (await approvals.cardWorkflow(c, {}, loaded, null)).steps) {
          if (s.timeout?.remindNow) n += await remind(c, loaded, s);
          if (s.timeout?.thenNow) n += await remind(c, loaded, s, true);
        }
      } catch (e) { console.error('flow timeout failed:', c.seq, e.message); }
    }
    return n;
  }
  async function remind(c, loaded, s, then = false) { // then：第二段「再 N 天找 @誰」，只找一次
    const round = then ? 1 : s.timeout.reminded + 1, at = nowIso(), ev = then ? 'timeoutThen' : 'timeout';
    const r = await db.run(`INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?
      WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND ev = ? AND round = ? AND at > ?)`,
    c.seq, s.stepId, null, ev, round, null, null, 'system', at, c.seq, s.stepId, ev, round, s.timeout.since);
    if (!r.changes) return 0;
    const to = await whoIds({}, c, (then ? s.timeout.then.who : s.timeout.notify) || null);
    const hours = (s.timeout.hours || { '4h': 4, '12h': 12, '1d': 24, '3d': 72 }[s.timeout.after]) + (then ? s.timeout.then.hours : 0);
    const line = `流程「${s.name}」超過 ${hours % 24 ? hours + ' 小時' : hours / 24 + ' 天'}沒有動靜（${then ? '提醒後還是沒動，找你處理' : `第 ${round} 次提醒，最多 ${REMIND_MAX} 次`}）`;
    await db.run('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', c.seq, at, 'system', '系統', line);
    // 平台自動發：訊息要有作者，借卡片負責人的名義（不能是收件人自己）；沒有合適的人就只記在卡上
    const people = loaded.people, ok = id => people.get(id)?.status === 'active' && projectsOf(people.get(id)).includes(c.project) && !to.includes(id);
    const author = [c.owner_id, ...people.keys()].find(ok);
    if (to.length && author) await createMessage({}, people.get(author), { project: c.project, text: `[通知] ${key(c)} ${line}，請看一下。\n（平台自動提醒）`, recipientIds: to, replyFrom: [to[0]], requestId: `flowv2_${ev}_${c.seq}_${s.stepId}_${round}_${s.timeout.since}` }, { systemNotice: true })
      .catch(e => console.error('flow timeout notice failed:', e.message));
    return 1;
  }
  // 「要你處理」：提醒 3 次還沒動、找的人是我的步驟（標紅）
  route('GET', '/api/flow-v2/overdue', async ({ ctx, me }) => {
    const mine = (await v2Projects()).filter(p => projectsOf.joined(me).includes(p));
    if (!mine.length) return { items: [] };
    const cards = await db.all(`SELECT DISTINCT c.* FROM card_step_events e JOIN cards c ON c.seq = e.card_seq WHERE e.ev = 'timeout' AND e.round = ? AND c.project IN (${mine.map(() => '?').join(',')}) AND c.status IN ${OPEN} ORDER BY c.seq DESC LIMIT 50`, REMIND_MAX, ...mine);
    const items = [];
    for (const c of cards) for (const s of (await approvals.cardWorkflow(c, ctx, null, me))?.steps || []) {
      if (s.timeout?.red && (await whoIds(ctx, c, s.timeout.notify || null)).includes(me.id)) items.push({ cardId: key(c), title: c.title, project: c.project, stepId: s.stepId, name: s.name, timeout: s.timeout });
    }
    return { items };
  });
  route('GET', '/api/flow-v2/delegated', async ({ ctx, me }) => {
    if (me.kind !== 'human') return { items: [] };
    const projects = (await v2Projects()).filter(project => projectsOf.joined(me).includes(project) && !roIn(me, project));
    if (!projects.length) return { items: [] };
    const principals = await delegationPrincipals(db, ctx, me.id, Date.now());
    if (!principals.length) return { items: [] };
    const participants = [...new Set([me.id, ...principals])];
    const cards = await db.all(`SELECT c.* FROM card_flows f JOIN cards c ON c.seq = f.card_seq
      WHERE c.project IN (${projects.map(() => '?').join(',')}) AND c.status IN ${OPEN}
        AND EXISTS (SELECT 1 FROM json_array_elements_text(?::json) AS ids(value) WHERE f.state ILIKE ids.value ESCAPE '!')
      ORDER BY c.seq DESC LIMIT 40`, ...projects, JSON.stringify(participants.map(id => `%"${likeEsc(id)}"%`)));
    const people = await peopleMap(ctx), items = [];
    for (const card of cards) for (const s of (await approvals.cardWorkflow(card, ctx, null, me))?.steps || []) {
      const checks = (s.conditions || []).filter(condition => condition.canDecide && condition.delegates?.length);
      if (s.decision?.canChoose && !s.decision.chosen && s.decision.delegates?.length) checks.push(s.decision);
      for (const condition of checks) {
        const record = condition.delegates.find(item => item.delegationId && (item.actorId === me.id || item.ownerId === me.id));
        if (!record) continue;
        const onBehalf = record.actorId === me.id;
        items.push({ cardId: key(card), title: card.title, project: card.project, stepId: s.stepId, actionId: condition.id || 'choose',
          protected: condition.type === 'protect', ...(onBehalf ? { owner: people.get(record.ownerId)?.name } : { delegate: people.get(record.actorId)?.name }) });
      }
    }
    return { items };
  });
  const qa = registerFlowQa({ route, db, approvals, after, v2Projects, ready, cardOf, stepOf, log, managers, key, projectsOf, projectName, peopleMap, assertWritable, createMessage, ApiError, invalid, readJson, nowIso, logArgs });
  return { createFlowLock, manualFlowStatus, after, reviewed, remindTimeouts, remindQa: qa.remind };
}
