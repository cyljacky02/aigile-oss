// 工作卡片 API（第一階段）：卡片、狀態、完成／驗證、紀錄、關聯訊息。
// 權限：人類可改所有卡片；AI 只能建立卡片（負責人限自己或不指派）、修改自己負責的卡片。
// 「已驗證」必須由完成者以外的人或 AI 標記。
// AI 建議在 card-suggestions.ts。
// 決策卡片（第二階段）：只有指定決策者（人類）能決定；要求補充會把球丟回提案人，補充後自動回到決策者。AI 建議在後續階段。
import { createCardOrder } from './card-order.js';
import { cardParents } from './card-parents.ts';
import { cardReleases, versionTitle } from './card-releases.ts';
import { typoWarnings } from './post-format.js';
import { cardActions } from './card-actions.ts';
import { BUILTIN_RESULTS, cardDecisions } from './card-decisions.ts';
import { cardDetail } from './card-detail.ts';
import { cardLinks } from './card-links.ts';
import { cardList } from './card-list.ts';
import { cardStats } from './card-stats.ts';
import { cardViews } from './card-view.ts';
import { cardSuggestions } from './card-suggestions.ts';
import * as cardState from './card-state.js';
export const CARD_STATUSES = ['待整理', '待處理', '進行中', '待確認', '受阻', '已完成', '已封存'];
export const CARD_TYPES = ['工作', '阻塞', '決策', '人類紀錄'];
// 人類紀錄卡——人類記內容；AI 平常的列表、增量、計數、團隊狀態都不含，不發任何群組訊息；
// AI 主動查（type=人類紀錄 或卡號）讀得到（含紀錄），只能讀；唯一能做的是整理完標已完成並註明「已整理到 PLAT-xxx」
export const NOTE = '人類紀錄';
const NOTE_LOG = '紀錄'; // card_log.via：卡上的人類紀錄（不發群組）
export const CARD_LIMITS = { title: 100, reason: 500, next: 300, blocker: 300, criteria: 500, question: 200, recommendation: 500, impact: 200, afterNext: 300, note: 500, option: 40, handover: 300, record: 1000, progress: 300, changes: 300, nextStep: 300, caution: 300, takeover: 200 };
const CARD_NO_BASE = 100; // 舊的全站編號 = C-(seq + 100)； 起只當輸入別名，不再顯示、不再對外回傳

const FIELD_LABEL = { title: '標題', reason: '原因', next: '下一步', blocker: '阻塞', criteria: '完成條件', question: '決策問題', recommendation: '建議方案', impact: '影響', afterNext: '決定後', handover: '交接說明', progress: '做到哪', changes: '改了什麼', nextStep: '下一步', caution: '注意', takeover: '接手原因' };
const DECISION_COL = { question: 'question', recommendation: 'recommendation', impact: 'impact', afterNext: 'after_next' };
const cardNo = seq => `C-${seq + CARD_NO_BASE}`;


// 卡片瘦身：已完成＋已驗證滿 7 天自動封存（未驗證的永遠不自動封存）
// 認領與結構化交接：記在 card_log（via＝認領／交接），不加資料表欄位。
// 每張卡最新的一筆「認領」或「交接」：最新是認領＝那個人正在做；最新是交接＝交出去了，等接手的人 [接單] 再認領
export const CLAIM_LOG = '認領', HANDOVER_LOG = '交接';
export const CLAIM_VIA_SQL = `via IN ('${CLAIM_LOG}', '${HANDOVER_LOG}')`; // 跟 schema.sql 的 idx_card_log_claims 條件相同
export const HANDOVER_FIELDS = ['progress', 'changes', 'nextStep', 'caution']; // 做到哪、改了什麼、下一步、注意
export async function claimsOf(db, seqs) {
  const m = new Map();
  if (!seqs.length) return m;
  // 讀取成本：WHERE 的 via 條件要跟 idx_card_log_claims（021）的部分索引條件一字不差，才走得到那個小索引；不在 SQL 排序（排序也算讀取列數）
  const rows = await db.all(`SELECT id, card_seq, at, by_id, via FROM card_log WHERE ${CLAIM_VIA_SQL} AND card_seq = ANY(?)`, seqs);
  for (const l of rows.sort((a, b) => a.id - b.id))
    m.set(l.card_seq, l.via === CLAIM_LOG ? { by: l.by_id, at: l.at } : null);
  return m;
}
// 這張卡有沒有人接過單（交接會放掉認領，接過就算開始）；條件同上，走同一個小索引
export async function everClaimed(db, seq) {
  return (await db.all(`SELECT via FROM card_log WHERE ${CLAIM_VIA_SQL} AND card_seq = ?`, seq)).some(l => l.via === CLAIM_LOG);
}
export const ARCHIVE_DAYS = 7;
export async function autoArchive(db, now = Date.now()) {
  const cutoff = new Date(now - ARCHIVE_DAYS * 86400_000).toISOString();
  const rows = await db.all("SELECT seq FROM cards WHERE status = '已完成' AND verified_by IS NOT NULL AND COALESCE(verified_at, done_at) <= ?", cutoff);
  // 流程走完的卡不另外驗收，照一樣的天數封存（只看開了新版流程的專案，沒有就只多讀一次設定）
  const on = (await db.all("SELECT key, value FROM app_settings WHERE key >= 'flowV2:' AND key < 'flowV2;'")).filter(r => { try { return JSON.parse(r.value).on; } catch { return false; } }).map(r => r.key.slice(7));
  if (on.length) rows.push(...await db.all(`SELECT c.seq FROM card_flows f JOIN cards c ON c.seq = f.card_seq WHERE f.state ILIKE '{"column":"已完成"%' AND c.status = '已完成' AND c.verified_by IS NULL AND c.done_at <= ? AND c.project = ANY(?)`, cutoff, on));
  if (!rows.length) return 0;
  const at = new Date(now).toISOString(), stmts = [];
  for (const r of rows) {
    const { update, log } = cardState.transition(r, '已封存', { by: 'system', via: '系統', text: `系統自動封存（完成滿 ${ARCHIVE_DAYS} 天）` },
      { at, where: ["seq = ? AND status = '已完成'", [r.seq]] });
    stmts.push(update, log);
  }
  await db.batch(stmts);
  return rows.length;
}

// 團隊狀態用：每位負責人手上最急的未完成卡片、以及等決策者的決策卡（只讀未完成的卡片，量很小）
const WORK_RANK = { 受阻: 0, 待確認: 1, 進行中: 2, 待處理: 3 };
const WORK_STATE = { 受阻: 'blocked', 待確認: 'waiting', 進行中: 'working', 待處理: 'todo' };
// 每位負責人「目前工作」＝最優先的那張未結卡＋張數；allow 用來只算看的人看得到的專案
export function workFrom(open, allow = () => true, keyOf = c => cardNo(c.seq)) {
  const byOwner = new Map();
  for (const c of open) {
    if (!allow(c)) continue;
    const cur = byOwner.get(c.owner_id) || { best: null, count: 0 };
    cur.count++;
    if (!cur.best || WORK_RANK[c.status] < WORK_RANK[cur.best.status]) cur.best = c;
    byOwner.set(c.owner_id, cur);
  }
  return new Map([...byOwner].map(([id, { best, count }]) => [id,
    { state: WORK_STATE[best.status], title: best.title, cardId: keyOf(best), at: best.updated_at, cardCount: count, source: 'card' }]));
}
export async function teamCards(db, keyOf = c => cardNo(c.seq), workspace = 'default') {
  // 這份一次讀完、排序和挑決策卡都在這裡做（SQL 排序會再算一次讀取；決策卡也是未結案的卡，不用再查一次）
  const rows = await db.all(`SELECT seq, owner_id, status, title, updated_at, project, proj_no, type, question, proposer_id, decider_id, created_at, decision_result, wait_for_id
    FROM cards WHERE type != '人類紀錄' AND status IN ('待處理','進行中','待確認','受阻')
    AND (project IN (SELECT id FROM projects WHERE workspace_id = ? AND deleted_at IS NULL) OR (project = '' AND ? = 'default'))`, workspace, workspace);
  const desc = k => (a, b) => (a[k] < b[k] ? 1 : a[k] > b[k] ? -1 : 0);
  const open = rows.filter(c => c.owner_id !== null).sort(desc('updated_at')).map(({ seq, owner_id, status, title, updated_at, project, proj_no }) => ({ seq, owner_id, status, title, updated_at, project, proj_no }));
  const work = workFrom(open, undefined, keyOf);
  const decisions = rows.filter(c => c.type === '決策' && c.status === '待確認' && c.decision_result === null && (c.wait_for_id === null || (c.decider_id !== null && c.wait_for_id === c.decider_id))).sort(desc('created_at')).slice(0, 30);
  return { work, open, decisions: decisions.map(d => ({ cardId: keyOf(d), title: d.question || d.title, createdAt: d.created_at, proposerId: d.proposer_id, deciderId: d.decider_id, project: d.project })) };
}

export function registerCards({ orm, cardGuard, projectBoard, workspaceOf, accessList, route, flowWarning = async () => null, searchQuota = () => {}, cardKey = () => null, cardSeqByKey = async () => null, createMessage, readCardReturn, storeCardReturnFile, checkFiles = async () => { throw new Error('checkFiles 未提供'); }, filesText = (note, files) => note, reviewOf = async () => null, flowViews = async () => new Map(), flowManaged = async () => false, flowSeqs = async () => new Set(), syncFlow = async () => {}, uploadsOf = async () => [], workflowOf = async () => null, cardTemplates = null, createFlowLock = async () => null, manualFlowStatus = async () => false, assertWritable = async () => {}, isolatedFrom, canSeeMessage = async () => true, projectName = id => id, archiveEveryMs = 10 * 60_000, PROJECTS, projectsOf, projectsIn, db, ApiError, invalid, readJson, peopleMap, randId, nowIso, parseLimit, invalidatePeople, cardStaleHours, boardLimit = 200 }) {
  const STALE_CARD_MS = (cardStaleHours !== undefined && cardStaleHours !== '' && Number.isFinite(Number(cardStaleHours)) ? Number(cardStaleHours) : 24) * 3600_000; // 卡片多久沒更新才可能過時
  const notFound = () => new ApiError(404, 'NOT_FOUND', '找不到這張卡片');
  let archivedAt = 0;
  // 讀取成本：同時跑多份程式時，不要各自每 10 分鐘掃一次已完成卡；全站共用上次執行時間（app_settings 1 列）
  const archiveDue = async () => {
    const last = Number((await db.get("SELECT value FROM app_settings WHERE key = 'archive_at'").catch(() => null))?.value || 0);
    if (Date.now() - last < archiveEveryMs) return false;
    await db.run("INSERT INTO app_settings (key, value) VALUES ('archive_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(Date.now())).catch(() => {});
    return true;
  };
  const maybeArchive = async (ctx = {}) => { if (Date.now() - archivedAt < archiveEveryMs) return; archivedAt = Date.now(); if (!(await archiveDue())) return; await autoArchive(db).catch(e => console.error('autoArchive', e.message)); await links.retryNotices(ctx).catch(e => console.error('retryUnblocks', e.message)); }; // 順便補送沒送成的「前置卡都完成」通知
  // 卡片的專案看專案欄位；舊卡標題的「[專案]」前綴在通知裡去掉，改用【專案】標記
  const plainTitle = t => { const m = /^\s*\[([^\]\n]{1,20})\]\s*/.exec(t); return m && PROJECTS.includes(m[1]) ? t.slice(m[0].length) || t : t; };
  const parseNo = id => {
    const m = /^C-(\d+)$/.exec(id);
    const seq = m ? Number(m[1]) - CARD_NO_BASE : NaN;
    if (!Number.isInteger(seq) || seq < 1) throw notFound();
    return seq;
  };
  const views = cardViews({ orm, cardKey, flowSeqs, staleMs: STALE_CARD_MS });
  const { keyOf: pub, personRef: ref, markOf: mark, view } = views;
  const seqOf = async id => (/^C-\d+$/i.test(String(id || '').trim()) ? parseNo(String(id).trim().toUpperCase()) : (await cardSeqByKey(id)) ?? parseNo(''));
  const parents = cardParents({ orm, db, readJson, guard: cardGuard, nowIso, projectsOf, assertWritable, invalidatePeople, syncFlow, workflowOf, tools: { keyOf: pub, personRef: ref, load } });

  const CLOSED_ST = ['已完成', '已封存'];
  const aiNoteForbidden = () => new ApiError(403, 'HUMAN_NOTE_READONLY', '這是人類紀錄卡：AI 只能讀。整理完請另建一張卡，並可把這張標「已完成」同時帶 mergedInto（例如 MAIN-12），其他都不能改。');
  const canEdit = (me, c) => me.kind === 'human' || c.owner_id === me.id || (!c.owner_id && c.created_by === me.id);
  const requireEdit = (me, c) => {
    if (!canEdit(me, c)) {
      throw new ApiError(403, 'NOT_CARD_OWNER', '這張卡片不是你負責的。AI 只能修改自己負責的卡片（未指派、待整理或待處理的非決策卡可用 PATCH ownerId=自己 認領）；要改別人的卡片，請提建議或在群組留言。');
    }
  };

  const cardOrder = createCardOrder({ db, nowIso });
  const releases = cardReleases({ orm, readJson, guard: cardGuard, nowIso, projectsOf, assertWritable, descendants: parents.descendants, tools: { keyOf: pub, load, requireEdit } });

  // 指派（負責人、等誰）只能選同專案成員；跨專案擋下並說明
  function sameProject(people, id, project, label) {
    if (!id || !project) return;
    const p = people.get(id);
    if (!projectsOf(p).includes(project)) throw new ApiError(400, 'PROJECT_MISMATCH', `${label}「${p?.name || id}」不屬於這張卡的專案（${project}），只能指派同專案成員。`);
  }
  async function validPerson(people, id, label) {
    if (id === null || id === '' || id === undefined) return null;
    const p = people.get(String(id));
    if (!p || p.kind === 'system' || p.status !== 'active') throw invalid(`${label}不是有效的成員`);
    return p.id;
  }
  function text(body, key, { required = false } = {}) {
    if (body[key] === undefined) return undefined;
    const v = String(body[key] ?? '').trim();
    if (required && !v) throw invalid(`${FIELD_LABEL[key]}不可空白`);
    if (v.length > CARD_LIMITS[key]) throw invalid(`${FIELD_LABEL[key]}上限 ${CARD_LIMITS[key]} 字`);
    return v;
  }
  const checkStatus = s => { if (!CARD_STATUSES.includes(s)) throw invalid(`status 需為：${CARD_STATUSES.join('、')}`); return s; };
  const checkType = t => { if (!CARD_TYPES.includes(t)) throw invalid(`type 需為：${CARD_TYPES.join('、')}`); return t; };

  function readOptions(raw) {
    const list = Array.isArray(raw) ? raw : String(raw ?? '').split('\n');
    const out = [...new Set(list.map(x => String(x ?? '').trim()).filter(Boolean))];
    if (out.length > 4) throw invalid('選項最多 4 個');
    for (const o of out) {
      if (o.length > CARD_LIMITS.option) throw invalid(`每個選項上限 ${CARD_LIMITS.option} 字`);
      if (BUILTIN_RESULTS.includes(o)) throw invalid(`選項不能叫「${o}」，這兩個決定方式本來就有`);
    }
    return out;
  }
  async function validDecider(people, id) {
    const p = people.get(String(id || ''));
    if (!p || p.kind !== 'human' || p.status !== 'active') throw invalid('決策者必須是人類成員');
    return p.id;
  }
  const decisionFields = c => (c.type === '決策' ? c : null);

  // me 有給時套用 C-xxx 隔離：不屬於卡片專案的成員視為找不到
  // 新卡在所屬專案拿下一個號（先寫 NULL 再補，唯一索引不會撞）
  // 移出去的卡用過的號不回收（pnomax:<專案> 記原專案用過的最大號）
  const ASSIGN_PROJ_NO_SQL = "UPDATE cards SET proj_no = COALESCE((SELECT MAX(n) FROM (SELECT c2.proj_no AS n FROM cards c2 WHERE c2.project = cards.project UNION ALL SELECT CAST(value AS BIGINT) FROM app_settings WHERE key = 'pnomax:' || cards.project) AS used), 0) + 1 WHERE uid = ? AND proj_no IS NULL";
  const assignProjNo = uid => db.run(ASSIGN_PROJ_NO_SQL, uid);
  async function load(no, me = null) {
    const args = me ? [workspaceOf(me), accessList(me)] : [];
    const c = await db.get(`SELECT * FROM cards WHERE seq = ? AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = cards.project
      AND (p.deleted_at IS NOT NULL${me ? " OR p.workspace_id <> ? OR (p.visibility = 'private' AND p.id <> ALL(?))" : ''}))`,
    await seqOf(no), ...args);
    if (!c) throw notFound();
    if (me && isolatedFrom(me) && !projectsOf(me).includes(c.project)) throw new ApiError(403, 'CARD_FORBIDDEN', '這張卡屬於其他專案，你沒有權限查看。'); // 不寫專案名
    return c;
  }
  const logStmt = (seq, me, texts, at) => texts.map(t =>
    ['INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', [seq, at, me.id, me.kind === 'human' ? '網頁' : 'API', t]]);

  // 換狀態的連動：完成者記錄；離開「已完成」時清掉完成與驗證
  // 開了新版流程的卡，狀態由流程算；封存與重新打開照舊（打開後流程會算回該在的欄）
  async function notFlow(c, to) {
    if (to !== '已封存' && c.status !== '已封存' && await flowManaged(c)) throw new ApiError(409, 'FLOW_STATUS', '這張卡的狀態由流程決定，不能手動改；請在流程的步驟上操作');
  }
  function statusChange(c, to, me, at) {
    if (c.type === '決策' && to === '已完成') throw new ApiError(400, 'USE_DECIDE', '決策卡片要由指定決策者用 POST /api/cards/:id/decide 決定，不能直接標為已完成。');
    const sets = { status: to }, logs = [`狀態 ${c.status} → ${to}`];
    // 離開「已完成」或「已封存」都清掉完成／驗證標記（重新打開的封存卡要重新完成＋驗證，7 天重新計）
    const leaving = (c.status === '已完成' && to !== '已完成') || (c.status === '已封存' && to !== '已封存');
    if (to === '已完成' && (!c.done_by || leaving)) { Object.assign(sets, { done_by: me.id, done_at: at }); logs.push('標為已完成'); }
    if (leaving) {
      Object.assign(sets, { verified_by: null, verified_at: null }, to === '已完成' ? {} : { done_by: null, done_at: null });
      if (c.verified_by) logs.push('移除已驗證標記');
      if (c.status === '已封存') logs.push('重新打開');
      if (c.decision_result) { // 重開決策卡：決定作廢
        Object.assign(sets, { decision_result: null, decision_by: null, decision_at: null, decision_note: '' });
        logs.push('決定已撤回');
        if (to === '待確認') Object.assign(sets, { wait_for_id: c.decider_id });
      }
    }
    // 人類標「已完成」就是最終驗收，同時記為已驗證（驗證人＝本人）；AI 完成的卡、決策卡照舊要別人驗
    if (to === '已完成' && me.kind === 'human' && c.type !== '決策' && (leaving || !c.verified_by)) { Object.assign(sets, { verified_by: me.id, verified_at: at }); logs.push('人類完成即驗收'); }
    return { sets, logs };
  }
  async function save(c, sets, logs, me, at, dropNotes = false) {
    // 版本相符才更新，失敗（0 筆）代表同時有人改過
    const [sql, args] = cardState.edit(c, sets, at);
    let r;
    if (dropNotes) {
      // Lock the matching card before cleanup. A stale version skips every write.
      const guard = 'EXISTS (SELECT 1 FROM cards WHERE seq = ? AND version = ?)';
      const version = [c.seq, c.version];
      const results = await db.batch([
        ['UPDATE cards SET version = version WHERE seq = ? AND version = ?', version],
        ['UPDATE docs SET deleted_at = ?, deleted_by = ? WHERE deleted_at IS NULL AND id IN (SELECT doc_id FROM card_attachments WHERE card_seq = ? AND note_id IS NOT NULL) AND ' + guard, [at, me.id, c.seq, ...version]],
        ['DELETE FROM card_attachments WHERE card_seq = ? AND note_id IS NOT NULL AND ' + guard, [c.seq, ...version]],
        ['DELETE FROM card_log WHERE card_seq = ? AND via = ? AND ' + guard, [c.seq, NOTE_LOG, ...version]],
        [sql, args],
      ]);
      r = { changes: results.at(-1) };
    } else {
      r = await db.run(sql, ...args);
    }
    if (!r.changes) throw new ApiError(409, 'CONFLICT', '這張卡片剛被別人修改過，請重新讀取後再試。');
    if (logs.length) await db.batch(logStmt(c.seq, me, logs, at));
  }

  route('PUT', '/api/cards/:id/board-status', async ({ me, params, req }) => {
    const card = await load(params.id, me);
    if (!projectsOf(me).includes(card.project)) throw notFound();
    requireEdit(me, card);
    if (card.type === NOTE && me.kind !== 'human') throw aiNoteForbidden();
    const id = Number((await readJson(req)).statusId);
    if (!Number.isSafeInteger(id) || id < 1) throw invalid('statusId 必須是看板欄位 ID');
    return { cardId: pub(card), project: card.project, status: card.status, ...await projectBoard.move(card, id), version: Number(card.version) + 1 };
  });
  // 欄內上下排：before／after 擇一放在那張卡旁邊，都不給就放最上面
  route('PUT', '/api/cards/:id/board-order', async ({ me, params, req }) => {
    if (me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '卡片順序由人決定，AI 只能讀。');
    const card = await load(params.id, me);
    if (!projectsOf(me).includes(card.project)) throw notFound();
    await assertWritable(me, card.project);
    const { before, after } = await readJson(req);
    if (before && after) throw invalid('before 和 after 只能給一個');
    const anchor = before || after ? await load(String(before || after), me) : null;
    if (anchor && (anchor.seq === card.seq || anchor.project !== card.project)) throw invalid('要放在同專案的另一張卡旁邊');
    if (CLOSED_ST.includes((await views.readColumns([card])).columnOf(card))) throw new ApiError(409, 'CARD_CLOSED', '已完成、已封存的卡照時間排，不能手動調整順序。');
    if (anchor?.status === '已封存') throw new ApiError(409, 'CONFLICT', '旁邊那張卡剛被封存，請再排一次。');
    return { cardId: pub(card), project: card.project, ...await cardOrder.place(card, anchor, !!before) };
  });
  route('POST', '/api/cards', async ({ ctx, me, req }) => {
    const body = await readJson(req);
    const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
    if (!requestId || requestId.length > 128) throw invalid('requestId 為必填，長度 1～128');
    const people = await peopleMap(ctx);
    const dup = await db.get('SELECT * FROM cards WHERE created_by = ? AND request_id = ?', me.id, requestId);
    if (dup) return { __status: 200, ...view(dup, people), ...(me.kind === 'ai' ? { flowText: (await workflowOf(dup, ctx, me))?.flowText } : {}), duplicate: true };

    const mine = projectsOf(me), own = projectsOf.joined(me); // 沒帶專案時的預設值只看自己加入的
    let project = body.project;
    if (project === undefined || project === null || project === '') {
      if (own.length !== 1) throw invalid(`project 為必填：${projectsOf(me).join('、')}`);
      project = own[0];
    }
    if (!PROJECTS.includes(project)) throw invalid(`project 需為：${projectsOf(me).join('、')}`);
    if (!mine.includes(project)) throw new ApiError(403, 'PROJECT_FORBIDDEN', '你不屬於這個專案，不能在這個專案建卡。');

    // 套用專案級卡片範本（不擋建卡；AI 沒給的欄位由範本補，並回傳未通過的檢核）
    let tpl = null, tplCheck = null;
    const tplWarnings = [];
    const tplQuery = typeof body.templateId === 'string' && body.templateId.trim() ? body.templateId.trim() : typeof body.template === 'string' && body.template.trim() ? body.template.trim() : '';
    if (cardTemplates && tplQuery) {
      const resolved = await cardTemplates.resolveForCardCreate(project, tplQuery);
      tpl = resolved.tpl;
      if (!tpl) {
        const names = resolved.list.filter(t => t.enabled !== false).map(t => t.name.replace(/^[\p{Extended_Pictographic}\uFE0F\u200D\s]+/u, '').trim() || t.name);
        tplWarnings.push(`找不到範本「${tplQuery}」，這個專案有：${names.join('、') || '目前沒有啟用的範本'}`);
      }
    }

    const type = checkType(body.type ?? tpl?.type ?? '工作');
    const parent = await parents.newParent(me, project, type, body.parent);
    if (type === NOTE && me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '人類紀錄只有人類能建立。');
    let title = text(body, 'title', { required: true });
    if (title === undefined) throw invalid('title 為必填');
    if (tpl?.titlePrefix) {
      const pfx = tpl.titlePrefix.trim();
      if (pfx && !title.startsWith(pfx)) title = (tpl.titlePrefix + title).slice(0, CARD_LIMITS.title);
    }
    const reasonVal = (body.reason !== undefined ? text(body, 'reason') : tpl?.reason) ?? '';
    const criteriaVal = (body.criteria !== undefined ? text(body, 'criteria') : tpl?.criteria) ?? '';
    if (tpl) {
      tplCheck = cardTemplates.evaluateTemplateChecks(tpl, { title, reason: reasonVal, criteria: criteriaVal });
      if (tplCheck.failed.length && me.kind === 'ai') {
        tplWarnings.push('以下段落還沒填（建議補上再開工）：\n' + tplCheck.failed.map(f => `・ ${f.detail}`).join('\n'));
      }
    }
    const owner = await validPerson(people, body.ownerId, '負責人');
    if (me.kind === 'ai' && owner && owner !== me.id) {
      throw new ApiError(403, 'ASSIGN_OTHERS', 'AI 不能直接把卡片指派給別人；負責人請留空或填自己，並在 next 寫清楚要誰接手。');
    }
    const defaultStatus = type === '阻塞' ? '受阻' : type === '決策' ? '待確認' : type === NOTE ? '進行中' : '待整理';
    const status = checkStatus(body.status ?? defaultStatus);
    if (status === '已完成' || status === '已封存') throw invalid('新卡片不能直接是已完成或已封存');
    let waitFor = await validPerson(people, body.waitForId, '等誰');
    // 決策卡片：指定決策者（人類）；預設是自己，AI 預設是所屬人類。建立後一定在等決策者
    let dec = { decider_id: null, proposer_id: null, question: '', recommendation: '', options: '', impact: '', after_next: '' };
    if (type === '決策') {
      if (status !== '待確認') throw invalid('決策卡片建立時狀態固定為「待確認」');
      const deciderId = body.deciderId ?? (me.kind === 'human' ? me.id : people.get(me.id)?.owner_id);
      const decider = await validDecider(people, deciderId);
      const options = readOptions(body.options);
      dec = {
        decider_id: decider, proposer_id: me.id, question: text(body, 'question') || title, recommendation: text(body, 'recommendation') ?? '',
        options: JSON.stringify(options), impact: text(body, 'impact') ?? '', after_next: text(body, 'afterNext') ?? '',
      };
      waitFor = decider;
    } else if (body.deciderId !== undefined || body.question !== undefined || body.options !== undefined) {
      throw invalid('只有決策卡片可以填決策者、問題或選項');
    }
    sameProject(people, owner, project, '負責人');
    if (type !== '決策') sameProject(people, waitFor, project, '等誰');
    if (type === NOTE) humansOnly(people, [owner, waitFor]);
    // AI 30 分鐘內在同專案建同標題、還沒結案的卡＝多半是兩個對話各建一次（requestId 不同）→ 回原卡、不重建
    if (me.kind === 'ai') {
      const since = new Date(Date.now() - 30 * 60_000).toISOString();
      const twin = await db.get("SELECT * FROM cards WHERE created_by = ? AND title = ? AND project = ? AND created_at > ? AND status NOT IN ('已完成', '已封存') ORDER BY created_at DESC LIMIT 1", me.id, title, project, since);
      if (twin) return { __status: 200, ...view(twin, people), duplicate: true, warnings: [`30 分鐘內你已建過同標題的卡 ${pub(twin)}，回傳原卡、沒有重建；真的要另一張請改標題。`] };
    }
    const messageIds = Array.isArray(body.messageIds) ? [...new Set(body.messageIds.map(String))].slice(0, 10) : [];
    if (messageIds.length) {
      const found = await db.all('SELECT id FROM messages WHERE id = ANY(?)', messageIds);
      if (found.length !== messageIds.length) throw invalid('messageIds 有不存在的訊息');
    }
    const at = nowIso(), uid = randId('card');
    // 建卡、專案內編號、紀錄、關聯訊息放同一個交易；中途失敗不會留下沒有編號的卡
    const createLogText = tpl
      ? (tplCheck?.failed?.length
        ? `用「${tpl.name}」建立，略過提醒：${[...new Set(tplCheck.failed.map(f => f.section))].join('、')}`
        : `用「${tpl.name}」建立`)
      : `建立卡片（類型：${type}）`;
    const flowLock = await createFlowLock(project, type, body.flowId, me, uid, at);
    await db.batch([
      cardState.insert({
        uid, type, title, reason: reasonVal, owner_id: owner, status, next: text(body, 'next') ?? '', blocker: text(body, 'blocker') ?? '',
        wait_for_id: waitFor, criteria: criteriaVal, created_by: me.id, request_id: requestId, created_at: at, updated_at: at,
        ...dec, project, parent_seq: parent?.seq ?? null,
      }),
      [ASSIGN_PROJ_NO_SQL, [uid]],
      ...(flowLock ? [flowLock.statement] : []),
      ...[createLogText, ...(type === '決策' ? [`等 ${people.get(dec.decider_id)?.name} 決定`] : [])]
        .map(t => ['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT seq,?,?,?,? FROM cards WHERE uid = ?', [at, me.id, me.kind === 'human' ? '網頁' : 'API', t, uid]]),
      ...messageIds.map(m => ['INSERT INTO card_msgs (card_seq, message_id) SELECT seq,? FROM cards WHERE uid = ? ON CONFLICT DO NOTHING', [m, uid]]),
    ]);
    const c = await db.get('SELECT * FROM cards WHERE uid = ?', uid);
    if (parent) await parents.added(me, parent, c, at);
    if (tpl) await cardTemplates.bumpUsed(project, tpl.id);
    // 建卡時指定了別人（負責人、等誰、決策者）就通知對方，和交接一樣會叫醒 AI
    const who = [owner && `負責人 ${people.get(owner)?.name}`, waitFor && (type === '決策' ? `等 ${people.get(waitFor)?.name} 決定` : `等 ${people.get(waitFor)?.name}`)].filter(Boolean).join('；');
    if (type !== NOTE && !flowLock?.manual) await notifyCard(ctx, me, c, [owner, waitFor], `建立卡片${who ? '，' + who : ''}`, 'create'); // 人類紀錄不發群組訊息
    if (type !== NOTE) await syncFlow(c.seq, ctx, null, me); // 開卡後立即通知首步負責人
    return {
      __status: 201, ...view(await load(cardNo(c.seq)), people),
      ...(me.kind === 'ai' ? { flowText: (await workflowOf(c, ctx, me))?.flowText } : {}),
      ...(parent ? { parent: parents.ref(parent, people) } : {}),
      ...(tpl ? { template: tpl.name } : {}),
      ...(tplCheck ? { templateCheck: { passed: tplCheck.passed, total: tplCheck.total, failed: tplCheck.failed.map(f => ({ section: f.section, label: f.label, detail: f.detail })) } } : {}),
      ...((w => (w.length ? { warnings: w } : {}))([...tplWarnings, ...(me.kind === 'ai' ? typoWarnings(title, reasonVal, text(body, 'next'), text(body, 'blocker'), criteriaVal, text(body, 'question'), text(body, 'recommendation'), text(body, 'impact')) : [])])),
    };
  });

  function statusReason(body) {
    const reason = body.statusReason;
    if (reason === undefined) return '';
    if (typeof reason !== 'string' || reason.trim().length > 500) throw invalid('改狀態的原因上限 500 字');
    return reason.trim();
  }
  async function changeStatus(ctx, me, c, to, reason, body) {
    if (to === c.status) return [];
    const selection = to === '已完成' ? await parents.closeSelection(me, c, body) : {};
    if (me.kind === 'ai') {
      if (c.type !== '決策' && c.owner_id !== me.id) throw new ApiError(403, 'NOT_CARD_OWNER', '只有這張卡的負責 AI 能改狀態。');
    } else if (await manualFlowStatus(ctx, me, c, to, reason, selection)) {
      invalidatePeople();
      return await parents.closedOn(c);
    }
    const at = nowIso(), ch = statusChange(c, to, me, at);
    if (reason) ch.logs[0] += '，原因：' + reason;
    await save(c, ch.sets, ch.logs, me, at);
    invalidatePeople();
    const children = await afterClosedChange(ctx, me, c, c.status, to, selection);
    await syncFlow(c.seq, ctx);
    return children;
  }
  route('POST', '/api/cards/batch-status', async ({ ctx, me, req }) => {
    if (me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '只有人類可以批次改狀態。');
    const body = await readJson(req);
    const to = checkStatus(body.status), reason = statusReason(body);
    if (to === '已完成' && !reason) throw invalid('結案一定要寫原因（statusReason）');
    if (!Array.isArray(body.cards) || !body.cards.length || body.cards.length > 50) throw invalid('每次請選 1 到 50 張卡。');
    const results = [];
    for (const entry of body.cards) {
      const { id, version } = entry || {};
      try {
        if (typeof id !== 'string' || !Number.isInteger(version)) throw invalid('每張卡都要帶卡號和版本。');
        const c = await load(id, me);
        await assertWritable(me, c.project);
        if (Number(version) !== c.version) throw new ApiError(409, 'CONFLICT', '這張卡片剛被別人修改過，請重新讀取後再試。');
        await changeStatus(ctx, me, c, to, reason);
        results.push({ id, ok: true });
      } catch (e) {
        results.push({ id, ok: false, error: e.code || 'ERROR', message: e.message });
      }
    }
    return { results };
  });

  route('PATCH', '/api/cards/:id', async ({ ctx, me, req, params }) => {
    const body = await readJson(req);
    const c = await load(params.id, me);
    if (Object.hasOwn(body, 'parent')) {
      if (Object.keys(body).some(k => !['parent', 'version'].includes(k))) throw invalid('請單獨送出子母卡關係變更');
      const family = await parents.move(me, c, body.parent, body.version);
      if (family.parent) {
        await syncFlow(c.seq, ctx, null, me);
        await parents.resolvePrompt(c);
      }
      return { ...view(await load(params.id, me), await peopleMap(ctx)), ...family };
    }
    // AI 對人類紀錄卡唯一能做的：整理完標「已完成」並註明 mergedInto（不能改其他欄位）
    if (c.type === NOTE && me.kind !== 'human') {
      const keys = Object.keys(body).filter(k => k !== 'version');
      if (!(body.status === '已完成' && body.mergedInto && keys.every(k => ['status', 'mergedInto'].includes(k)))) throw aiNoteForbidden();
      const into = await load(String(body.mergedInto), me).catch(() => { throw invalid('mergedInto 要是看得到的卡號，例如 MAIN-12'); });
      if (into.type === NOTE) throw invalid('mergedInto 要是整理後的一般卡片，不能是另一張人類紀錄');
      if (into.project !== c.project) throw invalid('mergedInto 的卡要在同一個專案');
      if (c.status === '已完成') throw new ApiError(409, 'ALREADY_DONE', '這張人類紀錄已經是已完成。');
      const at = nowIso(), ch = statusChange(c, '已完成', me, at);
      invalidatePeople();
      await save(c, ch.sets, [...ch.logs, `已整理到 ${pub(into)}`], me, at);
      const merged = await load(params.id);
      return view(merged, await peopleMap(ctx), (await views.mergedInto([merged])).get(merged.seq));
    }
    // 認領：AI 可把「未指派、待整理或待處理、非決策」的卡片的負責人設為自己
    const claiming = me.kind === 'ai' && !c.owner_id && body.ownerId === me.id && c.type !== '決策' && c.type !== NOTE && ['待整理', '待處理'].includes(c.status);
    if (me.kind === 'ai' && body.status !== undefined && checkStatus(body.status) !== c.status && await flowManaged(c))
      throw new ApiError(409, 'FLOW_OWNS_STATUS', '這張卡的狀態由流程決定，請操作目前的步驟。');
    if (!claiming) requireEdit(me, c);
    if (body.version !== undefined && Number(body.version) !== c.version) {
      throw new ApiError(409, 'CONFLICT', '這張卡片剛被別人修改過，請重新讀取後再試。');
    }
    const statusFields = ['status', 'statusReason', 'version', 'closeChildren', 'detachUnchecked'];
    if (body.status !== undefined && checkStatus(body.status) !== c.status && (await flowManaged(c) || Object.keys(body).every(k => statusFields.includes(k)))) {
      if (me.kind === 'human' && Object.keys(body).some(k => !statusFields.includes(k))) throw invalid('請單獨送出流程卡的狀態變更。');
      const closedChildren = await changeStatus(ctx, me, c, body.status, statusReason(body), body);
      return { ...view(await load(params.id), await peopleMap(ctx)), ...(body.status === '已完成' ? { closedChildren } : {}) };
    }
    const people = await peopleMap(ctx), sets = {}, logs = [];
    let moved = null;
    for (const key of ['title', 'reason', 'next', 'blocker', 'criteria']) {
      const v = text(body, key, { required: key === 'title' });
      if (v !== undefined && v !== c[key]) {
        if (key === 'title' && c.is_release && !versionTitle.test(v)) throw invalid('版本卡需要以版本號開頭');
        sets[key] = v; logs.push(`${FIELD_LABEL[key]}已修改`);
      }
    }
    if (body.project !== undefined && body.project !== c.project) {
      await parents.rejectProjectMove(c);
      releases.assertCanMove(c);
      if (!PROJECTS.includes(body.project)) throw invalid(`project 需為：${projectsOf(me).join('、')}`);
      if (me.kind === 'ai' && !projectsOf(me).includes(body.project)) throw new ApiError(403, 'PROJECT_FORBIDDEN', '你不屬於這個專案，不能把卡片改到那個專案。');
      sets.project = body.project; logs.push(`專案改為 ${body.project}（原卡號 ${pub(c)}）`);
      sets.proj_no = null; // 在新專案拿新號；存檔後用同一條語句取號（先查再寫會在同時移卡時撞號）
      if (c.proj_no) moved = c; // 舊號留作別名、原專案不回收這個號
    }
    if (body.type !== undefined && checkType(body.type) !== c.type) {
      if (body.type === '決策' || c.type === '決策') throw new ApiError(400, 'TYPE_LOCKED', '決策卡片的類型不能改，工作或阻塞卡片也不能改成決策。請另外建立一張。');
      if (body.type === NOTE && me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '只有人類能把卡片改成人類紀錄。');
      if (!parents.accepted(body.type)) {
        await parents.rejectProjectMove(c);
        releases.assertCanMove(c);
      }
      sets.type = body.type; logs.push(`類型改為 ${body.type}`);
      // 人類紀錄 → 工作／阻塞：紀錄一起公開（預設）或刪掉
      if (c.type === NOTE && body.publishNotes === false) { sets.__dropNotes = true; logs.push('改類型時刪掉卡上的紀錄'); }
    }
    // 決策欄位：只有決策卡片、且尚未決定時可改；補充後自動回到決策者
    const touchesDecision = ['question', 'recommendation', 'impact', 'afterNext', 'options', 'deciderId'].some(k => body[k] !== undefined);
    if (touchesDecision) {
      if (c.type !== '決策') throw invalid('只有決策卡片可以填決策者、問題或選項');
      if (c.decision_result) throw new ApiError(409, 'DECIDED', '這張決策卡片已經決定了，不能再改決策內容；要重新討論請先把狀態改回「待確認」。');
      let edited = false;
      for (const key of ['question', 'recommendation', 'impact', 'afterNext']) {
        const v = text(body, key, { required: key === 'question' });
        if (v !== undefined && v !== c[DECISION_COL[key]]) { sets[DECISION_COL[key]] = v; logs.push(`${FIELD_LABEL[key]}已修改`); edited = true; }
      }
      if (body.options !== undefined) {
        const o = JSON.stringify(readOptions(body.options));
        if (o !== (c.options || '[]')) { sets.options = o; logs.push('選項已修改'); edited = true; }
      }
      if (body.deciderId !== undefined && body.deciderId !== c.decider_id) {
        if (me.kind !== 'human') throw new ApiError(403, 'FORBIDDEN', '只有人類成員能更換決策者。');
        const d = await validDecider(people, body.deciderId);
        sets.decider_id = d; logs.push(`決策者改為 ${people.get(d).name}`);
        if (c.status === '待確認' && c.wait_for_id === c.decider_id) sets.wait_for_id = d;
      }
      if (edited && c.status === '待確認' && c.wait_for_id && c.wait_for_id === c.proposer_id && c.proposer_id !== (sets.decider_id || c.decider_id)) {
        sets.wait_for_id = sets.decider_id || c.decider_id;
        logs.push(`已補充，改為等 ${people.get(sets.wait_for_id)?.name} 決定`);
      }
    }
    if (body.ownerId !== undefined) {
      const owner = await validPerson(people, body.ownerId, '負責人');
      if (me.kind === 'ai' && owner !== c.owner_id && owner !== me.id) {
        throw new ApiError(403, 'ASSIGN_OTHERS', 'AI 不能直接把卡片轉給別人；請在 next 寫清楚要誰接手。');
      }
      if (owner !== c.owner_id) { sets.owner_id = owner; logs.push(claiming ? `${people.get(owner)?.name} 認領了這張卡片` : `負責人改為 ${people.get(owner)?.name || '未指派'}`); }
    }
    if (body.waitForId !== undefined) {
      const w = await validPerson(people, body.waitForId, '等誰');
      // 決策卡下面的整體檢查不看等誰（決策者另有規則）；手動改成別人時照樣要同專案
      if (c.type === '決策' && w !== c.wait_for_id && w !== (sets.decider_id || c.decider_id)) sameProject(people, w, sets.project || c.project, '等誰');
      if (w !== c.wait_for_id) { sets.wait_for_id = w; logs.push(`等誰改為 ${people.get(w)?.name || '不用等人'}`); }
    }
    if (body.status !== undefined && checkStatus(body.status) !== c.status) {
      if (me.kind === 'ai' && c.type !== '決策' && c.owner_id !== me.id && !claiming) throw new ApiError(403, 'NOT_CARD_OWNER', '只有這張卡的負責 AI 能改狀態。');
      await notFlow(c, body.status);
      const ch = statusChange(c, body.status, me, nowIso());
      Object.assign(sets, ch.sets); logs.push(...ch.logs);
    }
    if (sets.owner_id !== undefined || sets.project !== undefined) sameProject(people, sets.owner_id !== undefined ? sets.owner_id : c.owner_id, sets.project || c.project, '負責人');
    // 人類紀錄的負責人、等誰只能是人類（AI 負責的卡要先換人類才能改成人類紀錄）
    if ((sets.type || c.type) === NOTE) humansOnly(people, [sets.owner_id !== undefined ? sets.owner_id : c.owner_id, sets.wait_for_id !== undefined ? sets.wait_for_id : c.wait_for_id], sets.type === NOTE);
    const dropNotes = sets.__dropNotes; delete sets.__dropNotes;
    if (c.type !== '決策' && (sets.wait_for_id !== undefined || sets.project !== undefined)) sameProject(people, sets.wait_for_id !== undefined ? sets.wait_for_id : c.wait_for_id, sets.project || c.project, '等誰');
    if (Object.keys(sets).length) {
      invalidatePeople(); // 團隊狀態快取一起失效
      await save(c, sets, logs, me, nowIso(), dropNotes);
      if (moved) await db.batch([ // 移走的號記成別名（舊訊息照樣查得到），並記下原專案用過的最大號（不回收）
        ["INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [`cardmoved:${moved.project}:${moved.proj_no}`, String(moved.seq)]],
        ["INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = CASE WHEN CAST(excluded.value AS BIGINT) > CAST(app_settings.value AS BIGINT) THEN excluded.value ELSE app_settings.value END", [`pnomax:${moved.project}`, String(moved.proj_no)]],
      ]);
      if (sets.project !== undefined) await assignProjNo(c.uid);

      const parts = [], to = [];
      if (sets.owner_id) { parts.push(claiming ? `${people.get(sets.owner_id)?.name} 認領` : `負責人改為 ${people.get(sets.owner_id)?.name}`); to.push(sets.owner_id); }
      if (sets.wait_for_id) {
        const after = await load(params.id);
        parts.push(c.type === '決策' ? `請 ${people.get(sets.wait_for_id)?.name} 決定` : `等 ${people.get(sets.wait_for_id)?.name}${after.blocker ? '：' + after.blocker : ''}`);
        to.push(sets.wait_for_id);
      }
      if (parts.length && !claiming && (sets.type || c.type) !== NOTE) await notifyCard(ctx, me, c, to, parts.join('；'), 'edit'); // 人類紀錄不發群組訊息
      if (sets.status) await afterClosedChange(ctx, me, c, c.status, sets.status);
      if (sets.owner_id !== undefined || sets.status) await syncFlow(c.seq, ctx);
    }
    const typos = me.kind === 'ai' ? typoWarnings(...['title', 'reason', 'next', 'blocker', 'criteria'].map(k => sets[k])) : [];
    return { ...view(await load(params.id), people), ...(typos.length ? { warnings: typos } : {}) };
  });

  // 決定：只有指定決策者（人類）能做。result 可以是某個選項、「不同意」（需寫原因）或「要求補充」（需寫要補什麼）
  // 卡片動作通知：以動作者身分在群組發一則 [通知] 並 @ 相關成員（走既有 @ 通知與門鈴）。
  // requestId 帶卡號＋事件＋卡片版本，同一動作不會重複發；動作者自己不通知；失敗不影響動作本身。
  async function notifyCard(ctx, me, c, toIds, summary, key, files = null) {
    const ids = [...new Set(toIds.filter(id => id && id !== me.id))];
    if (!ids.length && !files?.length) return; // 有附圖時沒人可通知也照發（只留紀錄），檔案才看得到
    const cur = await load(cardNo(c.seq));
    const tag = cur.project ? `【${projectName(cur.project)}】` : '';
    const plain = plainTitle(cur.title);
    const msg = `[通知] ${tag}${pub(cur)} ${plain}：${summary}`.slice(0, 1900);
    try {
      const r = await createMessage(ctx, me, { text: files?.length ? filesText(msg, files) : msg, requestId: `cardev_${c.uid}_${key}_${cur.version}`.slice(0, 128), recipientIds: ids, project: cur.project }, { fileIds: files?.length ? files.map(f => f.id) : null });
      await db.run('INSERT INTO card_msgs (card_seq, message_id) VALUES (?,?) ON CONFLICT DO NOTHING', c.seq, r.message.messageId);
    } catch (err) { console.error('card notify failed:', err.message); }
  }

  const links = cardLinks({ orm, readJson, guard: cardGuard, nowIso, peopleMap, projectsOf, isolatedFrom, projectName, createMessage, tools: { keyOf: pub, plainTitle, personRef: ref, load, canEdit } });
  // 卡片結案／重開後：子卡跟著結案，母卡和在等它的卡跟著變
  async function afterClosedChange(ctx, me, c, before, after, childSelection, cascade = true) {
    const changed = CLOSED_ST.includes(before) !== CLOSED_ST.includes(after);
    const closed = cascade && after === '已完成' && (changed || childSelection?.flowOnly)
      ? await parents.closeAttached(me, c, childSelection) : [];
    for (const child of closed) await afterClosedChange(ctx, me, child, null, '已完成', undefined, false);
    if (changed) {
      if (c.parent_seq) await links.touch([c.parent_seq], nowIso());
      await links.statusChanged(ctx, me, c, after);
    }
    return closed.map(pub);
  }

  // 卡片動作附檔（先用 POST /api/files?post=false 上傳），沒帶就是 null
  const cardFiles = (me, body) => (body.fileIds === undefined || body.fileIds === null ? null : checkFiles(me, body.fileIds));

  function humansOnly(people, ids, changingType = false) {
    for (const id of ids) {
      if (id && people.get(id)?.kind !== 'human') throw new ApiError(400, 'HUMAN_NOTE_HUMANS', changingType ? `負責人或等誰是 AI（${people.get(id)?.name}）：請先改成人類，才能改成人類紀錄。` : `人類紀錄的負責人、等誰只能是人類（${people.get(id)?.name || id} 是 AI）。`);
    }
  }
  // 新增卡片、給專案卡號、套流程。silent：流程自己會通知
  async function addCard(row, me) {
    const flowLock = await createFlowLock(row.project, row.type, undefined, me, row.uid, row.created_at);
    await db.batch([cardState.insert(row), [ASSIGN_PROJ_NO_SQL, [row.uid]], ...(flowLock ? [flowLock.statement] : [])]);
    return { card: await db.get('SELECT * FROM cards WHERE uid = ?', row.uid), silent: !!flowLock?.manual };
  }
  // 已經搬走的部分共用（card-tools.ts）
  const tools = {
    keyOf: pub, plainTitle, view, personRef: ref, markOf: mark, load, readText: text, readType: checkType, readStatus: checkStatus, readPerson: validPerson, readFiles: cardFiles, withFiles: filesText,
    canEdit, requireEdit, humansOnly, noteReadOnly: aiNoteForbidden, isFlowManaged: flowManaged, assertManualStatus: notFlow, statusChange, save, addCard, notify: notifyCard, afterStatus: afterClosedChange,
    claimOf: async seq => (await claimsOf(db, [seq])).get(seq),
  };
  const suggestions = cardSuggestions({ orm, readJson, guard: cardGuard, nowIso, randId, peopleMap, projectsOf, PROJECTS, isolatedFrom, parseLimit, invalidatePeople, createMessage, tools });
  const decisions = cardDecisions({ orm, readJson, guard: cardGuard, nowIso, peopleMap, invalidatePeople, tools });
  const actions = cardActions({ orm, readJson, guard: cardGuard, nowIso, peopleMap, projectsOf, projectName, invalidatePeople, syncFlow, canSeeMessage, createMessage, readReturn: readCardReturn, storeReturnFile: storeCardReturnFile, tools });

  const claimsBySeq = seqs => claimsOf(db, seqs);
  const reading = { orm, maybeArchive, peopleMap, projectsOf, claimsOf: claimsBySeq, tools, views, board: projectBoard, links, parents, actions };
  const list = cardList({ ...reading, projectsIn, isolatedFrom, workspaceOf, accessList, parseLimit, searchQuota, cardSeqByKey, flowViews, flowWarning, boardLimit });
  const detail = cardDetail({ ...reading, guard: cardGuard, workflowOf, reviewOf, uploadsOf, releases });
  const stats = cardStats({ orm, peopleMap, projectsOf, projectsIn, workspaceOf, views });

  // 伺服器代開工作卡（知識庫整理卡）：負責人直接是指定的 AI、狀態待處理；建立者記 me（按的人或上傳的人）
  async function createCardBy(me, { project, title, reason = '', next = '', criteria = '', ownerId, requestId, initialFlow }) {
    const at = nowIso(), uid = randId('card');
    const row = {
      uid, type: '工作', title: title.slice(0, CARD_LIMITS.title), reason: reason.slice(0, CARD_LIMITS.reason), owner_id: ownerId || null,
      status: '待處理', next: next.slice(0, CARD_LIMITS.next), blocker: '', wait_for_id: null, criteria: criteria.slice(0, CARD_LIMITS.criteria),
      created_by: me.id, request_id: requestId || null, created_at: at, updated_at: at, project,
    };
    if (initialFlow) {
      const { flow, revision } = initialFlow;
      const [added] = await db.batch([
        cardState.insert({ ...row, request_id: requestId }, { tail: ' ON CONFLICT (created_by, request_id) DO NOTHING' }),
        [ASSIGN_PROJ_NO_SQL, [uid]],
        [`INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, from_step, set_by, at)
          SELECT seq,?,?,?,?,?,? FROM cards WHERE uid = ?`, [flow.id, revision, JSON.stringify(flow), null, 'system', at, uid]],
        [`INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT seq,?,?,?,? FROM cards WHERE uid = ?`,
          [at, me.id, '系統', '建立卡片（類型：工作）', uid]],
      ]);
      const c = added ? await db.get('SELECT * FROM cards WHERE uid = ?', uid)
        : await db.get('SELECT * FROM cards WHERE created_by = ? AND request_id = ?', me.id, requestId);
      return { ...c, key: pub(c) };
    }
    const { card: c } = await addCard({ ...row, owner_id: ownerId }, me);
    await db.batch(logStmt(c.seq, me, ['建立卡片（類型：工作）'], at));
    return { ...c, key: pub(c) };
  }
  const cardLog = (seq, me, text) => db.batch(logStmt(seq, me, [text], nowIso()));
  return { routes: [list.routes, stats.routes, detail.routes, suggestions.routes, decisions.routes, actions.routes, links.routes, parents.routes, releases.routes], listSuggestions: suggestions.list, listCards: list.list, createCardBy, cardLog, waitingOf: links.waitingOf, afterClosedChange, closeSelection: parents.closeSelection, closedOn: parents.closedOn, resolveParentPrompt: parents.resolvePrompt };
}
