// 每人同意紀錄與每卡流程進度
// 同意由伺服器算：所屬／符合資格的人類回覆請示才記；同一人回幾次都只算 1 位；綁動作、程式庫、SHA。AI 不能代人同意。
import * as cardState from './card-state.js';
import { afterSteps, askFirst, byProtect } from './flow-guide-todo.ts';
import { flowText, notReadyText } from './flow-guide.ts';
import { BUILTIN_COMPLETION, ownersOf, WRITTEN } from './flow-select.ts';
import { actionNext } from './flow-qa.js';
import { choicesOf, protectSha, resetsOf, lastEscalation, stepTimeout } from './flow-progress.ts';
import { routeTo, hasV2, isV2, PROTECT_ACTIONS } from './flow-rules.ts';
import { computeV2 } from './flow-state.ts';
import { DB_CHILD_SQL } from './card-db.js';
import { textCondition } from './db/client.ts';
import { flowSkillCatalog, resolveFlowSkills, skillUse, skillUseWrites, withSkillInstallation } from './flow-skills.ts';
import { JUDGE_ONLINE_MS } from './flow-judge.ts';
import { COLLECTION_BASE } from './flow-collection-urgent.js';
import { parentFlow } from './card-parents.ts';
import { flowStatus, closedByHand, manualStatus, afterManualClose } from './flow-status.ts';
import { activeDelegations, approvalEvent } from './flow-delegation.js';
import { everClaimed } from './card-team.ts';

const ACTION = { commit: 'commit', push: 'pushMain', 部署: 'deploy', 正式庫遷移: 'migrate' };
// 請示一動作一行：「請同意 push：<40 碼 SHA>（程式庫名稱）」；程式庫可省略（專案只有一個庫時）。commit 也一樣，版本可以是 40 碼 SHA／tree 或 64 碼指紋
const ASK_RE = /^[ \t]*(?:[-*•][ \t]*)?請同意[ \t]*(commit|push|部署|正式庫遷移)[ \t]*[:：][ \t]*`?([0-9a-f]{40}(?:[0-9a-f]{24})?)`?[ \t]*(?:[（(][ \t]*([^）)\n]{1,80}?)[ \t]*[）)])?[ \t]*$/gm;
// 回覆逐行看、整行要完全符合：「同意 push：<40 碼 SHA>（程式庫）」；只有第一行可以帶 [回覆]／代答前綴。引用、否定、SHA 多一碼都不算
const LINE_RE = /^同意[ \t]*(commit|push|部署|正式庫遷移)[ \t]*[:：][ \t]*`?([0-9a-f]{40}(?:[0-9a-f]{24})?)`?(?:[ \t]*[（(][ \t]*([^）)\n]{1,80}?)[ \t]*[）)])?[ \t]*$/;
const PREFIX_RE = /^\[回覆\][ \t]*(?:(?:代答|代為暫緩)（[^）\n]{1,30}）[:：]?[ \t]*)?/;
const replyLines = text => { const lines = String(text || '').split(/\r?\n/).map(l => l.trim()); if (lines.length) lines[0] = lines[0].replace(PREFIX_RE, ''); return lines; };
// 真的是打字回「同意照辦」：第一行就是這四個字（後面可以接句號再寫想法）
export const typedOk = text => /^同意照辦(?:$|[。．.，,；;！!\s])/.test(replyLines(text)[0] || '');
const CLOSED = new Set(['已封存']);
const isAsk = text => /^\s*\[需確認\]/.test(text || '');
const SHA_BOUND = new Set(['commit', 'pushMain', 'deploy', 'migrate']); // 要綁確切版本的動作（執行授權）；commit 也要，不再從字面猜
const EARLY = 'early'; // approvals 裡的提示列：卡片那一步還沒輪到就先同意（不算同意，repo＝動作、target＝那則回覆）
const TYPED_OK = 'typedOk'; // approvals 裡的提示列：打字「同意照辦」碰到上線三項（不算同意，target＝那則回覆）
const norm = url => String(url || '').trim().replace(/\/+$/, '').toLowerCase();
const BUILTIN = new Set(BUILTIN_COMPLETION);
const SHA40 = /^[0-9a-f]{40}$/;
// 要審查的步驟標「不用審」（符合它設的不用審條件）時，原因前面加這個記號存在 card_steps.reason（不改表）
export const NO_REVIEW = '不用審：';
// 撤回同意＝同一個人在這一步之前按的都不算
const withdrawnLater = (events, e) => events.some(w => w.ev === 'withdraw' && w.by_id === e.by_id && w.seq > e.seq);
const isNoReview = m => !!m && m.status === 'done' && String(m.reason || '').startsWith(NO_REVIEW);
// 某一步的所有前置（含間接）
function ancestorsOf(flow, id) {
  const byId = new Map(flow.steps.map(s => [s.id, s])), out = new Set();
  const walk = k => { for (const d of byId.get(k)?.dependsOn || []) if (!out.has(d)) { out.add(d); walk(d); } };
  walk(id);
  return out;
}

// 一則請示要同意的項目：commit／push／部署／遷移各一行，沒有這種行就不是請示（只提到 commit、提交不算）
export function askItems(text, repos = []) {
  if (!isAsk(text)) return [];
  const out = [], seen = new Set();
  for (const x of String(text).matchAll(ASK_RE)) {
    const label = (x[3] || '').trim();
    const repo = label ? repos.find(r => r.name === label || norm(r.url) === norm(label)) : repos.length === 1 ? repos[0] : null;
    if (x[2].length !== 40 && x[1] !== 'commit') continue; // 64 碼指紋只給 commit
    const item = { act: x[1], action: ACTION[x[1]], sha: x[2], repo: repo ? repo.url : '', repoName: repo ? repo.name || repo.url : label };
    const key = item.action + '|' + item.repo + '|' + item.sha;
    if (!seen.has(key)) { seen.add(key); out.push(item); }
  }
  return out;
}

// 人類的回覆同意了哪幾項：「同意 push：SHA（程式庫）」只同意那一行；打字的「同意照辦」「同意 commit」都不算
// 同意行要對到動作、完整 SHA 與程式庫：寫了程式庫就要是同一個；沒寫只有在這則請示裡這個動作＋SHA 只有一項時才算，多庫分不出來就不入帳
export function repliedItems(replyText, items, repos = []) {
  const repoOf = label => repos.find(r => r.name === label || norm(r.url) === norm(label))?.url || null;
  const lines = replyLines(replyText).map(l => LINE_RE.exec(l)).filter(Boolean).map(x => ({ action: ACTION[x[1]], sha: x[2], label: (x[3] || '').trim() }));
  const same = (l, i) => l.action === i.action && l.sha === i.sha;
  // 請示這一項要認得出是哪個庫（單庫用預設）；多庫沒寫庫名、寫了認不出的庫都不入帳。專案沒設程式庫時只認沒寫庫名的請示
  const known = i => !!i.repo || (!repos.length && !i.repoName);
  // 寫了庫名就要認得出是專案裡的哪個庫，而且跟這一項同一個；沒寫只有這個動作＋SHA 在請示裡只有一項時才算
  const hit = i => known(i) && lines.some(l => same(l, i) && (l.label
    ? !!repoOf(l.label) && repoOf(l.label) === i.repo
    : items.filter(j => same(l, j)).length === 1));
  // 都是執行授權：只認寫明的同意行（按鈕送的就是），打字的「同意照辦」不算（commit）
  return items.filter(hit);
}

export function registerApprovals({ releaseBatches, orm, db, route, peopleMap, projectsOf, roIn, roleNamesIn = p => [p.role_key, p.role].filter(Boolean), memberReady = async () => {}, reposMap, workflowOf, reviewOf, cardSeqByKey, cardKey = c => 'C-' + (c.seq + 100), agentDir = p => `${p.role_key || 'AI'}_${p.code}`, assertWritable, ApiError, invalid, readJson, nowIso, isManager, v2On = async () => false, v2Projects = async () => [], projectActionWaivers = async () => null }) {
  let v2hooks = null; // 缺件退回／轉負責人由 flow-v2 的卡片 API 提供（setV2Hooks 掛上）
  const humansOf = (people, project) => [...people.values()].filter(p => p.kind === 'human' && p.status === 'active' && projectsOf(p).includes(project) && !roIn(p, project)).map(p => p.id);
  const repoItems = async project => (await reposMap())[project]?.items || [];
  const nameOf = (people, id) => ({ participantId: id, name: people.get(id)?.name || '?' });

  // 誰的同意算數、要幾位：照設定的流程就看該動作那一步；沒套流程照舊只認發請示的 AI 的所屬人類
  // 鎖了新版流程的卡（v2＝{ flow 快照, leads, requester }）：平台保護只認那一步「@誰 同意」寫的人，沒寫就專案負責人
  function ruleOf(definition, card, action, author, people, project, exceptions = [], v2 = null) {
    const flow = v2?.flow || (definition?.mode === 'configured' ? releaseBatches.flowFor(definition, card || {}, exceptions) : null);
    const step = flow?.steps.find(s => s.action === action);
    if (v2 && step && isV2(step)) {
      const members = humansOf(people, project);
      const who = (step.conditions?.pass || []).filter(x => x.type === 'approve').flatMap(x => x.who || []);
      const ids = who.flatMap(o => o.kind === 'person' ? [o.id] : o.kind === 'lead' ? v2.leads : o.kind === 'requester' ? (v2.requester ? [v2.requester] : v2.leads)
        : members.filter(id => roleNamesIn(people.get(id), project).includes(o.id)));
      return { need: step.approval?.required ? step.approval.count : 0, eligible: [...new Set(who.length ? ids : v2.leads)].filter(id => members.includes(id)), stepId: step.id, allowAuthor: true };
    }
    if (!step) {
      const owner = author?.kind === 'ai' ? author.owner_id : null;
      return { need: 1, eligible: owner ? [owner] : humansOf(people, project), stepId: null };
    }
    const a = step.approval;
    const authors = new Set([card?.owner_id, ...flow.steps.filter(s => s.action === 'develop').flatMap(ownersOf).filter(o => o.kind === 'person').map(o => o.id)].filter(Boolean));
    const members = humansOf(people, project); // 每次重算：設定後離開專案、停用或變唯讀的人不算
    const pool = (a.eligibleIds.length ? a.eligibleIds.filter(id => members.includes(id)) : members)
      .filter(id => a.allowAuthor || !authors.has(id));
    return { need: a.required ? a.count : 0, eligible: pool, stepId: step.id, allowAuthor: a.allowAuthor };
  }

  async function v2Who(ctx, people, c, flow) {
    const humans = humansOf(people, c.project), leads = [];
    for (const id of humans) if (await isManager(ctx, people.get(id), c.project)) leads.push(id);
    const maker = people.get(c.created_by), requester = maker?.kind === 'ai' ? maker.owner_id : c.created_by; // 提出的人：同 v2State
    return { flow, leads, requester: humans.includes(requester) ? requester : null };
  }

  function summary(item, rule, rows, people) {
    // item.any：卡片這一步的同意，掛在這張卡的請示裡同意過這個動作就算（不分哪個 SHA）
    const mine = rows.filter(r => r.action === item.action && (item.any || (r.repo === item.repo && r.target === item.sha)));
    const ids = [...new Set(mine.map(r => r.participant_id))];
    const counted = ids.filter(id => rule.eligible.includes(id));
    const have = counted.length;
    return {
      action: item.action, ...(item.sha ? { sha: item.sha } : {}), ...(item.repo || item.repoName ? { repo: item.repo, repoName: item.repoName } : {}),
      have, need: rule.need, done: have >= rule.need,
      by: counted.map(id => nameOf(people, id)),
      ...(ids.length > counted.length ? { notCounted: ids.filter(id => !counted.includes(id)).map(id => nameOf(people, id)) } : {}),
      missing: have >= rule.need ? [] : rule.eligible.filter(id => !counted.includes(id)).slice(0, 10).map(id => nameOf(people, id)),
    };
  }

  // 一批訊息裡的請示附上 approvals（只算 [需確認]，其他訊息不多查）
  async function forMessages(ctx, rows) {
    const asks = rows.filter(m => isAsk(m.text));
    if (!asks.length) return new Map();
    await memberReady(); // 誰能同意要排除唯讀的人
    const ids = asks.map(m => m.id);
    const [recs, links, batches] = await Promise.all([
      db.all('SELECT message_id, action, repo, target, participant_id FROM approvals WHERE message_id = ANY(?)', ids),
      db.all('SELECT cm.message_id, c.seq, c.proj_no, c.type, c.owner_id, c.created_by, c.project, cf.snapshot FROM card_msgs cm JOIN cards c ON c.seq = cm.card_seq LEFT JOIN card_flows cf ON cf.card_seq = c.seq WHERE cm.message_id = ANY(?)', ids),
      releaseBatches.batchRows(asks),
    ]);
    const people = await peopleMap(ctx);
    const cardOf = new Map(links.map(l => [l.message_id, l]));
    const [defs, repos] = await Promise.all([workflowOf([...new Set(asks.map(m => m.project).filter(Boolean))]), reposMap()]); // 程式庫設定整批讀一次
    const seqs = [...new Set(links.filter(l => defs[asks.find(a => a.id === l.message_id)?.project]?.mode === 'configured').map(l => l.seq))];
    const exceptions = new Map(await Promise.all(seqs.map(async seq => [seq, await releaseBatches.except(seq)])));
    const v2cards = new Map();
    for (const l of links) {
      if (v2cards.has(l.seq) || !l.snapshot || !await v2On(l.project)) continue;
      let snap = null; try { snap = JSON.parse(l.snapshot); } catch {}
      if (hasV2(snap)) v2cards.set(l.seq, await v2Who(ctx, people, l, snap));
    }
    // 推、部署：卡上這一步交的 SHA，請示上也標出版本對不上（卡片那邊照樣擋）
    // 卡上平台保護按的同意跟請示是同一筆，一起讀（只讀有平台保護請示的新版流程卡）
    const wanted = new Set(asks.flatMap(m => askItems(m.text, repos[m.project]?.items || []).length ? links.filter(l => l.message_id === m.id).map(l => l.seq) : []));
    const shaSeqs = [...v2cards.keys()].filter(seq => wanted.has(seq));
    const shaEvents = shaSeqs.length ? await db.all("SELECT card_seq, seq, step_id, condition_id, ev, value, by_id, at FROM card_step_events WHERE card_seq = ANY(?) AND (ev IN ('report', 'back', 'version', 'jump') OR condition_id = 'sys') ORDER BY seq", shaSeqs) : [];
    // 這則請示的這一項，對到哪些卡上的平台保護步驟、卡上按過誰（綁同一個版本、退回與撤回的不算）
    const sameRecord = (m, i) => {
      const out = { steps: [], rows: [], withdrawn: [] };
      if (!PROTECT_ACTIONS.has(i.action)) return out;
      for (const l of links.filter(x => x.message_id === m.id)) {
        const w = v2cards.get(l.seq);
        if (!w || !asksThisCard(l, m.text)) continue;
        const events = shaEvents.filter(e => e.card_seq === l.seq), resets = resetsOf(events);
        for (const step of w.flow.steps.filter(s => s.action === i.action)) {
          const at = { cardId: cardKey(l), stepName: step.name };
          out.steps.push(at);
          const live = events.filter(e => e.step_id === step.id && e.condition_id === 'sys' && e.seq > (resets.seq.get(step.id) || 0));
          for (const e of live) {
            const vote = approvalEvent(e.value);
            if (e.ev === 'approve' && vote.sha === i.sha && !withdrawnLater(live, e)) out.rows.push({ ...at, participant_id: vote.onBehalf || e.by_id, actor: e.by_id, at: e.at });
            if (e.ev === 'withdraw' && e.value === i.sha) out.withdrawn.push({ ...at, participant_id: e.by_id, at: e.at });
          }
        }
      }
      return out;
    };
    const reported = (seq, action) => {
      const w = v2cards.get(seq), step = w?.flow.steps.find(s => s.action === action);
      if (!step) return null;
      const events = shaEvents.filter(e => e.card_seq === seq);
      return shaOf({ v2: { events }, flow: w.flow }, step, resetsOf(events));
    };
    const out = new Map();
    for (const m of asks) {
      const items = askItems(m.text, repos[m.project]?.items || []);
      if (!items.length) continue;
      const author = people.get(m.author_id);
      if (author?.kind !== 'ai') continue; // 只算 AI 的請示：人類之間的 [需確認] 不是授權
      const mine = recs.filter(r => r.message_id === m.id);
      // 打字回「同意照辦」但沒寫同意行：上線三項不算，標出是哪則回覆，網頁在那則回覆下提示要按按鈕
      const typed = mine.filter(r => r.action === TYPED_OK).map(r => ({ replyId: r.target, by: nameOf(people, r.participant_id) }));
      const batch = releaseBatches.approvalState(m.text, m.project, batches, items);
      const card = cardOf.get(m.id);
      out.set(m.id, items.map(i => {
        const same = sameRecord(m, i), onCard = batch?.valid === false ? [] : same.rows;
        const rule = ruleOf(defs[m.project], card, i.action, author, people, m.project, exceptions.get(card?.seq), v2cards.get(card?.seq));
        const x = summary(i, rule, batch?.valid === false ? [] : [...mine, ...onCard.map(r => ({ action: i.action, repo: i.repo, target: i.sha, participant_id: r.participant_id }))], people);
        if (same.steps.length) x.card = same.steps[0];
        const pressed = onCard.filter(r => rule.eligible.includes(r.participant_id));
        if (pressed.length) x.onCard = pressed.map(r => ({ cardId: r.cardId, stepName: r.stepName, ...nameOf(people, r.actor), ...(r.actor !== r.participant_id ? { onBehalf: r.participant_id } : {}), at: r.at }));
        const gone = same.withdrawn.at(-1);
        if (gone && !x.done) x.withdrawn = { cardId: gone.cardId, stepName: gone.stepName, ...nameOf(people, gone.participant_id), at: gone.at };
        if (batch) {
          x.batch = batch;
          if (!batch.valid) return { ...x, done: false };
        }
        const early = mine.filter(r => r.action === EARLY && r.repo === i.action).map(r => ({ replyId: r.target, by: nameOf(people, r.participant_id) }));
        const want = card && ['pushMain', 'deploy'].includes(i.action) ? reported(card.seq, i.action) : null;
        if (want && !items.some(j => j.action === i.action && j.sha === want)) return { ...x, done: false, shaMismatch: { asked: [i.sha], reported: want } };
        return { ...x, ...(SHA_BOUND.has(i.action) && !x.done && typed.length ? { typedOkIgnored: typed } : {}), ...(!x.done && early.length ? { earlyIgnored: early } : {}) };
      }));
    }
    return out;
  }

  // 人類回覆請示：照回覆內容記同意（按鈕送的、自己打的都算）。誰都能回，但只有符合資格的人才算進 have
  async function assertBatchReply(askRow, text) {
    if (!releaseBatches.hasReference(askRow.text) || !replyLines(text).some(line => LINE_RE.test(line))) return;
    const rows = await releaseBatches.batchRows([askRow]);
    const refs = askItems(askRow.text, await repoItems(askRow.project));
    const batch = releaseBatches.approvalState(askRow.text, askRow.project, rows, refs);
    if (batch?.valid === false) throw new ApiError(409, 'BATCH_APPROVAL_VOID', '批次請示已作廢，請等最新版本重新請示');
  }
  async function cardsOfAsk(askRow) {
    const cards = await db.all('SELECT DISTINCT c.* FROM card_msgs cm JOIN cards c ON c.seq = cm.card_seq WHERE cm.message_id = ?', askRow.id);
    const seen = new Set(cards.map(c => c.seq));
    const refs = [...new Set(String(askRow.text || '').match(/\b(?:C-\d{3,}|[A-Z]{2,5}-\d+)\b/g) || [])];
    if (refs.length && askRow.project) {
      const projCards = await db.all("SELECT * FROM cards WHERE project = ? AND status != '已封存'", askRow.project);
      for (const c of projCards) {
        if (!seen.has(c.seq) && (refs.includes(cardKey(c)) || (c.legacy_id && refs.includes(c.legacy_id)))) {
          seen.add(c.seq);
          cards.push(c);
        }
      }
    }
    return cards;
  }
  // 這則掛的卡，那一步都還沒輪到：提交＝前面沒做完；推、部署、遷移＝提交沒做完。有一張輪到了就照算
  async function earlyActions(items, askRow) {
    const out = new Set(), want = [...new Set(items.map(i => i.action))].filter(a => SHA_BOUND.has(a));
    if (!want.length) return out;
    const cards = await cardsOfAsk(askRow), seen = new Map(want.map(a => [a, []]));
    for (const c of cards) {
      if (!asksThisCard(c, askRow.text)) continue;
      const f = await loadFlow(c, {});
      if (!f.flow) continue;
      const steps = (await cardWorkflow(c, {}, f))?.steps || [], resets = resetsOf(f.v2?.events || []);
      for (const a of want) for (const s of f.flow.steps.filter(x => x.action === a)) {
        const cur = steps.find(x => x.stepId === s.id);
        if (!cur || cur.status === 'notRun') continue;
        seen.get(a).push(a === 'commit' ? cur.status === 'pending' : readySince(f, s, resets) === null);
      }
    }
    for (const [a, list] of seen) if (list.length && list.every(Boolean)) out.add(a);
    return out;
  }
  async function recordReply(me, reply, askRow, ctx = {}) {
    if (me.kind !== 'human' || !askRow || !isAsk(askRow.text) || askRow.author_id === me.id) return;
    const repos = await repoItems(askRow.project);
    const asked = askItems(askRow.text, repos);
    const batch = releaseBatches.approvalState(askRow.text, askRow.project, await releaseBatches.batchRows([askRow]), asked);
    if (batch?.valid === false) return;
    const items = repliedItems(reply.text, asked, repos);
    // 打字「同意照辦」碰到上線三項：不入帳，但記下這則回覆，讓請示與網頁明白顯示「沒算」
    const typed = typedOk(reply.text) && asked.some(i => SHA_BOUND.has(i.action) && !items.includes(i));
    const early = await earlyActions(items, askRow);
    const rows = [...items.filter(i => !early.has(i.action)).map(i => [i.action, i.repo, i.sha]), ...[...early].map(a => [EARLY, a, reply.messageId]), ...(typed ? [[TYPED_OK, '', reply.messageId]] : [])];
    if (rows.length) await db.batch(rows.map(([action, repo, target]) => ['INSERT INTO approvals (message_id, reply_id, project, action, repo, target, participant_id, at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
      [askRow.id, reply.messageId, askRow.project || null, action, repo, target, me.id, reply.createdAt]]));
    if (!rows.length && !typedOk(reply.text)) return;
    if (!await v2On(askRow.project)) return;
    const cards = await cardsOfAsk(askRow);
    const pending = new Map(cards.map(c => [c.seq, null]));
    const note = await flowNoteOf(me, reply, askRow, items, early, cards, pending, ctx);
    for (const [seq, previous] of pending) await syncFlow(seq, ctx, previous);
    return note;
  }
  // 在訊息上按同意之後，算進卡片流程了沒，當場告訴人：
  // counted＝算了（那一步過了／點頭了）；recorded＝先記下來（做的人還沒標完成，版本沒變就算）；notCounted＝沒算＋原因＋要去哪一步按
  // 一般的點頭（不是提交、推、部署）：打字或按「同意照辦」，那張卡正好只有一關在等你點頭，就替你在那一關點頭（記從哪則訊息按的）
  async function flowNoteOf(me, reply, askRow, items, early, cards, pending, ctx) {
    const out = { counted: [], recorded: [], notCounted: [] };
    const acts = new Set(items.map(i => i.action).filter(a => PROTECT_ACTIONS.has(a)));
    for (const c of cards) {
      if (!asksThisCard(c, askRow.text) || CLOSED.has(c.status)) continue;
      const f = await loadFlow(c, ctx);
      if (!f.flow || !f.v2) continue;
      const wf = await cardWorkflow(c, ctx, f, me), key = cardKey(c), link = s => `/#card/${encodeURIComponent(key)}${s?.stepId ? `?step=${encodeURIComponent(s.stepId)}` : ''}`;
      pending.delete(c.seq);
      const at = s => ({ cardId: key, stepId: s.stepId, stepName: s.name, link: link(s) });
      const prot = s => (s.conditions || []).find(x => x.type === 'protect' && x.approval);
      for (const a of acts) {
        const steps = wf.steps.filter(s => s.action === a && s.status !== 'notRun' && !s.branch && prot(s));
        if (!steps.length) continue;
        if (early.has(a)) { for (const s of steps) out.notCounted.push({ ...at(s), reason: 'early', text: '還沒輪到這一步：前面做完再按才算' }); continue; }
        for (const s of steps) {
          const p = prot(s).approval;
          if (!(prot(s).eligible || []).some(b => b.participantId === me.id)) { out.notCounted.push({ ...at(s), reason: 'notApprover', text: '你不在這一步能同意的人裡' }); continue; }
          if (p.shaMismatch || !p.by.some(b => b.participantId === me.id)) { if (s.status !== 'done' && s.status !== 'skipped') out.notCounted.push({ ...at(s), reason: 'version', text: '版本對不上：請示的版本跟卡上這一步的不一樣' }); continue; }
          (s.phase === 'done' || s.phase === 'pass' || s.status === 'done' ? out.counted : out.recorded).push(at(s));
        }
      }
      if (!typedOk(reply.text)) continue;
      const waiting = wf.steps.filter(s => !acts.has(s.action) || !prot(s)).flatMap(s => (s.conditions || []).filter(x => x.type === 'approve' && x.canDecide).map(x => ({ s, x })));
      if (waiting.length > 1) { out.notCounted.push({ cardId: key, stepId: null, stepName: waiting.map(w => w.s.name).join('、'), link: link(), reason: 'two', text: '這張卡同時有兩關在等你，分不出是哪一關：請到卡片上按' }); continue; }
      if (!waiting.length) {
        if (acts.size) continue;
        const upcoming = wf.steps.filter(s => s.status === 'pending' && !s.branch && (s.conditions || []).some(x => x.type === 'approve'));
        const next = upcoming.length === 1 ? upcoming[0] : null;
        out.notCounted.push(next
          ? { ...at(next), reason: 'early', text: '還沒輪到這一步：前面做完再到卡片上按' }
          : { cardId: key, stepId: null, stepName: '', link: link(), reason: 'noMatchingStep', text: '目前沒有能用這則訊息同意的步驟，請查看卡片流程' });
        continue;
      }
      const { s, x } = waiting[0];
      await db.run('INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)', c.seq, s.stepId, x.id, 'approve', null, JSON.stringify({ via: 'message', messageId: reply.messageId }), null, me.id, nowIso());
      const seq = (await db.get('SELECT seq FROM messages WHERE id = ?', reply.messageId))?.seq;
      await db.run('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', c.seq, nowIso(), me.id, '網頁', `流程「${s.name}」點頭（${x.id}，從第 ${seq ?? '?'} 則訊息按）`);
      pending.set(c.seq, f); // 新的點頭事件還沒算進狀態。
      out.counted.push(at(s));
    }
    return out.counted.length || out.recorded.length || out.notCounted.length ? Object.fromEntries(Object.entries(out).filter(([, v]) => v.length)) : null;
  }

  // 這張卡流程要用的資料一次讀齊（進度顯示與標記步驟共用，判斷才會一致）
  const readRows = queries => db.readBatch
    ? db.readBatch(queries)
    : Promise.all(queries.map(([sql, args]) => db.all(sql, ...args)));
  // 沒人設過＝不確定，照「有動資料庫」走（結案的卡維持原樣）；子卡有動，母卡一定走
  function sizeOf(c, row, dbChild) {
    const size = row ? { size: row.size, touchesDb: !!row.touches_db, by: row.by_id, at: row.at, set: true }
      : { size: 'major', touchesDb: !['已完成', '已封存', '已取消'].includes(c.status), set: false };
    return dbChild ? { ...size, touchesDb: true, basis: cardKey(dbChild) } : size;
  }
  async function loadFlow(c, ctx, previous = null) {
    const [definition, exceptions, , v2Enabled] = await Promise.all([
      previous ? previous.definition : workflowOf([c.project], ctx).then(definitions => definitions[c.project]),
      previous ? previous.exceptions : releaseBatches.except(c.seq),
      previous ? null : memberReady(), // 唯讀名單、專案角色先載入
      v2On(c.project),
    ]);
    let flow = definition?.mode === 'configured' ? releaseBatches.flowFor(definition, c, exceptions) : null;
    // 開關打開才讀新表；卡片第一次用到新版流程時鎖版本（快照），之後照鎖的跑。開關關著＝完全照舊
    let v2 = null;
    if (v2Enabled) {
      let lock = await db.get('SELECT * FROM card_flows WHERE card_seq = ?', c.seq), fresh = false;
      if (lock?.flow_id === '') return { definition, flow: null, exceptions, manual: true };
      if (!lock && hasV2(flow)) {
        fresh = true;
        await db.run('INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, from_step, set_by, at) VALUES (?,?,?,?,?,?,?) ON CONFLICT (card_seq) DO NOTHING', c.seq, flow.id, definition.revision, JSON.stringify(flow), null, 'system', nowIso());
        lock = await db.get('SELECT * FROM card_flows WHERE card_seq = ?', c.seq);
      }
      const snap = lock ? JSON.parse(lock.snapshot) : null;
      if (hasV2(snap)) {
        // 專案流程改過、這張卡對到的流程跟鎖的不一樣＝有新版（照舊版走，專案負責人可換）
        // 比的是卡片鎖的那一條（可能換過流程，不一定是類型對到的那條）；那條不見了＝gone
        const own = definition?.flows.find(f => f.id === snap.id);
        const newer = !own ? { from: lock.revision, to: definition.revision, gone: true } : lock.revision < definition.revision && hasV2(own) && JSON.stringify(own) !== lock.snapshot ? { from: lock.revision, to: definition.revision } : null;
        const upgradedFromCollection = !!snap?.collection;
        flow = parentFlow(snap);
        const [events, [size], [dbChild]] = await readRows([
          ['SELECT * FROM card_step_events WHERE card_seq = ? ORDER BY seq', [c.seq]],
          ['SELECT size, touches_db, by_id, at FROM card_sizes WHERE card_seq = ? ORDER BY seq DESC LIMIT 1', [c.seq]],
          [DB_CHILD_SQL, [c.seq, c.project, c.project]],
        ]);
        v2 = { lock, fresh, newer, ...(upgradedFromCollection ? { upgradedFromCollection: true } : {}), events: afterManualClose(events), size: sizeOf(c, size, dbChild) };
      }
    }
    if (!flow) return { definition, flow: null, exceptions };
    const needDiff = flow.steps.some(s => BUILTIN.has(s.completion)) || !!v2; // 有內建動作才讀送審比較，其他卡不多讀
    // 找請示（兩條掃訊息的 LIKE 查詢）只在流程有要人同意的步驟時才查；沒有的卡 rule.need 一律 0，用不到（PLAT-635）
    const needAsks = flow.steps.some(s => s.approval?.required);
    const key = cardKey(c), leg = c.legacy_id || '';
    const queries = [
      ['SELECT step_id, name, status, revision, reason, sha, by_id, at FROM card_steps WHERE card_seq = ? AND flow_id = ?', [c.seq, flow.id]],
    ];
    if (needAsks) queries.push(
      ["SELECT DISTINCT a.message_id, a.action, a.repo, a.target, a.participant_id, a.at, m.text AS _msg_text, cm.card_seq AS _linked FROM approvals a JOIN messages m ON m.id = a.message_id LEFT JOIN card_msgs cm ON cm.message_id = a.message_id AND cm.card_seq = ? WHERE cm.card_seq IS NOT NULL OR (m.project = ? AND m.text ILIKE '%[需確認]%' AND (m.text ILIKE ? OR (? != '' AND m.text ILIKE ?)))", [c.seq, c.project, `%${key}%`, leg, `%${leg}%`]],
      ["SELECT DISTINCT m.id, m.text, m.author_id, m.created_at, m.seq, cm.card_seq AS _linked FROM messages m LEFT JOIN card_msgs cm ON cm.message_id = m.id AND cm.card_seq = ? WHERE m.text ILIKE '%[需確認]%' AND (cm.card_seq IS NOT NULL OR (m.project = ? AND (m.text ILIKE ? OR (? != '' AND m.text ILIKE ?)))) ORDER BY m.seq DESC LIMIT 50", [c.seq, c.project, `%${key}%`, leg, `%${leg}%`]],
    );
    if (needDiff) queries.push(
      ['SELECT round_id, version, manifest FROM review_change_sets WHERE card_seq = ?', [c.seq]],
      ["SELECT DISTINCT message_id, version, actor_id, at FROM card_reviews WHERE card_seq = ? AND ev = 'request' ORDER BY at DESC", [c.seq]],
    );
    const rows = readRows(queries).then(([savedMarks, ...rest]) => { // 查詢省掉的位置補空陣列，後面照原樣取
      const [rawRecs = [], rawAsks = []] = needAsks ? rest.splice(0, 2) : [];
      return [savedMarks, rawRecs, rawAsks, ...rest];
    });
    const [people, [savedMarks, rawRecs, rawAsks, sets = [], requests = []], repos, reviewResult, waivers] = await Promise.all([
      previous?.people ?? peopleMap(ctx),
      rows,
      previous ? previous.repos : reposMap().then(all => all[c.project]?.items || []),
      reviewOf(c, ctx, async () => reviewStepFrom(flow, v2?.events || [], (await rows)[0]))
        .then(review => ({ review }), () => null),
      v2 && flow.steps.some(s => PROTECT_ACTIONS.has(s.action) && isV2(s)) ? projectActionWaivers(c.project, ctx) : null,
    ]);
    const recs = rawRecs.filter(r => r._linked != null || asksThisCard(c, r._msg_text));
    const asks = rawAsks.filter(a => a._linked != null || asksThisCard(c, a.text)).slice(0, 30);
    const batches = await releaseBatches.batchRows(asks);
    const marks = v2 && !closedByHand(v2.events) ? savedMarks.filter(mark => !(mark.status === 'skipped' && mark.reason?.startsWith('直接結案略過：'))) : savedMarks;
    const v2who = v2 ? await v2Who(ctx, people, c, flow) : null;
    return { definition, flow, people, marks, recs, asks, repos, review: reviewResult?.review ?? null, reviewResult, sets, requests, batches, exceptions, v2, v2who, waivers };
  }

  // 審查規則用的「要審的那一步」：undefined＝卡片沒套設定好的流程（照審查頁）；null＝流程沒有步驟要審。
  // 提交之前（含間接前置）的步驟優先；那一步標了不用審就換下一個要審的，都標了回 skipped
  async function reviewStepOf(c, ctx) {
    const definition = (await workflowOf([c.project], ctx))[c.project];
    if (definition?.mode !== 'configured') return undefined;
    let flow = releaseBatches.flowFor(definition, c, await releaseBatches.except(c.seq));
    if (!flow) return undefined;
    // 鎖了新版流程的卡照鎖的快照；審查條件被負責人放行的步驟當成不用再審
    let events = [];
    if (await v2On(c.project)) {
      const lock = await db.get('SELECT flow_id, snapshot FROM card_flows WHERE card_seq = ?', c.seq);
      if (lock?.flow_id === '') return null;
      const snap = lock ? JSON.parse(lock.snapshot) : null;
      if (hasV2(snap)) { flow = snap; events = await db.all('SELECT * FROM card_step_events WHERE card_seq = ? ORDER BY seq', c.seq); }
    }
    if (!flow.steps.some(s => s.review)) return null;
    const marks = await db.all('SELECT step_id, status, reason, at FROM card_steps WHERE card_seq = ? AND flow_id = ?', c.seq, flow.id);
    return reviewStepFrom(flow, events, marks);
  }

  function reviewStepFrom(flow, events, marks) {
    const commit = flow.steps.find(s => s.action === 'commit');
    const before = commit ? ancestorsOf(flow, commit.id) : new Set();
    const steps = flow.steps.filter(s => s.review).sort((a, b) => Number(before.has(b.id)) - Number(before.has(a.id)));
    if (!steps.length) return null;
    const resets = resetsOf(events), released = s => isV2(s) && s.conditions.pass.some(x => x.type === 'review' && lastEscalation(events, s.id, x.id, resets)?.ev === 'release');
    const validMarks = marks.filter(m => !(resets.at.has(m.step_id) && String(m.at) <= String(resets.at.get(m.step_id)))); // 退回作廢的「不用審」要重標
    const live = steps.find(s => !isNoReview(validMarks.find(m => m.step_id === s.id)) && !released(s));
    const pick = live || steps[0];
    return { id: pick.id, name: pick.name, review: pick.review, beforeCommit: before.has(pick.id), ...(live ? {} : { skipped: true }) };
  }

  // 內建動作「比較已上傳（腳本）」：平台收到這版的比較（aigile-review.mjs 附上的差異；專案沒開上傳 diff 時只有檔名與行數也算）才算完成。
  // 要比的版本：前置步驟（含間接）裡「回報 SHA」標完成時帶的 SHA，取最近的；沒有才用卡上最新一次送審的版本
  function diffUploaded(step, f) {
    const byId = new Map(f.flow.steps.map(s => [s.id, s])), before = new Set();
    const walk = id => { for (const d of byId.get(id)?.dependsOn || []) if (!before.has(d)) { before.add(d); walk(d); } };
    walk(step.id);
    const reported = f.marks.filter(m => before.has(m.step_id) && m.status === 'done' && m.sha && byId.get(m.step_id)?.completion === 'shaReported')
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
    const reqs = new Map(f.requests.map(r => [r.message_id, r]));
    const sets = f.sets.map(x => {
      let m = {};
      try { m = JSON.parse(x.manifest); } catch {}
      if (m.source !== 'local') return null; // 平台自己從 Git 主機抓的差異不算「腳本上傳」
      const r = reqs.get(x.round_id), files = Array.isArray(m.files) ? m.files : [], repos = Array.isArray(m.repositories) ? m.repositories : [];
      return { roundId: x.round_id, version: x.version, shas: [m.sha, ...repos.map(p => p.sha)].filter(Boolean), at: r?.at || m.uploadedAt || '', by: r?.actor_id || m.uploadedBy, upload: m.upload === true,
        repositories: repos.length || 1, files: files.length, added: files.reduce((n, p) => n + (p.added || 0), 0), removed: files.reduce((n, p) => n + (p.removed || 0), 0) };
    }).filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at)));
    // 沒有「回報 SHA」時，要比的是卡上最新的那一版：最新一次送審，或之後只上傳（沒送審）的比較，傳了新版就換新版
    const request = f.requests[0], upload = sets.find(x => x.upload);
    const latest = upload && (!request || String(upload.at) > String(request.at)) ? { version: upload.version, from: 'upload' } : request ? { version: request.version, from: 'review' } : null;
    const target = reported?.sha || latest?.version || null;
    const hit = target ? sets.find(x => x.version === target || x.shas.includes(target)) : null;
    const shown = hit || sets[0];
    return { kind: 'diffUploaded', state: hit ? 'done' : sets.length ? 'stale' : 'waiting', target, targetFrom: reported ? 'step' : latest ? latest.from : null,
      ...(reported ? { targetStep: byId.get(reported.step_id)?.name || reported.step_id } : {}),
      ...(shown ? { uploaded: { roundId: shown.roundId, version: shown.version, repositories: shown.repositories, files: shown.files, added: shown.added, removed: shown.removed, at: shown.at, ...(shown.by ? { by: nameOf(f.people, shown.by) } : {}) } } : {}) };
  }
  // AI 照著做就會跑腳本的那一句：平台帶入代號、卡號、要比的版本。步驟名稱等網頁上填的字不放進來，免得變成 AI 會照跑的指令
  function diffInstruction(c, f, d, me) {
    const code = me?.kind === 'ai' ? agentDir(me) : '<你的 AI 代號>';
    const primary = f.repos.find(r => r.primary) || f.repos[0];
    const base = /^[\w./-]{1,100}$/.test(primary?.branch || '') ? primary.branch : 'main';
    // target 可能是兩庫一起送審的指紋（64 碼，只用來比對送審紀錄），不能當 commit SHA 放進指令
    const sha = SHA40.test(d.target || '') ? d.target : '<這個工作樹要送審的 40 碼 commit SHA>';
    const how = SHA40.test(d.target || '') ? '' : d.target
      ? '\n要比的版本 ' + d.target.slice(0, 12) + '… 是兩個程式庫一起送審的指紋，不是 commit SHA：每個 --repo 填各自工作樹要送審的 40 碼 commit SHA（在那個工作樹跑 git rev-parse HEAD）。'
      : '\n還沒有要比的版本：每個 --repo 填各自工作樹要送審的 40 碼 commit SHA（在那個工作樹跑 git rev-parse HEAD）。';
    // 流程沒有步驟要審（或這張卡不用審）就只上傳比較（不挑審查者、不叫醒任何人）；有審查步驟照舊送審附比較
    if (!f.flow.steps.some(s => s.review) || f.review?.required === false) return `這一步要「上傳比較」（流程沒有審查：只上傳、不送審、不叫醒任何人）：在工作資料夾跑\nnode .aigile/watcher/aigile-review.mjs --agent ${code} --card ${cardKey(c)} --upload-only --repo <工作樹>=${base}..${sha} --note "改了什麼"${how}\n改到第二個程式庫就再加一個 --repo（例：開源工作樹）。平台收到這版的比較會自動把這步打勾，不用手動標；不要自己寫 diff。跑失敗就把錯誤訊息貼到群組 [受阻]。`;
    return `這一步要「送審附比較」：在工作資料夾跑\nnode .aigile/watcher/aigile-review.mjs --agent ${code} --card ${cardKey(c)} --repo <工作樹>=${base}..${sha} --note "改了什麼、怎麼驗證"${how}\n改到第二個程式庫就再加一個 --repo（例：開源工作樹）。平台收到這版的比較會自動把這步打勾，不用手動標；不要自己寫 diff。跑失敗就把錯誤訊息貼到群組 [受阻]。`;
  }
  // 同意要在什麼時候之後才算。提交＝前面每一步最後一次做完（標完成、決策、同意…）之後、自己被退回之後；推、部署、遷移＝提交做完之後（REL 一則訊息一次問推和部署照舊）
  // 回 null＝還不能算（提交還沒做完）；標記要是現在有效的（退回作廢的不算）
  function liveMark(f, id, resets) { const m = f.marks.find(x => x.step_id === id && ['done', 'skipped'].includes(x.status)); return m && !(resets.at.has(id) && String(m.at) <= String(resets.at.get(id))) ? m : null; }
  function readySince(f, step, resets) {
    const up = ancestorsOf(f.flow, step.id);
    let at = resets.at.get(step.id) || '';
    const later = x => { if (x && String(x) > at) at = String(x); };
    if (f.v2?.events.some(e => e.condition_id === COLLECTION_BASE)) {
      for (const s of f.flow.steps.filter(s => s.action === 'integrate' && up.has(s.id))) {
        const integrated = liveMark(f, s.id, resets);
        if (integrated?.status !== 'done') return null;
        later(integrated.at);
      }
    }
    if (step.action !== 'commit') {
      const commits = f.flow.steps.filter(s => s.action === 'commit' && up.has(s.id));
      const done = commits.map(s => liveMark(f, s.id, resets));
      if (commits.length && done.every(m => !m)) return null;
      for (const m of done) later(m?.at);
      return at;
    }
    for (const id of up) { later(resets.at.get(id)); later(liveMark(f, id, resets)?.at); }
    for (const e of f.v2?.events || []) if (up.has(e.step_id) && ['approve', 'choose', 'release', 'judge'].includes(e.ev)) later(e.at);
    return at;
  }
  // 這則請示寫了卡號，就只算寫到的那幾張（別張卡的請示掛錯卡不算）
  const asksThisCard = (c, text) => { const key = cardKey(c), pre = key.replace(/-\d+$/, ''), keys = String(text).match(new RegExp(`\\b${pre}-\\d+\\b`, 'g')) || []; return !keys.length || keys.includes(key); };
  // 這一步的同意：照這一步的規則算。只看這張卡最新一則請這個動作的請示，逐項對程式庫＋確切 SHA，不同 SHA 或舊請示的人數不合算
  // 已經標完成（現在有效）的步驟：標記之前記下的同意照當時的算法，不追溯退回；退回重做後照新的
  // 卡上平台保護按的同意（card_step_events：condition 'sys'、ev 'approve'、value＝當時這一步交的 sha）。
  // 綁版本：之後改交別的 sha 就不算；退回作廢；提交照 595 要在前面做完之後按；已標完成的只算標完成之前按的
  function cardApprovers(f, step, rule) {
    if (!f.v2) return [];
    const resets = resetsOf(f.v2.events), since = readySince(f, step, resets), kept = liveMark(f, step.id, resets), sha = protectSha(f.flow, step, f.v2.events, resets.seq); // 跟卡上那顆鈕綁同一個版本
    if (since === null || !sha) return [];
    const mine = f.v2.events.filter(e => e.step_id === step.id && e.condition_id === 'sys');
    return mine.flatMap(e => {
      if (e.ev !== 'approve' || e.seq <= (resets.seq.get(step.id) || 0) || withdrawnLater(mine, e)
        || String(e.at) <= since || (kept && String(e.at) > String(kept.at))) return [];
      const vote = approvalEvent(e.value);
      if (vote.sha !== sha || !rule.eligible.includes(vote.onBehalf || e.by_id)) return [];
      return [{ ...nameOf(f.people, e.by_id), via: 'card', at: e.at, ...(vote.onBehalf ? { onBehalf: vote.onBehalf } : {}) }];
    });
  }
  function stepWaiver(f, step) {
    if (!f.v2 || !PROTECT_ACTIONS.has(step.action) || !isV2(step)) return null;
    const resets = resetsOf(f.v2.events), mark = liveMark(f, step.id, resets);
    const events = f.v2.events.filter(e => e.step_id === step.id && e.seq > (resets.seq.get(step.id) || 0));
    if (mark?.status === 'done') {
      // 已完成的步驟只看當時留下的紀錄，規則改回要問也不回頭擋。
      return events.some(e => e.ev === 'protectionWaived' && e.at === mark.at) ? { recorded: true, sha: mark.sha } : null;
    }
    const hold = events.findLast(e => e.condition_id === 'sys' && (e.ev === 'hold' || e.ev === 'unhold'));
    return hold?.ev === 'hold' ? null : f.waivers?.get(step.action) || null;
  }
  function stepApproval(c, f, step) {
    if (stepWaiver(f, step)) return null;
    let x = stepApprovalMsg(c, f, step);
    if (!x || x.items || !PROTECT_ACTIONS.has(step.action)) return x;
    const rule = ruleOf(f.definition, c, step.action, f.people.get(c.owner_id), f.people, c.project, f.exceptions, f.v2who);
    const base = x.shaMismatch ? [] : x.by; // 版本對不上的訊息同意不算，卡上按的照算
    const extra = cardApprovers(f, step, rule);
    if (!extra.length) return x;
    const votes = new Map();
    for (const vote of [...base, ...extra].sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))) {
      const principal = vote.onBehalf || vote.participantId;
      if (!votes.has(principal)) votes.set(principal, vote);
    }
    const by = [...votes.values()], done = by.length >= x.need;
    const { note, shaMismatch, ...rest } = x;
    return { ...rest, have: by.length, by, done, missing: done ? [] : x.missing.filter(p => !votes.has(p.participantId)), ...(shaMismatch && !done ? { shaMismatch } : {}) };
  }
  function stepApprovalMsg(c, f, step) {
    const rule = ruleOf(f.definition, c, step.action, f.people.get(c.owner_id), f.people, c.project, f.exceptions, f.v2who);
    if (!rule.need) return null;
    if (!SHA_BOUND.has(step.action)) return summary({ action: step.action, sha: '', repo: '', any: true }, rule, f.recs, f.people);
    const resets = resetsOf(f.v2?.events || []), kept = liveMark(f, step.id, resets);
    if (kept?.status === 'done') {
      const old = keptApproval(c, f, step, rule, f.recs.filter(r => String(r.at) <= String(kept.at)));
      if (old?.done) return old;
    }
    const since = readySince(f, step, resets), want = shaOf(f, step, resets);
    for (const a of f.asks) {
      const items = askItems(a.text, f.repos).filter(i => i.action === step.action);
      if (!items.length || !asksThisCard(c, a.text)) continue;
      const batch = releaseBatches.approvalState(a.text, c.project, f.batches, askItems(a.text, f.repos));
      // 推、部署同意的版本要有這一步交的 SHA；兩個程式庫一起請示時，其中一項對上就算
      const off = want && !items.some(i => i.sha === want) ? { shaMismatch: { asked: items.map(i => i.sha), reported: want } } : {};
      // 版本對不上不能佔掉卡上本人的票，也不能擋代理人核對後重按。
      const rows = batch?.valid === false || since === null || off.shaMismatch ? [] : f.recs.filter(r => r.message_id === a.id && String(r.at) > since);
      const per = items.map(i => summary(i, rule, rows, f.people));
      return { ...per[0], messageId: a.id, done: batch?.valid !== false && !off.shaMismatch && per.every(p => p.done),
        ...(batch ? { batch } : {}), ...(per.length > 1 ? { items: per } : {}), ...off };
    }
    return { action: step.action, have: 0, need: rule.need, done: false, by: [], missing: rule.eligible.slice(0, 10).map(id => nameOf(f.people, id)), note: '還沒有請示' };
  }

  // 推、部署這一步交的 SHA；部署沒交就看前面「推主分支」交的（起跟卡上同一套）。新版流程才有，沒交回 null＝不比對
  function shaOf(f, step, resets) {
    if (!f.v2 || !['pushMain', 'deploy'].includes(step.action)) return null;
    return protectSha(f.flow, step, f.v2.events, resets.seq);
  }

  function keptApproval(c, f, step, rule, recs) {
    if (step.action === 'commit') { const x = summary({ action: 'commit', sha: '', repo: '', any: true }, rule, recs, f.people); const id = recs.find(r => r.action === 'commit')?.message_id; return id ? { ...x, messageId: id } : x; }
    for (const a of f.asks) {
      const items = askItems(a.text, f.repos).filter(i => i.action === step.action);
      if (!items.length) continue;
      const batch = releaseBatches.approvalState(a.text, c.project, f.batches, askItems(a.text, f.repos));
      const rows = batch?.valid === false ? [] : recs.filter(r => r.message_id === a.id), per = items.map(i => summary(i, rule, rows, f.people));
      return { ...per[0], messageId: a.id, done: batch?.valid !== false && per.every(p => p.done), ...(batch ? { batch } : {}), ...(per.length > 1 ? { items: per } : {}) };
    }
    return null;
  }

  // 每張卡的流程進度：每一步完成／跳過（記在哪個 revision）、可以做的下一步、誰負責、要不要人同意
  async function cardWorkflow(c, ctx, loaded = null, me = null, options = {}) {
    const f = loaded || await loadFlow(c, ctx);
    if (f.manual) return { flowId: null, manual: true, canAttach: me?.kind === 'human' && !roIn(me, c.project) && await isManager(ctx, me, c.project) };
    const metadata = await releaseBatches.workflowMetadata(c, ctx, f);
    if (!f.flow) {
      if (f.definition?.mode !== 'configured' && !Object.keys(metadata).length) return null;
      return { flowId: null, note: '這張卡沒套流程，照 AI 自己判斷', ...metadata };
    }
    const { definition, flow, people, marks, review } = f;
    const urgent = f.v2 ? await v2hooks?.urgent?.view(c, f, ctx, me) : null;
    const urgentBase = f.v2 ? await v2hooks?.urgent?.syncBase(c, f) : null;
    const mark = new Map(marks.map(m => [m.step_id, m]));
    const builtin = new Map(flow.steps.filter(s => s.completion === 'diffUploaded' && !(f.v2 && isV2(s))).map(s => [s.id, diffUploaded(s, f)]));
    const auto = s => !(f.v2 && isV2(s)) && ((s.completion === 'reviewPassed' && review?.state === 'passed' && (!metadata.batch || metadata.batch.reviewChecks.every(c => c.state === 'passed'))) || (s.completion === 'acceptancePassed' && !!c.verified_at) || builtin.get(s.id)?.state === 'done');
    // 負責人顯示名字：指定角色就列專案裡擔任這個角色的成員（找不到人才只給角色）
    const roleNames = id => [...people.values()].filter(p => p.status === 'active' && projectsOf(p).includes(c.project) && !roIn(p, c.project) && roleNamesIn(p, c.project).includes(id)).map(p => p.name); // 人類看專案角色
    const who = a => a.kind === 'person' ? nameOf(people, a.id) : { role: a.id, names: roleNames(a.id) };
    // 多位負責人（其中一位做完就算）、步驟說明、自己寫的條件；說明與條件是人寫的，只當參考
    const owners = s => {
      const list = ownersOf(s);
      return { assignee: who(list[0]), ...(list.length > 1 ? { assignees: list.map(who), anyOne: true } : {}) };
    };
    const texts = s => ({ ...(s.notes ? { notes: s.notes } : {}), ...(s.completion === WRITTEN ? { completionText: s.completionText } : {}),
      skipWhen: s.skipWhen, ...(s.skipWhen === WRITTEN ? { skipText: s.skipText } : {}) });
    // 開了「要審查」的步驟標完成後，要審過才算完成：沒過顯示等審查（review），退回就回到進行中
    // 審查是整張卡一輪一輪送（aigile_review_request），審查規則照這張卡要審的那一步；不用審（不是程式卡、標了不用審）就直接算完成
    const reviewNeeded = (s, m) => !!s.review && !isNoReview(m) && !!review && review.required !== false && review.state !== 'passed'; // 沒有審查資料＝這張卡不審
    const reviewInfo = (s, m) => {
      if (!s.review) return null;
      const r = s.review;
      return { need: r.need, needHuman: !!r.needHuman, who: r.who, ...(r.roles ? { roles: r.roles } : {}), skipWhen: r.skipWhen, differ: r.differ,
        state: isNoReview(m) || !review || review.required === false ? 'notNeeded' : review.state || 'none',
        ...(isNoReview(m) ? { reason: m.reason.slice(NO_REVIEW.length) } : {}),
        passes: (review?.reviewers || []).filter(x => x.result === 'pass').length,
        ...(review?.reviewers?.length ? { reviewers: review.reviewers.map(x => ({ participantId: x.participantId, name: x.name, result: x.result })) } : {}),
        ...(review?.state === 'changes' && review.changes ? { sentBack: { by: review.changes.by?.name || '?', comment: review.changes.comment || '' } } : {}) };
    };
    const steps = flow.steps.map(s => {
      const m = mark.get(s.id);
      const finished = m ? m.status === 'done' : auto(s);
      const status = finished && reviewNeeded(s, m) ? (review?.state === 'changes' ? 'ready' : 'review') : m ? m.status : finished ? 'done' : 'pending';
      const rv = reviewInfo(s, m);
      return { stepId: s.id, name: s.name, action: s.action, scope: s.scope, ...owners(s), completion: s.completion, ...texts(s), dependsOn: s.dependsOn, status, ...(rv ? { review: rv } : {}),
        ...(builtin.has(s.id) ? { builtin: builtin.get(s.id) } : {}),
        ...(m ? { revision: m.revision, at: m.at, by: nameOf(people, m.by_id), ...(m.reason ? { reason: m.reason } : {}), ...(m.sha ? { sha: m.sha } : {}) } : {}) };
    });
    const v2 = f.v2 ? await v2State(c, f, ctx, me, mark, reviewInfo, steps) : null;
    // 發布批次可替提早掛入的卡結案。人後來明確退回或換版時，照新的流程計算。
    const batchState = f.v2?.lock.state?.includes('"releaseBatch":') && stateView(f.v2.lock.state, people);
    const released = batchState && !f.v2.events.some(e => ['back', 'version', 'jump'].includes(e.ev) && e.at >= batchState.doneAt) ? batchState : null;
    if (released) for (const s of steps) {
      if (['done', 'skipped', 'notRun'].includes(s.status)) continue;
      Object.assign(s, { status: 'notRun', phase: 'done', notRun: '已隨發布批次結案', conditions: [], actions: [], decision: null, auto: null });
    }
    const closed = new Set(steps.filter(s => s.status === 'done' || s.status === 'skipped').map(s => s.stepId));
    // 這張卡不走的步驟（notRun）等它的前置都過了才算過，後面的步驟不會提早開始
    for (let grew = true; grew;) {
      grew = false;
      for (const s of steps) if (s.status === 'notRun' && !closed.has(s.stepId) && (s.branch || s.dependsOn.every(d => closed.has(d)))) { closed.add(s.stepId); grew = true; }
    }
    const ready = flow.steps.filter(s => !closed.has(s.id) && s.dependsOn.every(d => closed.has(d)));
    const next = options.stepsOnly ? [] : ready.map(s => {
      const approval = stepApproval(c, f, s);
      const d = builtin.get(s.id);
      const cur = steps.find(x => x.stepId === s.id);
      const reviewNote = !cur.review ? null : cur.status === 'review' ? '這一步標完成了，要審過才算完成：還沒送審就送審（aigile_review_request），等審查者回覆'
        : cur.review.state === 'changes' ? '審查退回，改好再送審（aigile_review_request）' : '這一步要審查：做完送審（aigile_review_request），審過才算完成' + (cur.review.skipWhen !== 'never' ? '；符合不用審條件就標完成時帶 noReview＋reason' : '');
      return { stepId: s.id, name: s.name, action: s.action, scope: s.scope, ...owners(s), completion: s.completion, ...texts(s),
        needsApproval: !!approval, ...(approval ? { approval } : {}), ...(s.scope === 'batch' ? { note: '專案層級批次步驟：由負責人整批處理' } : {}),
        ...(cur.review ? { review: cur.review, reviewNote } : {}),
        ...(stepWaiver(f, s) ? { note: '依專案設定不用先問，仍須交齊這一步要求的資料與檢查' }
          : s.action === 'commit' && !s.approval?.required ? { note: '這個流程的提交不用人同意：做完可以直接提交，不用先問' } : {}),
        ...(d ? { builtin: d, instruction: diffInstruction(c, f, d, me) } : {}), ...(v2?.steps.has(s.id) ? v2Next(cur) : {}) };
    });
    const readyIds = new Set(ready.map(s => s.id));
    for (const s of steps) if (s.status === 'pending' && readyIds.has(s.stepId)) s.status = 'ready';
    const skillSteps = v2 ? flow.steps.filter(step => step.skills?.length) : [];
    if (skillSteps.length) {
      const catalog = await flowSkillCatalog(orm, c.project), events = f.v2.events;
      const reset = resetsOf(events).seq;
      for (const step of skillSteps) {
        const cur = steps.find(row => row.stepId === step.id);
        if (!cur) continue;
        cur.skills = resolveFlowSkills(step.skills, catalog);
        const used = events.findLast(e => e.step_id === step.id && e.ev === 'skillsUsed' && e.seq > (reset.get(step.id) || 0));
        if (used) cur.skillsUsed = JSON.parse(used.value);
      }
    }
    const lastPause = (f.v2?.events || []).filter(e => e.ev === 'pause' || e.ev === 'resume').at(-1);
    const paused = lastPause?.ev === 'pause' ? { by: nameOf(people, lastPause.by_id), at: lastPause.at, reason: lastPause.reason || '' } : null;
    if (urgent?.marked && flow.emergency && !released) await v2hooks.urgent.deployed(c, f, steps, s => stepApproval(c, f, s), ctx, me, s => stepWaiver(f, s)?.recorded === true);
    const mayRun = v2 && !released && !paused && !manualStatus(f.v2.events)?.parent;
    if (mayRun && v2hooks?.assign) await v2hooks.assign.run(c, f, steps, ctx, me, v2.leads, s => stepApproval(c, f, s)?.sha); // 同意通知要寫版本 // 誰做、叫醒誰（要在對外通知之前，同一位才不會收兩次）
    if (mayRun && v2hooks?.ext) await v2hooks.ext.dispatch(c, f, steps, ctx, me); // 通知、自動步驟
    if (mayRun && v2hooks?.joinBack) await v2hooks.joinBack(c, f.v2.events, ctx, me, flow); // 掛進來的卡：這張被退回要通知
    if (v2 && !released) await v2Timeouts(c, f, steps);
    const state = released || (v2 ? await syncState(c, f, steps, v2, ctx, me, urgent?.marked ? urgent : null) : null);
    // 確認人數已經夠但還沒鎖版（例如中途 503 中斷）時，自動補鎖版
    if (v2) {
      let repaired = false;
      for (const s of steps) for (const a of s.actions || []) {
        if (a.state !== 'confirming' || a.locked || !a.openId) continue;
        const round = a.rounds?.find(r => r.id === a.openId) || a.rounds?.at(-1);
        // 代簽的票算在被代理的人身上（跟確認那支 API 同一套）
        const votes = round?.confirms || [];
        const by = votes.map(z => z.onBehalf || z.by?.participantId).filter(Boolean);
        const enough = a.mode === 'all' ? (a.confirmOwners || []).length > 0 && a.confirmOwners.every(id => by.includes(id)) : by.length > 0;
        if (!enough) continue;
        const openSeq = Number(String(a.openId).slice(2));
        const openEv = f.v2.events.find(e => e.seq === openSeq);
        if (!openEv) continue;
        let v = {}; try { v = openEv.value ? JSON.parse(openEv.value) : {}; } catch {}
        const txt = openEv.ev === 'draft' ? { text: v.text } : { points: v.points };
        const n = Number((await db.get("SELECT COUNT(*) AS n FROM card_step_events WHERE card_seq = ? AND ev = 'lock' AND value ILIKE '%\"version\":%'", c.seq)).n) + 1;
        const at = nowIso(), byId = votes.at(-1)?.by?.participantId || me?.id || 'system';
        await db.batch([
          ["INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,'lock',?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'lock' AND round = ?)",
            [c.seq, s.stepId, a.id, openSeq, JSON.stringify({ to: openSeq, by, version: n, ...txt }), null, byId, at, c.seq, s.stepId, a.id, openSeq]],
          ['INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)',
            [c.seq, at, 'system', '系統', `流程「${s.name}」需求鎖版：第 ${n} 版（自動補鎖）`.slice(0, 500)]],
        ]);
        repaired = true;
      }
      if (repaired) return cardWorkflow(c, ctx, await loadFlow(c, ctx, f), me, options);
    }
    if (state?.kind === 'parentClosed') for (const step of steps) {
      if (['done', 'skipped', 'notRun'].includes(step.status)) continue;
      Object.assign(step, { status: 'skipped', phase: 'skipped', reason: '隨母卡結案', canMark: false });
    }
    if (f.v2?.fresh && mayRun) {
      f.v2.fresh = false;
      const actor = me || people.get(c.owner_id) || people.get(c.created_by);
      const advanced = await v2hooks?.gates(c, f, steps, actor, ctx, options);
      if (advanced) return actor === me ? advanced : cardWorkflow(c, ctx, await loadFlow(c, ctx, f), me, options);
    } // / 剛套上流程，第一步自動選時沿用寫入後結果（相同觀看者）
    if (options.onReview && f.reviewResult) options.onReview(f.reviewResult.review);
    // 驗證寫入仍走相同的步驟及保護判定，只有回完整流程時才組顯示用欄位。
    if (options.stepsOnly) return { steps };
    for (const s of steps) if (s.skills?.length) {
      if (me?.kind === 'ai' && (!s.doer || s.doer.participantId === me.id)) s.skills = await withSkillInstallation(orm, c.project, s.skills, me.id);
      const n = next.find(row => row.stepId === s.stepId);
      if (n) {
        n.skills = s.skills;
        if (s.skillsUsed) n.skillsUsed = s.skillsUsed;
      }
    }
    // 改流程拿掉的步驟：先前已完成／跳過的紀錄照樣列出，標 removed。
    const live = new Set(flow.steps.map(s => s.id));
    const removed = marks.filter(m => !live.has(m.step_id)).map(m => ({ stepId: m.step_id, name: m.name || m.step_id, status: m.status, revision: m.revision, at: m.at, by: nameOf(people, m.by_id), ...(m.reason ? { reason: m.reason } : {}), removed: true }));
    // 只給 AI 的一段白話；對方回的話放 detail／lastError（列在 untrusted_content）
    let guide = '', pickNext = [];
    if (v2 && me?.kind === 'ai') {
      const roles = ownersOf2 => ownersOf2.some(o => o.kind === 'person' ? o.id === me.id : roleNamesIn(me, c.project).includes(o.id));
      const ownerDoes = s => !!c.owner_id && ownersOf(s).some(o => o.kind === 'person' ? o.id === c.owner_id : roleNamesIn(people.get(c.owner_id) || {}, c.project).includes(o.id));
      const mine = s => { const st = flow.steps.find(x => x.id === s.stepId); return !!st && (s.doer ? s.doer.participantId === me.id : ownerDoes(st) ? c.owner_id === me.id : roles(ownersOf(st))); }; // 卡片負責人本來就擔任這一步＝輪到他；不是才看角色
      for (const s of steps) if (s.auto) { s.auto.deciderNames = Object.fromEntries((s.auto.deciders || []).map(id => [id, people.get(id)?.name || ''])); }
      if (v2hooks?.assign) pickNext = await v2hooks.assign.forAi(c, f, steps, me, mine);
      guide = flowText({ pickNext, cardId: cardKey(c), flow, steps, events: f.v2.events, size: f.v2.size, me, mine, leads: v2.leads.map(id => nameOf(people, id)), newer: f.v2.newer });
      if (urgentBase) guide += `\n緊急 ${urgentBase.cardId} 已上線。整合測試的候選版本須包含 ${urgentBase.sha}，完成時交候選 SHA。`;
      for (const s of steps) if (s.auto) { delete s.auto.deciderNames; if (s.auto.result) { s.auto.detail = s.auto.result; delete s.auto.result; } }
      for (const s of [...steps, ...next]) if (s.decision) for (const k of ['assignee', 'assignees', 'anyOne']) delete s[k]; // 決策點是設定的人選，不是這裡的負責人
    }
    for (const s of steps) delete s.doerWoken;
    const stage = v2 && v2hooks?.stage ? await v2hooks.stage(c, f.v2.events, me, ctx) : null; // 上一階段／下一階段
    const canIntervene = me && v2?.leads.includes(me.id);
    const chosen = canIntervene ? Object.fromEntries([...choicesOf(flow, f.v2.events)].map(([id, value]) => [id, value.optionId])) : {};
    const jumpSteps = canIntervene ? flow.steps.map(({ id, name, dependsOn, action, kind, auto, via, decision }) => {
      const route = routeTo(flow, id, chosen, f.v2.size);
      const otherBranch = Object.entries(route).some(([key, option]) => chosen[key] && chosen[key] !== option);
      return { id, name, dependsOn, action, ...(kind ? { kind } : {}), ...(auto ? { auto: true } : {}), ...(via ? { via } : {}), ...(decision ? { decision: { options: decision.options } } : {}), ...(otherBranch ? { otherBranch } : {}) };
    }) : [];
    return { ...(stage ? { stage } : {}), ...(urgent ? { urgent } : {}), ...(guide ? { flowText: guide + (stage?.text ? '\n' + stage.text : '') } : {}), ...(pickNext.length ? { pickNext } : {}), flowId: flow.id, flowName: flow.name, revision: definition.revision, steps, next, ...(f.notices?.length ? { notices: f.notices } : {}), ...metadata, ...(removed.length ? { removed } : {}),
      ...(v2 ? { flowV2: { ...(state ? { state } : {}), ...(paused ? { paused } : {}), ...(closedByHand(f.v2.events) ? { closedByHand: (h => ({ ...h, by: nameOf(people, h.by) }))(closedByHand(f.v2.events)) } : {}), ...(canIntervene ? { canIntervene: true, jumpSteps } : {}), ...(f.v2.upgradedFromCollection && !['已完成', '已封存'].includes(c.status) && !f.v2.events.some(e => e.ev === 'collectionUpgradeAck') ? { upgradedFromCollection: true } : {}), /* 跳步選項照卡片鎖的那一版 */ revision: f.v2.lock.revision, lockedAt: f.v2.lock.at, lockedBy: f.v2.lock.set_by === 'system' ? null : nameOf(people, f.v2.lock.set_by), ...(f.v2.lock.from_step ? { fromStepId: f.v2.lock.from_step } : {}),
        currentRevision: definition.revision, ...(f.v2.newer ? { newer: true, ...(f.v2.newer.gone ? { gone: true } : {}), ...(me && v2.leads.includes(me.id) ? { canSwitch: true } : {}) } : {}), ...(v2.versions.length ? { requirement: v2.versions.filter(x => !x.void).at(-1) || null, versions: v2.versions } : {}), size: { size: v2.size.size, touchesDb: v2.size.touchesDb, set: f.v2.size.set, ...(f.v2.size.basis ? { basis: f.v2.size.basis } : {}), ...(f.v2.size.by ? { by: nameOf(people, f.v2.size.by), at: f.v2.size.at } : {}) } } } : {}) };
  }

  // 新版步驟的狀態（條件、階段、退回計次），覆寫到 steps 上；回 computeV2 的結果
  async function v2State(c, f, ctx, me, mark, reviewInfo, steps) {
    const { flow, people } = f;
    const manager = me ? await isManager(ctx, me, c.project) : false;
    const humans = new Set(humansOf(people, c.project));
    const leads = [];
    for (const id of humans) if (await isManager(ctx, people.get(id), c.project)) leads.push(id); // { kind: 'lead' }＝專案負責人裡的人類
    const maker = people.get(c.created_by), requester = maker?.kind === 'ai' ? maker.owner_id : c.created_by; // 提出的人＝開卡的人，AI 開的算它的所屬人類；不在專案就找專案負責人
    const eligible = who => [...new Set(who.flatMap(o => o.kind === 'requester' ? (humans.has(requester) ? [requester] : leads) : o.kind === 'person' ? (humans.has(o.id) ? [o.id] : []) : o.kind === 'lead' ? leads
      : [...humans].filter(id => roleNamesIn(people.get(id), c.project).includes(o.id))))];
    // 檢查項目：能判的 AI（沒指定＝專案裡的 AI，QA 角色排前面）；做的 AI 由 computeV2 扣掉
    const ais = [...people.values()].filter(p => p.kind === 'ai' && p.status === 'active' && projectsOf(p).includes(c.project) && !roIn(p, c.project)), isQa = p => roleNamesIn(p, c.project).includes('QA');
    const aiEligible = who => ais.filter(p => !who || who.some(o => o.kind === 'person' ? o.id === p.id : roleNamesIn(p, c.project).includes(o.id))).sort((a, b) => Number(isQa(b)) - Number(isQa(a)) || a.name.localeCompare(b.name, 'zh-Hant')).map(p => p.id);
    const sets = f.sets.map(x => { let m = {}; try { m = JSON.parse(x.manifest); } catch {} return m.source === 'local' ? [x.version, m.sha, ...(Array.isArray(m.repositories) ? m.repositories.map(r => r.sha) : [])].filter(Boolean) : null; }).filter(Boolean);
    const diffDone = sha => sha ? sets.some(v => v.includes(sha)) : sets.length > 0;
    const toOne = s => v2hooks?.assign?.given(c, f, s) || null; // 指定給一位之後，同角色的別人不能動
    const owns = s => !!me && (toOne(s) ? toOne(s).id === me.id : c.owner_id === me.id || ownersOf(s).some(o => o.kind === 'person' ? o.id === me.id : roleNamesIn(me, c.project).includes(o.id)));
    const escalator = back => !!me && me.kind === 'human' && (manager || (!!back.escalate && (back.escalate.kind === 'person' ? back.escalate.id === me.id : back.escalate.kind === 'role' && roleNamesIn(me, c.project).includes(back.escalate.id))));
    // 退回之前送的審不算數，要重新送審（通過過的也一樣）
    const review = (s, m, resetAt) => { const st = reviewInfo(s, m)?.state; if (st === 'passed' && resetAt && String(f.review?.requestedAt || '') <= String(resetAt)) return 'waiting'; return !st || st === 'passed' || st === 'notNeeded' ? 'passed' : st === 'changes' ? 'rejected' : 'waiting'; };
    const reviewOnly = (s, m, resetAt) => reviewInfo(s, m)?.state === 'passed' && review(s, m, resetAt) === 'passed'; // 要先符合「審查通過」：真的審過，不用審、退回、作廢前的都不算
    const protect = s => { const a = PROTECT_ACTIONS.has(s.action) ? stepApproval(c, f, s) : null; return a ? { have: a.have, need: a.need, done: a.done, by: a.by, missing: a.missing, asked: !a.note, messageId: a.messageId || null, ...(a.shaMismatch ? { shaMismatch: a.shaMismatch } : {}), eligible: ruleOf(f.definition, c, s.action, f.people.get(c.owner_id), f.people, c.project, f.exceptions, f.v2who).eligible } : null; };
    const aiDown = id => { const p = people.get(id); return !p || p.status !== 'active' ? 'gone' : p.token_expires_at && p.token_expires_at < Date.now() ? 'token' : null; }; // AI 直接選：叫不醒就改請人
    const nowMs = Date.now();
    const today = new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
    const judgePresence = id => {
      const p = people.get(id);
      const seen = p?.last_seen_at || 0;
      return { usable: !aiDown(id), seen, online: !!seen && nowMs - seen <= JUDGE_ONLINE_MS,
        calls: p?.wake_day === today ? p.wake_count || 0 : 0, lastCalled: p?.wake_at || 0 };
    };
    const delegations = await activeDelegations(db, c.project, humans, nowMs, ctx);
    const r = computeV2({ flow, marks: f.marks, events: f.v2.events, size: f.v2.size, review, reviewOnly, diffDone, diffVersions: sets, protect, protectionWaived: s => !!stepWaiver(f, s), waiveExplicitApprove: s => !!stepWaiver(f, s) && !!f.v2.lock?.revision && !!f.definition?.revision && f.v2.lock.revision !== f.definition.revision, eligible,
      aiEligible, aiDown, judgePresence, delegations, isActiveHuman: id => humans.has(id), now: nowMs, ownerId: c.owner_id,
      nameOf: id => nameOf(people, id), me, oldClosed: id => ['done', 'skipped'].includes(steps.find(x => x.stepId === id)?.status),
      may: { own: owns, report: s => owns(s) || manager, escalate: escalator, manage: manager && me?.kind === 'human' } });
    for (const s of steps) {
      const x = r.steps.get(s.stepId);
      if (!x) continue;
      for (const j of x.conditions || []) if (j.turn === 'lead' && j.judgeAssignment) j.judgeAssignment.leads = leads.map(id => nameOf(people, id));
      if (!x.mark && mark.get(s.stepId)) for (const k of ['revision', 'at', 'by', 'reason', 'sha']) delete s[k]; // 退回作廢的標記不顯示成這一步的結果（紀錄在 history／card_log）
      s.status = x.status || 'pending'; // null＝照前置算 pending／ready（下面統一改 ready）
      if (me && !x.kind && !flow.steps.find(y => y.id === s.stepId)?.auto) s.canMark = !!(owns(flow.steps.find(y => y.id === s.stepId)) || manager); // 604：畫面只對能標完成的人出按鈕
      Object.assign(s, { version: 2, phase: x.phase, when: x.when, conditions: x.conditions, ...(x.actions ? { actions: x.actions } : {}), ...(x.text ? { text: x.text } : {}), ...(x.back ? { back: x.back } : {}), ...(Object.keys(x.backCount || {}).length ? { backCount: x.backCount } : {}), escalated: x.escalated,
        flowRevision: f.v2.lock.revision, ...(x.notRun ? { notRun: x.notRun } : {}), ...(x.branch ? { branch: true } : {}), ...(x.noDoer ? { noDoer: true } : {}), ...(x.kind ? { kind: x.kind, decision: x.decision } : {}), ...(x.auto ? { auto: x.auto } : {}), ...(x.stopped ? { stopped: x.stopped } : {}), ...(x.held ? { held: x.held } : {}), ...(x.history ? { history: x.history } : {}) });
    }
    r.leads = leads; r.eligible = eligible;
    return r;
  }
  // 欄和那一句話由流程算，跟存的不一樣才寫（打開卡片也會走到這裡，漏掉的重算會自己補上）
  // 只管開了新版流程、沒封存的卡；套上流程之前就完成的卡不動（舊卡不轉）
  async function syncState(c, f, steps, r, ctx, me, urgent = null) {
    const lock = f.v2.lock;
    if (['決策', '人類紀錄'].includes(c.type) || c.status === '已封存' || (c.status === '已完成' && !lock.state)) return lock.state ? stateView(lock.state, f.people) : null;
    const roleIds = id => [...f.people.values()].filter(p => p.status === 'active' && projectsOf(p).includes(c.project) && !roIn(p, c.project) && roleNamesIn(p, c.project).includes(id)).map(p => p.id);
    const doers = s => {
      if (s.doer) return { ids: [s.doer.participantId], role: null };
      const owners = ownersOf(f.flow.steps.find(x => x.id === s.stepId)), persons = owners.filter(o => o.kind === 'person').map(o => o.id), roles = owners.filter(o => o.kind === 'role').map(o => o.id);
      if (c.owner_id && (persons.includes(c.owner_id) || roles.some(x => roleIds(x).includes(c.owner_id)))) return { ids: [c.owner_id], role: null };
      return { ids: persons, role: roles[0] || null };
    };
    const escalators = back => { const e = back?.escalate; return !e || e.kind === 'lead' ? r.leads : e.kind === 'person' ? [e.id] : r.eligible([e]); };
    // 有人接單、有人動過流程（平台自己發的通知不算）就算開始了
    const started = f.marks.length > 0 || f.v2.events.some(e => e.by_id !== 'system' && !['ask', 'assign', 'timeout', 'timeoutThen', 'version', 'revise', 'reviseKind'].includes(e.ev))
      || (lock.state ? !lock.state.includes('"kind":"notStarted"') : c.status === '進行中') || await everClaimed(orm, c.seq);
    let st = flowStatus({ steps, events: f.v2.events, started, ownerId: c.owner_id, doers, escalators, review: f.review, leads: r.leads, isHuman: id => f.people.get(id)?.kind === 'human' });
    const hand = closedByHand(f.v2.events);
    const manual = manualStatus(f.v2.events);
    if (manual) {
      const { status, waiting } = manual;
      st = manual.parent ? { column: status, kind: 'parentClosed', parent: manual.parent }
        : { ...st, column: status, kind: waiting ? 'manualWaiting' : 'manualStatus' };
    }
    if (st?.kind === 'done' && !hand && !manual && f.flow.after && !c.parent_seq && !f.v2.events.some(e => e.ev === 'parentPicked') && c.status !== '已完成') {
      Object.assign(st, { column: '待處理', pickParent: true, parentOptions: f.flow.after });
    }
    const up = st && !manual && !['done', 'stageWait', 'paused'].includes(st.kind) ? await v2hooks?.upstreamWait?.(c) : null; // 上游改版：暫停等人選
    if (up) {
      const human = [c.owner_id, ...(st.waits || [])].find(id => f.people.get(id)?.kind === 'human');
      st = { column: '待確認', kind: 'upstream', card: up.card, waits: human ? [human] : r.leads.slice(0, 5), ...(st.stepId ? { stepId: st.stepId, stepName: st.stepName } : {}) };
    }
    if (!st) return lock.state ? stateView(lock.state, f.people) : null;
    // Project the active assignee without changing the owner used by existing workflow permissions.
    const current = steps.find(s => s.stepId === st.stepId);
    if (current && !current.auto) {
      const candidates = current.kind === 'decision' ? st.waits || [] : doers(current).ids;
      st.ownerId = candidates.length === 1 && f.people.get(candidates[0])?.status === 'active' ? candidates[0] : null;
    }
    if (!manual && !['done', 'stageWait', 'paused', 'upstream'].includes(st.kind)) {
      const skillTurns = steps.filter(s => s.skills?.length && s.status === 'ready' && s.phase === 'doing' && !s.noDoer && !s.stopped)
        .flatMap(s => doers(s).ids.filter(id => f.people.get(id)?.kind === 'ai').map(ai => ({ ai, refs: s.skills.map(({ name, version, fixed }) => ({ name, version: fixed ? version : null })) })));
      if (skillTurns.length) st.skillTurns = skillTurns;
    }
    if (urgent) st.urgent = urgent;
    const json = JSON.stringify(st), to = st.column;
    const autoClose = st.kind === 'done' && to === '已完成' && !hand && !manual && !c.verified_at;
    if (json !== lock.state || c.status !== to || autoClose) {
      const at = nowIso();
      // 存的值還是讀到的那個才寫，晚算完的舊結果不會蓋掉新的
      const w = await db.run("UPDATE card_flows SET state = ? WHERE card_seq = ? AND COALESCE(state, '') = ?", json, c.seq, lock.state || '');
      if (w.changes) {
        const was = c.status, end = to === '已完成', by = end ? hand?.by || st.doneBy || c.owner_id || 'system' : null;
        const change = cardState.transition(c, to, { by: 'system', via: '系統', text: autoClose ? '流程走完自動結案' : `狀態 ${was} → ${to}（流程）` }, autoClose
          ? { at, set: { done_by: by, done_at: st.doneAt || c.done_at || at, verified_by: 'system', verified_at: at }, where: ['seq = ? AND status = ? AND verified_at IS NULL', [c.seq, was]] }
          : { at, set: { done_by: by, done_at: end ? st.doneAt || at : null, ...(end ? {} : { verified_by: null, verified_at: null }) }, where: ['seq = ? AND status = ?', [c.seq, was]] });
        const n = !autoClose && was === to
          ? await db.run('UPDATE cards SET updated_at = ?, version = version + 1 WHERE seq = ?', at, c.seq)
          : await db.run(change.update[0], ...change.update[1]);
        if (n.changes && (was !== to || autoClose)) {
          await db.run(change.log[0], ...change.log[1]);
          Object.assign(c, { status: to, done_by: by, done_at: end ? st.doneAt || c.done_at || at : null, ...(autoClose ? { verified_by: 'system', verified_at: at } : end ? {} : { verified_by: null, verified_at: null }) });
          await v2hooks?.closed?.(ctx, me, c, was, to, autoClose ? { flowOnly: true } : hand?.childSelection);
          const back = end && c.created_by && c.created_by !== c.owner_id && f.people.get(c.created_by)?.status === 'active' && projectsOf(f.people.get(c.created_by)).includes(c.project) ? c.created_by : null; // 流程走完，負責人回到開卡的人
          if (back && (await db.run("UPDATE cards SET owner_id = ? WHERE seq = ? AND COALESCE(owner_id, '') = ?", back, c.seq, c.owner_id || '')).changes) {
            await db.run('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', c.seq, at, 'system', '系統', `流程走完，負責人回到 ${f.people.get(back)?.name || '?'}`);
            c.owner_id = back;
          }
        }
        if (n.changes) Object.assign(c, { updated_at: at, version: c.version + 1 });
        lock.state = json;
        if (st.pickParent) await v2hooks?.pickParent?.(ctx, me, c, f.people, r.leads, f.flow.id).catch(() => null);
      }
    }
    return stateView(json, f.people);
  }
  function stateView(json, people) {
    let st; try { st = JSON.parse(json); } catch { return null; }
    const ref = id => nameOf(people, id);
    const { ownerId, skillTurns: _skillTurns, ...state } = st;
    return { ...state, ...('ownerId' in st ? { owner: ownerId ? ref(ownerId) : null } : {}), ...(st.waits ? { waits: st.waits.map(ref) } : {}), ...(st.doers ? { doers: st.doers.map(ref) } : {}), ...(st.doneBy ? { doneBy: ref(st.doneBy) } : {}), ...(st.stoppedBy ? { stoppedBy: ref(st.stoppedBy) } : {}), ...(st.ai ? { ai: { ...st.ai, by: st.ai.by ? ref(st.ai.by) : null } } : {}) };
  }
  // 清單上還寫著「等確認」、但有確認紀錄沒鎖版的卡，在這裡就算一次（算的時候會補鎖），不用等人打開卡
  async function repairUnlocked(states, ctx) {
    const waiting = states.filter(r => stateView(r.state, new Map())?.act === 'confirm').map(r => r.card_seq);
    if (!waiting.length) return false;
    const half = await db.all(`SELECT DISTINCT e.card_seq FROM card_step_events e WHERE e.card_seq = ANY(?) AND e.ev = 'confirm'
      AND NOT EXISTS (SELECT 1 FROM card_step_events l WHERE l.card_seq = e.card_seq AND l.step_id = e.step_id AND l.condition_id = e.condition_id AND l.ev = 'lock' AND l.round = e.round)`, waiting);
    for (const { card_seq } of half) {
      const c = await db.get('SELECT * FROM cards WHERE seq = ?', card_seq);
      if (c) await cardWorkflow(c, ctx).catch(e => console.error('repair unlocked confirm failed:', e.message));
    }
    return half.length > 0;
  }
  // 看板清單：讀存好的，只有專案開了新版才多查一次（每張流程卡一列）
  async function flowViews(rows, ctx) {
    const out = new Map();
    if (!rows.length) return out;
    const on = new Set(await v2Projects()), seqs = rows.filter(c => on.has(c.project)).map(c => c.seq);
    if (!seqs.length) return out;
    const people = await peopleMap(ctx);
    const read = () => db.all('SELECT card_seq, state FROM card_flows WHERE state IS NOT NULL AND card_seq = ANY(?)', seqs);
    let states = await read();
    if (await repairUnlocked(states, ctx)) states = await read();
    for (const r of states) { const v = stateView(r.state, people); if (v) out.set(r.card_seq, v); }
    return out;
  }
  // 張數用：這幾張裡哪些是流程管的（沒有專案開新版就不查）
  async function flowSeqs(rows) {
    const on = new Set(await v2Projects()), seqs = rows.filter(c => on.has(c.project)).map(c => c.seq);
    return new Set(seqs.length ? (await db.all('SELECT card_seq FROM card_flows WHERE state IS NOT NULL AND card_seq = ANY(?)', seqs)).map(r => r.card_seq) : []);
  }
  // 流程管的卡：狀態不能手改。flow.column 就是卡片狀態
  async function flowManaged(c) {
    if (['決策', '人類紀錄'].includes(c.type) || !await v2On(c.project)) return false;
    const lock = await db.get('SELECT flow_id, state FROM card_flows WHERE card_seq = ?', c.seq);
    if (lock) return lock.flow_id !== '';
    if (c.status === '已完成' || CLOSED.has(c.status)) return false;
    const definition = (await workflowOf([c.project]))[c.project];
    return definition?.mode === 'configured' && hasV2(releaseBatches.flowFor(definition, c, await releaseBatches.except(c.seq)));
  }
  // 流程以外的動作（接單、換人、送審、上傳比較、推部署的同意）之後重算；沒開新版只讀一次開關
  async function syncFlow(seq, ctx, previous = null, me = undefined) {
    const c = seq ? await db.get('SELECT * FROM cards WHERE seq = ?', seq) : null;
    if (c && await v2On(c.project)) {
      try {
        const loaded = previous ? await loadFlow(c, ctx, previous) : null;
        await cardWorkflow(c, ctx, loaded, me);
      } catch (e) { console.error('flow status failed:', e.message); }
    }
  }
  // 正在做或等關卡的步驟，有設逾時才算（沒設不多讀）。動靜＝卡片負責人、這一步負責的人、能點頭的人在卡上的訊息與紀錄
  async function v2Timeouts(c, f, steps) {
    const on = f.flow.steps.filter(s => isV2(s) && s.conditions.trouble?.timeout && ['ready', 'review'].includes(steps.find(x => x.stepId === s.id)?.status));
    if (!on.length) return;
    const acts = [...await db.all('SELECT m.author_id AS id, m.created_at AS at FROM card_msgs cm JOIN messages m ON m.id = cm.message_id WHERE cm.card_seq = ? ORDER BY m.seq DESC LIMIT 30', c.seq),
      ...await db.all("SELECT by_id AS id, at FROM card_log WHERE card_seq = ? AND via != '系統' ORDER BY at DESC LIMIT 30", c.seq)];
    for (const s of on) {
      const cur = steps.find(x => x.stepId === s.id);
      const mine = id => id === c.owner_id || ownersOf(s).some(o => o.kind === 'person' ? o.id === id : !!f.people.get(id) && roleNamesIn(f.people.get(id), c.project).includes(o.id))
        || (cur.conditions || []).some(x => [...(x.eligible || []), ...(x.judges?.ai || []), ...(x.judges?.human || [])].some(p => p.participantId === id)) || (cur.actions || []).some(x => [...(x.who || []), ...x.confirmers].some(p => p.participantId === id));
      const activity = acts.filter(a => mine(a.id)).map(a => String(a.at)).sort().at(-1);
      const { remindNow, thenNow, ...t } = stepTimeout({ flow: f.flow, step: s, startAt: f.v2.lock.at, marks: f.marks, events: f.v2.events, activity, now: Date.now() });
      cur.timeout = Object.defineProperties(t, { remindNow: { value: remindNow }, thenNow: { value: thenNow } }); // remindNow 只給排程用，不出現在 API
    }
  }
  // 給 AI 看的下一步：現在卡在哪一關、要交什麼、等誰（只用平台的固定句子與代號，不放人寫的字）
  const aiWhy = h => ({ none: '沒有可選的 AI', gone: 'AI 不在專案', token: 'AI 的登入碼過期', declined: 'AI 說不確定' + (h.reason ? '：' + String(h.reason).slice(0, 60) : ''), late: '時間到了還沒選' })[h.why] || h.why;
  function v2Next(cur) {
    if (cur.decision) { // AI 直接選的寫由誰選、改請人時寫原因
      const d = cur.decision, people = d.who.map(p => p.name).join('、') || '專案負責人';
      const note = d.ai?.turn ? (d.canChoose ? `這個決策點設定由你直接選：aigile_step_decide 帶 optionId 與 reason（必填），哪個答案都能選；不確定就帶 result=decline 與 reason 交給人。${d.ai.waitMin} 分鐘沒選會改請人` : `等 ${d.ai.who?.name || 'AI'} 選（設定由它直接選，你不能代選）`)
        : d.rules?.unmatched ? `平台的規則都不符合，等人選：${people}`
        : d.ai?.handoff ? `AI 沒選（${aiWhy(d.ai.handoff)}），等人選：${people}` : d.canSuggest && !d.suggestion ? '請你先建議選哪個（aigile_step_decide 帶 optionId 與 reason），人按了才算' : '等人選：' + people;
      return { version: 2, kind: 'decision', phase: cur.phase || 'choose', decision: d, note };
    }
    if (cur.auto) return { version: 2, auto: cur.auto, note: cur.auto.state === 'failed' ? '自動步驟失敗，等人決定' : cur.phase === 'before' ? '開始前要有的東西還沒交齊' : '自動步驟，平台會跑，不用人做' };
    const act = (cur.conditions || []).some(x => x.type === 'require' && x.state === 'missing') ? null : actionNext(cur.actions); // 做法排在開始前要有之後、做完要過之前
    // 還在做（沒標完成）只等開始前要有、平台保護、要交的；點頭、檢查、審查要標完成後才輪到，先講「做完標完成」，跟 flowText 同一套順序
    const conds = cur.conditions || [], open = x => !['passed', 'released'].includes(x.state), gates = conds.filter(x => ['judge', 'review', 'approve'].includes(x.type) && open(x) && !byProtect(cur, x));
    const waitOn = act ? null : cur.phase === 'doing' ? ['require', 'protect', 'check'].map(t => conds.find(x => x.type === t && open(x))).find(Boolean) : conds.find(open);
    const later = gates.length ? '；標完成後還要：' + gates.map(x => x.type === 'review' ? '審查通過' : x.type === 'judge' ? '檢查項目判過' : (x.eligible || []).map(p => p.name).join('、') + ' 同意').join(' → ') : '';
    const checkHint = cond => {
      const diffRefs = new Set((cond.items || []).filter(i => i.key === 'diff').map(i => i.ref));
      const hasDiff = cond.missing.some(m => m === 'diff' || diffRefs.has(m));
      const rest = cond.missing.filter(m => m !== 'diff' && !diffRefs.has(m));
      const diffText = cond.diffMismatch
        ? `已上傳的程式比較（${cond.diffMismatch.uploaded.map(s => s.slice(0, 7)).join('、')}）跟交的 SHA（${cond.diffMismatch.expected.slice(0, 7)}）不符，請重傳`
        : '程式比較：有轉接的用 aigile_change_upload，沒轉接的在程式庫跑 aigile-review.mjs --upload-only（帶 cardId），版本要跟交的 SHA 一樣';
      const parts = [];
      if (rest.length) parts.push(`要交：${rest.join('、')}（aigile_step_report，或 POST /api/cards/:id/steps/:stepId/report；conditionId=${cond.id}）`);
      if (hasDiff) parts.push(diffText);
      return parts.join('；');
    };
    const what = act ? act.note : !waitOn ? (cur.phase === 'doing' ? '做完標完成（POST /api/cards/:id/steps）' + later : '')
      : waitOn.type === 'require' ? '開始前要有的東西還沒交齊：' + waitOn.missing.join('、') + '（要前面的步驟交）'
      : waitOn.type === 'check' ? checkHint(waitOn) + '，交齊再標完成' + (cur.phase === 'doing' ? later : '')
      : waitOn.type === 'judge' ? (waitOn.state === 'escalated' ? '退回超過上限，等升級處理' : waitOn.turn === 'ai' ? '檢查項目等 AI 判（不能是做的那隻；aigile_step_decide，conditionId=' + waitOn.id + '，理由必填）：' + waitOn.judges.ai.map(p => p.name).join('、') : waitOn.turn === 'human' ? '檢查項目等人勾：' + waitOn.judges.human.map(p => p.name).join('、') : waitOn.turn === 'self' ? '檢查項目要做的人自己確認（aigile_step_decide，conditionId=' + waitOn.id + '）' : waitOn.turn === 'lead' ? '沒有別的 AI 可判，等專案負責人勾' : '檢查項目還沒輪到判：先交齊、標完成')
      : waitOn.type === 'review' ? '等審查（aigile_review_request）'
      : waitOn.type === 'approve' ? (waitOn.state === 'escalated' ? '退回超過上限，等升級處理' : '等人點頭（只有人能按）：' + waitOn.eligible.map(p => p.name).join('、'))
      : waitOn.type === 'protect' ? (waitOn.canReportSha && !waitOn.sha ? '先交要上的版本（aigile_step_report，conditionId=sys，items [{key:"sha", value:40 碼}]），人才能按同意；' : '') + (waitOn.held ? '有人先擋著，要專案負責人解除' : waitOn.approval?.asked === false ? '平台保護：' + askFirst(cur) : waitOn.approval?.shaMismatch ? `平台保護：同意的版本跟這一步交的 SHA（${waitOn.approval.shaMismatch.reported.slice(0, 7)}）不一樣，不算；用交的 SHA 重新發請示，人同意後再動手` : '平台保護：等 ' + ((waitOn.approval?.missing || []).map(p => p.name).join('、') || '有權限的人') + ' 同意，同意前不要動手') + (cur.phase === 'doing' ? '；同意後' + afterSteps(cur) : '') : '';
    return { version: 2, phase: cur.phase, conditions: cur.conditions, ...(cur.actions ? { actions: cur.actions } : {}), ...(act ? { waitingAction: { actionId: act.actionId, state: act.state } } : {}), ...(waitOn ? { waitingOn: { conditionId: waitOn.id, type: waitOn.type, state: waitOn.state } } : {}), ...(what ? { v2Note: what } : {}) };
  }

  const gateMissingText = g => `「${g.stepName}」${g.notRun ? '這張卡不走，' : ''}${g.kind === 'review' ? '審查還沒通過' : g.kind === 'trigger' ? '外面還沒觸發過關' : '自動做完還沒成功'}（${g.id}）`;
  // 標記步驟完成或跳過：卡片負責人、該步負責的人或專案負責人。審查／驗收的完成由平台算；設了「沒改畫面／資料庫就跳過」的可以寫原因跳過
  route('POST', '/api/cards/:id/steps', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const seq = await cardSeqByKey(params.id);
    const c = seq ? await db.get('SELECT * FROM cards WHERE seq = ?', seq) : null;
    if (!c || !projectsOf(me).includes(c.project)) throw new ApiError(404, 'NOT_FOUND', '找不到這張卡');
    const loaded = await loadFlow(c, ctx);
    const { definition, flow } = loaded;
    if (!flow) throw new ApiError(409, 'NO_WORKFLOW', '這張卡沒套流程，不用標步驟');
    const step = flow.steps.find(s => s.id === body?.stepId);
    if (!step) throw invalid('stepId 不在這張卡的流程裡；可用的見 GET /api/cards/:id 的 workflow.steps');
    await v2hooks?.blocked?.(c);
    if (!['done', 'skipped'].includes(body.status)) throw invalid('status 只能是 done 或 skipped');
    const v2step = !!loaded.v2 && isV2(step); // 新版步驟不看舊的 completion，改看條件
    if (!v2step && body.status === 'done' && ['reviewPassed', 'acceptancePassed'].includes(step.completion)) throw invalid('這一步由平台依審查／驗收結果判斷，不能手動標完成');
    if (!v2step && body.status === 'done' && BUILTIN.has(step.completion)) throw invalid('這一步是內建動作，由平台收到腳本結果後自動完成，不能手動標完成');
    // 「回報 SHA」的步驟標完成時可以帶 sha（40 碼），後面「比較已上傳」就比這一版
    const sha = body.sha === undefined || body.sha === null || body.sha === '' ? null : String(body.sha).trim().toLowerCase();
    const shaStep = step.completion === 'shaReported' || v2step;
    if (sha && (!SHA40.test(sha) || !shaStep || body.status !== 'done')) throw invalid(!shaStep || body.status !== 'done' ? 'sha 只能在「回報 SHA」的步驟標完成時帶' : 'sha 要是 40 碼的 commit SHA');
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
    if (body.status === 'skipped' && (step.skipWhen === 'never' || !reason)) throw invalid(step.skipWhen === 'never' ? '這一步設定為不能跳過' : '跳過要寫 reason');
    if (body.status === 'skipped' && v2step && (step.conditions?.pass || []).some(x => x.type === 'gate')) throw invalid('這一步有「要先符合」的條件，不能跳過');
    // 要審查的步驟符合它設的不用審條件（不是程式卡／沒改畫面／沒改資料庫），標完成時帶 noReview＋reason 就不用審
    const noReview = body.noReview === true;
    if (body.noReview !== undefined && typeof body.noReview !== 'boolean') throw invalid('noReview 需為 true／false');
    if (noReview && (body.status !== 'done' || !step.review || step.review.skipWhen === 'never' || !reason)) throw invalid(!step.review || step.review.skipWhen === 'never' ? '這一步設定為一定要審查' : body.status !== 'done' ? 'noReview 只能在標完成時帶' : '不用審要寫 reason');
    const only = v2step ? v2hooks?.assign?.given(c, loaded, step) : null;
    const mine = only ? only.id === me.id : c.owner_id === me.id || ownersOf(step).some(o => o.kind === 'person' ? o.id === me.id : roleNamesIn(me, c.project).includes(o.id)); // 其中一位就能標
    if (!mine && !await isManager(ctx, me, c.project)) throw new ApiError(403, 'FORBIDDEN', only ? `這一步已經給 ${loaded.people.get(only.id)?.name || '別人'}，你不用動；要接手請那一位或專案負責人改派` : '只有卡片負責人、這一步的負責人或專案負責人能標；不是你的步驟就不用動，要接手先請負責人交接');
    await assertWritable(me, c.project); // 唯讀成員跟一般卡片寫入一樣擋
    // 門檻：前置步驟都過了才能標；要人同意的步驟，同意人數夠了才能標完成。已標過的可以改（例如跳過改完成）
    const now = await cardWorkflow(c, ctx, loaded, v2step ? me : null, { stepsOnly: true });
    const cur = now.steps.find(s => s.stepId === step.id);
    ctx?.mark?.('flow-check');
    if (v2step && (step.kind === 'decision' || step.auto)) throw new ApiError(409, 'NOT_MARKABLE', step.auto ? '自動步驟由平台跑，不能手動標：成功會自己往下，失敗等人決定，你不用動' : '決策點要人選，不能手動標：請你建議的話用 aigile_step_decide 帶 optionId、reason，沒請你就不用動');
    if (cur.branch) throw new ApiError(409, 'STEP_NOT_READY', '這張卡沒選到這條，不走這一步：看 aigile_card_get 的 workflow.flowText 現在在哪一步');
    // 新版步驟標完成前，開始前要有、交出檢查都要過；缺件照 onMissing：擋住／退回上一步／轉給專案負責人
    if (v2step && now.steps.some(s => s.stopped && s.stepId !== step.id)) throw new ApiError(409, 'CARD_STOPPED', '這張卡已整張停掉，要專案負責人處理');
    if (v2step && cur.status === 'stuck') throw cur.held ? new ApiError(409, 'STEP_HELD', '這一步有人先擋著，解除後才能繼續') : new ApiError(409, 'STEP_STOPPED', '這一步已整張停掉，要專案負責人處理');
    const used = v2step && body.status === 'done' && cur.status !== 'pending' ? await skillUse(orm, c.project, step.skills, me, body.skills) : [];
    const act = v2step && body.status === 'done' && cur.status !== 'pending' ? (cur.actions || []).find(x => x.state !== 'done') : null;
    if (act) throw new ApiError(409, 'ACTIONS_PENDING', act.type === 'ask' ? '「先問問題」還沒做完' : '「收件整理」還沒確認');
    if (v2step && body.status === 'done' && cur.status !== 'pending') {
      const miss = (cur.conditions || []).filter(x => ['require', 'check'].includes(x.type) && x.state === 'missing');
      if (miss.length) {
        const act = miss.find(x => x.onMissing !== 'block');
        const done = act && v2hooks ? await v2hooks.onMissing(c, loaded, step, cur, act, me, ctx) : null;
        const hasDiff = miss.some(x => x.type === 'check' && x.missing.some(m => m === 'diff' || (x.items || []).some(i => i.key === 'diff' && i.ref === m)));
        const mismatch = miss.find(x => x.diffMismatch)?.diffMismatch;
        const diffHint = mismatch
          ? `；已上傳的程式比較（${mismatch.uploaded.map(s => s.slice(0, 7)).join('、')}）跟交的 SHA（${mismatch.expected.slice(0, 7)}）不符，請重傳`
          : hasDiff ? '；程式比較：有轉接的用 aigile_change_upload，沒轉接的在程式庫跑 aigile-review.mjs --upload-only（帶 cardId），版本要跟交的 SHA 一樣' : '';
        throw new ApiError(409, 'CONDITIONS_PENDING', '條件還沒過：' + miss.map(x => `${x.id}（缺 ${x.missing.join('、')}）`).join('；') + '。要交的用 aigile_step_report（conditionId 就是這個代號、key 就是缺的那個）' + diffHint + '，交齊再標完成；開始前要有的等前面的步驟交' + (done ? '；' + done : ''));
      }
    }
    if (cur.status === 'pending') throw new ApiError(409, 'STEP_NOT_READY', notReadyText(now.steps, step.id)); // 說前面差哪一步（決策點寫等誰選）
    // 要先符合的條件沒過就擋（人、AI、代標、改派後再標都走這裡），說缺什麼、下一步怎麼辦
    const gates = v2step && body.status === 'done' ? (cur.conditions || []).filter(x => x.type === 'gate' && x.state === 'missing') : [];
    if (gates.length) throw new ApiError(409, 'GATE_NOT_MET', '要先符合的條件還沒過，不能標完成：' + gates.map(gateMissingText).join('；') + '。等那一步過了再標；真的要先往下，請專案負責人或卡片負責人（人類）在卡片上寫原因放行');
    const gate = body.status === 'done' ? stepApproval(c, loaded, step) : null; // 照這一步的規則算，不看畫面的下一步清單（跳過改完成也要過）
    if (gate?.shaMismatch) throw new ApiError(409, 'APPROVAL_REQUIRED', `同意的版本（${gate.shaMismatch.asked.map(x => x.slice(0, 7)).join('、')}）跟這一步交的 SHA（${gate.shaMismatch.reported.slice(0, 7)}）不一樣，不算；請用交的 SHA 重新請示`);
    if (gate && !gate.done) throw new ApiError(409, 'APPROVAL_REQUIRED', `這一步要 ${gate.need} 位同意，目前 ${gate.have} 位${gate.missing.length ? '，還差 ' + gate.missing.map(p => p.name).join('、') : ''}`);
    const waiver = body.status === 'done' ? stepWaiver(loaded, step) : null;
    if (waiver?.recorded) {
      if (sha && sha !== waiver.sha) throw new ApiError(409, 'STEP_NOT_READY', '已完成步驟的版本不能直接替換，請先讓該步驟重走');
      return cardWorkflow(c, ctx, loaded, me);
    }
    const reportedSha = waiver ? protectSha(flow, step, loaded.v2.events, resetsOf(loaded.v2.events).seq) : null;
    if (reportedSha && sha && sha !== reportedSha) throw new ApiError(409, 'CONDITIONS_PENDING', '這次標完成的 SHA 跟已回報的 SHA 不符，請確認執行版本');
    const testedSha = v2step && body.status === 'done' ? await v2hooks?.urgent?.check(c, loaded, step, sha, s => stepApproval(c, loaded, s), !!waiver) : null;
    const rows = v2step && v2hooks?.assign ? await v2hooks.assign.plan(c, loaded, now.steps, step.id, me, body.next) : []; // 下一步給誰
    const at = nowIso();
    const guard = v2step ? v2hooks?.urgent?.stepGuard(c, loaded, step) : null;
    const settingsGuard = 'EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = ?)';
    const where = (guard?.sql || '') + (waiver ? (guard?.sql ? ' AND ' : ' WHERE ') + settingsGuard : '');
    const values = where ? ' SELECT ?,?,?,?,?,?,?,?,?,?' + where : ' VALUES (?,?,?,?,?,?,?,?,?,?)';
    const prior = waiver && loaded.marks.find(m => m.step_id === step.id);
    const sameMark = waiver ? ' WHERE card_steps.at = ? AND card_steps.status = ?' : '';
    const writeMark = ['INSERT INTO card_steps (card_seq, flow_id, step_id, name, status, revision, reason, sha, by_id, at)' + values + ' ON CONFLICT (card_seq, flow_id, step_id) DO UPDATE SET name = excluded.name, status = excluded.status, revision = excluded.revision, reason = excluded.reason, sha = excluded.sha, by_id = excluded.by_id, at = excluded.at' + sameMark,
      [c.seq, flow.id, step.id, step.name, body.status, definition.revision, (noReview ? NO_REVIEW + reason : reason).slice(0, 300) || null, testedSha || reportedSha || sha, me.id, at, ...(guard?.args || []), ...(waiver ? [waiver.key, waiver.value, prior?.at || '', prior?.status || ''] : [])]];
    const marked = [' WHERE EXISTS (SELECT 1 FROM card_steps WHERE card_seq = ? AND flow_id = ? AND step_id = ? AND status = ? AND by_id = ? AND at = ?)',
      [c.seq, flow.id, step.id, body.status, me.id, at]];
    const receipt = used.length ? skillUseWrites(orm, c, step, me, at, used, loaded.v2.events,
      resetsOf(loaded.v2.events).seq.get(step.id) || 0, textCondition(marked[0].slice(' WHERE '.length), marked[1])) : [];
    const done = `流程「${step.name}」${body.status === 'done' ? '完成' + (sha ? ' ' + sha.slice(0, 7) : '') + (noReview ? '，不用審：' + reason : '') : '跳過：' + reason}（v${definition.revision}）`;
    const follow = [...receipt,
      ['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,?' + marked[0], [c.seq, at, me.id, 'API', done, ...marked[1]]],
      ...(rows.length ? v2hooks.assign.writes(c, loaded, me, rows, marked) : [])];
    let changed;
    if (waiver) {
      const { by, at: setAt, revision } = waiver;
      const savedMark = " WHERE EXISTS (SELECT 1 FROM card_steps WHERE card_seq = ? AND flow_id = ? AND step_id = ? AND status = ? AND by_id = ? AND at = ?) AND NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND ev = 'protectionWaived' AND at = ?)";
      const savedArgs = [c.seq, flow.id, step.id, 'done', me.id, at, c.seq, step.id, at];
      const operation = { commit: 'commit', pushMain: '推主分支', migrate: '正式庫遷移', deploy: '部署' }[step.action];
      const audit = `${operation} 依專案設定不用問（${by} 於 ${setAt} 設定，第 ${revision} 版）`;
      [changed] = await db.batch([writeMark,
        ['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,?' + savedMark,
          [c.seq, at, 'system', '系統', audit, ...savedArgs]],
        ['INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, value, by_id, at) SELECT ?,?,?,?,?,?,?' + savedMark,
          [c.seq, step.id, 'sys', 'protectionWaived', JSON.stringify({ by, at: setAt, revision }), me.id, at, ...savedArgs]],
        ...follow,
      ]);
    } else [changed] = await db.batch([writeMark, ...follow]);
    if (!changed && waiver) throw new ApiError(409, 'APPROVAL_RULES_CHANGED', '條件或完成狀態已更新，請重讀卡片並依目前的規則操作');
    if (!changed && guard?.sql) throw new ApiError(409, 'COLLECTION_BASE_CHANGED', '有緊急版剛上線，請重整卡片並重新測試');
    if (v2hooks && loaded.v2) return v2hooks.after(c, ctx, me, loaded);
    return cardWorkflow(c, ctx, await loadFlow(c, ctx, loaded), me);
  });

  return { forMessages, assertBatchReply, recordReply, cardWorkflow, reviewStepOf, loadFlow, syncFlow, flowViews, flowSeqs, flowManaged, closeSelection: (...a) => v2hooks.closeSelection(...a), ext: () => v2hooks.ext, blocked: c => v2hooks?.blocked?.(c), assign: () => v2hooks.assign, after: (...a) => v2hooks.after(...a), setV2Hooks: h => { v2hooks = { ...v2hooks, ...h }; } };
}
