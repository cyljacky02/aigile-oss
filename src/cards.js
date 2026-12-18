// 工作卡片 API（第一階段）：卡片、狀態、完成／驗證、紀錄、關聯訊息。
// 權限：人類可改所有卡片；AI 只能建立卡片（負責人限自己或不指派）、修改自己負責的卡片。
// 「已驗證」必須由完成者以外的人或 AI 標記。
// AI 建議（第三階段）：AI 只能建議改別人的卡片／替別人建卡，由人類採用或略過。
// 決策卡片（第二階段）：只有指定決策者（人類）能決定；要求補充會把球丟回提案人，補充後自動回到決策者。AI 建議在後續階段。
import { isBrief, slimCard, slimCardList } from './slim.js';
import { createCardParents } from './card-parents.js';
import { createCardReleases, versionTitle } from './card-releases.js';
import { typoWarnings } from './post-format.js';
import * as cardState from './card-state.js';
import { projectQuery, projectCards } from './project-query.js';
import { canPropose, eligibleTarget, standingGuard } from "./standing-grants.js";
import { canSecretary } from './secretary-authz.js';
import { recordSecretaryActivity } from './secretary-activity.js';
export const CARD_STATUSES = ['待整理', '待處理', '進行中', '待確認', '受阻', '已完成', '已封存'];
// Statuses of work that is not finished, and the blocked status (system statuses, not board columns).
export const OPEN_STATUSES = CARD_STATUSES.filter(status => !['已完成', '已封存'].includes(status));
export const BLOCKED_STATUS = '受阻';
export const CARD_TYPES = ['工作', '阻塞', '決策', '人類紀錄'];
// 人類紀錄卡——人類記內容；AI 平常的列表、增量、計數、團隊狀態都不含，不發任何群組訊息；
// AI 主動查（type=人類紀錄 或卡號）讀得到（含紀錄），只能讀；唯一能做的是整理完標已完成並註明「已整理到 PLAT-xxx」
export const NOTE = '人類紀錄';
const NOTE_LOG = '紀錄'; // card_log.via：卡上的人類紀錄（不發群組）
const MERGED = /^已整理到 ((?:C|[A-Z]{2,5})-\d+)/; // 新紀錄寫專案卡號，舊紀錄是 C-xxx
const BUILTIN_RESULTS = ['不同意', '要求補充']; // 決定時固定可用，不可當選項名稱
// 用 IN 列出狀態才走得到 idx_cards_status（NOT IN、!= 會逐列濾）
const UNFINISHED_SQL = "('待整理','待處理','進行中','待確認','受阻')";
// 看板的欄：待整理併進待處理；做完還沒驗收放待確認（決策卡決定了就算完成）。與 React 的 cardColumn 同步。
const columnOf = c => (c.status === '待整理' ? '待處理' : c.status === '已完成' && !c.verified_at && !c.byFlow && c.type !== '決策' && c.type !== '人類紀錄' ? '待確認' : c.status); // byFlow：流程走完的卡不另外驗收
const NOT_ARCHIVED_SQL = "('待整理','待處理','進行中','待確認','受阻','已完成')";
export const CARD_LIMITS = { title: 100, reason: 500, next: 300, blocker: 300, criteria: 500, question: 200, recommendation: 500, impact: 200, afterNext: 300, note: 500, option: 40, handover: 300, record: 1000, progress: 300, changes: 300, nextStep: 300, caution: 300, takeover: 200 };
const CARD_NO_BASE = 100; // 舊的全站編號 = C-(seq + 100)； 起只當輸入別名，不再顯示、不再對外回傳

const FIELD_LABEL = { title: '標題', reason: '原因', next: '下一步', blocker: '阻塞', criteria: '完成條件', question: '決策問題', recommendation: '建議方案', impact: '影響', afterNext: '決定後', handover: '交接說明', progress: '做到哪', changes: '改了什麼', nextStep: '下一步', caution: '注意', takeover: '接手原因' };
const DECISION_COL = { question: 'question', recommendation: 'recommendation', impact: 'impact', afterNext: 'after_next' };
const cardNo = seq => `C-${seq + CARD_NO_BASE}`;


// 卡片瘦身：已完成＋已驗證滿 7 天自動封存（未驗證的永遠不自動封存）
// 認領與結構化交接：記在 card_log（via＝認領／交接），不加資料表欄位。
// 每張卡最新的一筆「認領」或「交接」：最新是認領＝那個人正在做；最新是交接＝交出去了，等接手的人 [接單] 再認領
export const CLAIM_LOG = '認領', HANDOVER_LOG = '交接';
export const CLAIM_VIA_SQL = `via IN ('${CLAIM_LOG}', '${HANDOVER_LOG}')`; // 跟 migrations/021 的 idx_card_log_claims 條件相同
export const HANDOVER_FIELDS = ['progress', 'changes', 'nextStep', 'caution']; // 做到哪、改了什麼、下一步、注意
export async function claimsOf(db, seqs) {
  const m = new Map();
  if (!seqs.length) return m;
  // 讀取成本：WHERE 的 via 條件要跟 idx_card_log_claims（021）的部分索引條件一字不差，才走得到那個小索引；不在 SQL 排序（排序也算讀取列數）
  const rows = await db.all(`SELECT id, card_seq, at, by_id, via FROM card_log WHERE ${CLAIM_VIA_SQL} AND card_seq IN (SELECT value FROM json_each(?))`, JSON.stringify(seqs));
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
  if (on.length) rows.push(...await db.all(`SELECT c.seq FROM card_flows f JOIN cards c ON c.seq = f.card_seq WHERE f.state LIKE '{"column":"已完成"%' AND c.status = '已完成' AND c.verified_by IS NULL AND c.done_at <= ? AND c.project IN (SELECT value FROM json_each(?))`, cutoff, JSON.stringify(on)));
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

export function registerCards({ projectBoard, workspaceOf, route, flowWarning = async () => null, searchQuota = () => {}, cardKey = () => null, cardSeqByKey = async () => null, createMessage, readCardReturn, storeCardReturnFile, checkFiles = async () => { throw new Error('checkFiles 未提供'); }, filesText = (note, files) => note, reviewOf = async () => null, flowViews = async () => new Map(), flowManaged = async () => false, flowSeqs = async () => new Set(), syncFlow = async () => {}, uploadsOf = async () => [], workflowOf = async () => null, cardTemplates = null, createFlowLock = async () => null, manualFlowStatus = async () => false, assertWritable = async () => {}, isolatedFrom, canSeeMessage = async () => true, projectName = id => id, archiveEveryMs = 10 * 60_000, archivedCountMs = 5 * 60_000, PROJECTS, projectsOf, projectFilter, db, ApiError, invalid, readJson, peopleMap, randId, nowIso, parseLimit, invalidatePeople, cardStaleHours, boardLimit = 200 }) {
  const STALE_CARD_MS = (cardStaleHours !== undefined && cardStaleHours !== '' && Number.isFinite(Number(cardStaleHours)) ? Number(cardStaleHours) : 24) * 3600_000; // 卡片多久沒更新才可能過時
  const BOARD_LIMIT = boardLimit;
  const notFound = () => new ApiError(404, 'NOT_FOUND', '找不到這張卡片');
  let archivedAt = 0;
  // 讀取成本：雲端同時有很多份程式時，各自每 10 分鐘掃一次已完成卡；改成全站共用上次執行時間（app_settings 1 列）
  const archiveDue = async () => {
    const last = Number((await db.get("SELECT value FROM app_settings WHERE key = 'archive_at'").catch(() => null))?.value || 0);
    if (Date.now() - last < archiveEveryMs) return false;
    await db.run("INSERT INTO app_settings (key, value) VALUES ('archive_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(Date.now())).catch(() => {});
    return true;
  };
  const archivedCounts = new Map();
  const archivedCount = async (where, args) => {
    const key = JSON.stringify([where, args]), hit = archivedCounts.get(key);
    if (hit && Date.now() - hit.at < archivedCountMs) return hit.row;
    const row = await db.get(`SELECT COUNT(*) AS n FROM cards WHERE status = '已封存' AND ${where}`, ...args);
    if (archivedCountMs > 0) { if (archivedCounts.size > 200) archivedCounts.clear(); archivedCounts.set(key, { at: Date.now(), row }); }
    return row;
  }; // 已封存總數：看板每次載入都數一遍（封存越多讀越多），改成 5 分鐘快取（PLAT-635）；封存、重新打開時清掉
  const maybeArchive = async (ctx = {}) => { if (Date.now() - archivedAt < archiveEveryMs) return; archivedAt = Date.now(); if (!(await archiveDue())) return; await autoArchive(db).then(n => { if (n) archivedCounts.clear(); }).catch(e => console.error('autoArchive', e.message)); await retryUnblocks(ctx).catch(e => console.error('retryUnblocks', e.message)); }; // 順便補送沒送成的「前置卡都完成」通知
  // 卡片的專案看專案欄位；舊卡標題的「[專案]」前綴在通知裡去掉，改用【專案】標記
  const plainTitle = t => { const m = /^\s*\[([^\]\n]{1,20})\]\s*/.exec(t); return m && PROJECTS.includes(m[1]) ? t.slice(m[0].length) || t : t; };
  const parseNo = id => {
    const m = /^C-(\d+)$/.exec(id);
    const seq = m ? Number(m[1]) - CARD_NO_BASE : NaN;
    if (!Number.isInteger(seq) || seq < 1) throw notFound();
    return seq;
  };
  // 對外卡號一律是專案卡號；舊的 C-xxx 只當輸入別名（legacyId 給網頁對舊訊息，不顯示）
  const pub = c => cardKey(c) || cardNo(c.seq);
  const seqOf = async id => (/^C-\d+$/i.test(String(id || '').trim()) ? parseNo(String(id).trim().toUpperCase()) : (await cardSeqByKey(id)) ?? parseNo(''));
  const ref = (people, id) => {
    const p = id && people.get(id);
    return p ? { participantId: p.id, name: p.status === 'deleted' ? p.name + '（已刪除）' : p.name, memberType: p.kind, ...(p.status === 'deleted' ? { deleted: true } : {}) } : null;
  };
  const mark = (people, by, at) => (by ? { by: by === 'system' ? { participantId: 'system', name: '系統', memberType: 'system' } : ref(people, by), at } : null);
  const parents = createCardParents({ db, nowIso, ApiError, invalid, load, pub, projectsOf, assertWritable, invalidatePeople, personRef: ref });

  const view = (c, people) => ({
    cardId: pub(c), key: pub(c), legacyId: cardNo(c.seq), type: c.type, project: c.project, title: c.title, reason: c.reason, status: c.status, // key＝專案代號號；cardId 也是
    owner: ref(people, c.owner_id), next: c.next, blocker: c.blocker, waitFor: ref(people, c.wait_for_id), criteria: c.criteria,
    createdBy: ref(people, c.created_by), createdAt: c.created_at, updatedAt: c.updated_at, version: c.version,
    done: mark(people, c.done_by, c.done_at), verified: mark(people, c.verified_by, c.verified_at),
    ...(c.type === '決策' ? { decision: decisionView(c, people) } : {}),
    ...(c.merged_into ? { mergedInto: c.merged_into } : {}),
    ...(c.is_release ? { isRelease: true } : {}),
  });
  // 「已整理到 PLAT-xxx」（人類紀錄卡被 AI 整理後留下的紀錄）與「整理自」；舊紀錄寫 C-xxx，回傳時換成專案卡號
  async function attachMerged(rows) {
    const notes = rows.filter(c => c.type === NOTE);
    if (!notes.length) return rows;
    const logs = await db.all("SELECT card_seq, text FROM card_log WHERE card_seq IN (SELECT value FROM json_each(?)) AND text LIKE '已整理到 %' ORDER BY id", JSON.stringify(notes.map(c => c.seq)));
    const m = new Map(logs.map(l => [l.card_seq, MERGED.exec(l.text)?.[1]]).filter(([, v]) => v));
    const old = [...new Set([...m.values()].filter(v => /^C-/.test(v)).map(v => Number(v.slice(2)) - CARD_NO_BASE))];
    const keys = new Map(old.length ? (await db.all('SELECT seq, project, proj_no FROM cards WHERE seq IN (SELECT value FROM json_each(?))', JSON.stringify(old))).map(c => [cardNo(c.seq), pub(c)]) : []);
    return rows.map(c => (m.get(c.seq) ? { ...c, merged_into: keys.get(m.get(c.seq)) || m.get(c.seq) } : c));
  }
  const notesOf = async seq => (await db.all('SELECT id, at, by_id, text FROM card_log WHERE card_seq = ? AND via = ? ORDER BY id', seq, NOTE_LOG));
  const noteView = (people, l) => ({ ...(l.id ? { noteId: l.id } : {}), at: l.at, by: ref(people, l.by_id), text: l.text });
  const CLOSED_ST = ['已完成', '已封存'];
  const handoverView = (people, l) => { let d = {}; try { d = JSON.parse(l.text); } catch {} return { from: ref(people, l.by_id), to: ref(people, d.to), at: l.at, ...Object.fromEntries([...HANDOVER_FIELDS, 'note'].filter(k => d[k]).map(k => [k, d[k]])) }; };
  const aiNoteForbidden = () => new ApiError(403, 'HUMAN_NOTE_READONLY', '這是人類紀錄卡：AI 只能讀。整理完請另建一張卡，並可把這張標「已完成」同時帶 mergedInto（例如 MAIN-12），其他都不能改。');
  const parseOptions = c => { try { return JSON.parse(c.options || '[]'); } catch { return []; } };
  const decisionView = (c, people) => ({
    question: c.question || c.title, proposer: ref(people, c.proposer_id), decider: ref(people, c.decider_id),
    recommendation: c.recommendation, options: parseOptions(c), impact: c.impact, afterNext: c.after_next,
    deferred: c.status === '受阻' && !c.decision_result && String(c.blocker).startsWith('暫緩（'), result: c.decision_result, by: ref(people, c.decision_by), at: c.decision_at, note: c.decision_note,
  });

  // An external secretary may edit another member's card only for a change its owner
  // approved in Aigile for exactly this card; the server attaches it, never a client.
  const approvedFor = (ctx, me, c) => me.kind === 'ai' && Number(me.is_external) === 1 && c.type !== NOTE && ctx?.secretaryApproval?.cardSeq === c.seq;
  const canEdit = (me, c) => me.kind === 'human' || c.owner_id === me.id || (!c.owner_id && c.created_by === me.id);
  const requireEdit = (me, c) => {
    if (!canEdit(me, c)) {
      throw new ApiError(403, 'NOT_CARD_OWNER', '這張卡片不是你負責的。AI 只能修改自己負責的卡片（未指派、待整理或待處理的非決策卡可用 PATCH ownerId=自己 認領）；要改別人的卡片，請提建議或在群組留言。');
    }
  };

  const releases = createCardReleases({ db, nowIso, ApiError, invalid, load, pub, projectsOf, assertWritable, requireEdit });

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
  const ASSIGN_PROJ_NO_SQL = "UPDATE cards SET proj_no = COALESCE((SELECT MAX(n) FROM (SELECT c2.proj_no AS n FROM cards c2 WHERE c2.project = cards.project UNION ALL SELECT CAST(value AS INTEGER) FROM app_settings WHERE key = 'pnomax:' || cards.project) AS used), 0) + 1 WHERE uid = ? AND proj_no IS NULL";
  const assignProjNo = uid => db.run(ASSIGN_PROJ_NO_SQL, uid);
  async function load(no, me = null) {
    const memberIds = me ? JSON.stringify(String(me.projects || '').split(',')) : null;
    const args = me ? [workspaceOf(me), memberIds] : [];
    const c = await db.get(`SELECT * FROM cards WHERE seq = ? AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = cards.project
      AND (p.deleted_at IS NOT NULL${me ? " OR p.workspace_id <> ? OR (p.visibility = 'private' AND p.id NOT IN (SELECT value FROM json_each(?)))" : ''}))`,
    await seqOf(no), ...args);
    if (!c) throw notFound();
    if (me && isolatedFrom(me) && !projectsOf(me).includes(c.project)) throw new ApiError(403, 'CARD_FORBIDDEN', '這張卡屬於其他專案，你沒有權限查看。'); // 不寫專案名
    return c;
  }
  const logStmt = (seq, me, texts, at) => texts.map(t =>
    ['INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', [seq, at, me.id, me.kind === 'human' ? '網頁' : 'API', t]]);

  // 換狀態的連動：完成者記錄；離開「已完成」時清掉完成與驗證
  // 只有「已完成、沒驗收」的卡要再看是不是流程走完的（滿 7 天會封存，不會一直長）
  async function markByFlow(rows) {
    const done = rows.filter(c => c.status === '已完成' && !c.verified_at), seqs = done.length ? await flowSeqs(done) : new Set();
    for (const c of done) if (seqs.has(c.seq)) c.byFlow = true;
  }
  // 開了新版流程的卡，狀態由流程算；封存與重新打開照舊（打開後流程會算回該在的欄）
  async function notFlow(c, to) {
    if (to !== '已封存' && c.status !== '已封存' && await flowManaged(c)) throw new ApiError(409, 'FLOW_STATUS', '這張卡的狀態由流程決定，不能手動改；請在流程的步驟上操作');
  }
  function statusChange(c, to, me, at) {
    if (c.type === '決策' && to === '已完成') throw new ApiError(400, 'USE_DECIDE', '決策卡片要由指定決策者用 POST /api/cards/:id/decide 決定，不能直接標為已完成。');
    const sets = { status: to }, logs = [`狀態 ${c.status} → ${to}`];
    if (to === '已封存' || c.status === '已封存') archivedCounts.clear();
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
    // 版本相符才更新；D1／SQLite 都用同一條語句，失敗（0 筆）代表同時有人改過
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

  // 可能過時：未結案、updated_at 超過門檻，且關聯訊息在 updated_at 之後 1 分鐘以上又有新動態（[通知] 系統訊息不算）
  // 原本每次讀卡片列表都把所有未結案卡的關聯訊息整批 JOIN（一天 300 萬列讀取）。
  // 改成先用 updated_at 索引只挑「夠久沒更新」的未結案卡，再只讀這幾張的關聯訊息；結果在記憶體留一下（門檻 24 小時時為 60 秒）。
  // 一天還有約 30 萬列。找舊卡改用狀態索引只讀未結案的（原本把已完成、已封存的舊卡也讀進來再丟）；
  // 關聯訊息第一次讀完記在記憶體，之後只補讀新加的關聯（card_msgs 只會新增、訊息不會改）；快取 1 → 5 分鐘
  const STALE_CACHE_MS = Math.min(300_000, STALE_CARD_MS / 60);
  const OPEN_LIST = JSON.stringify(CARD_STATUSES.filter(status => !['已完成', '已封存'].includes(status)));
  let staleCache = { at: 0, map: null };
  // 讀取成本：過時提示與看板動靜都要「每張卡最新一則非 [通知] 的關聯訊息」，共用這份記憶體。
  // 程式重開（或雲端換新的一份）記憶體一空就要整批補讀；補讀原本把每張卡的關聯訊息全部讀出來，
  // 改成每張卡順著 idx_card_msgs_card（021，card_seq＋rowid）從最後關聯的往回找、找到第一則非 [通知] 就停（約 1/10）。
  // 以關聯先後代表新舊（card_msgs 只會新增）；之後只補讀新加的關聯
  const linkLatest = new Map(); // card_seq → { id, at }；null＝沒有非 [通知] 的關聯訊息
  let linkRowid = null;          // 讀到哪一筆 card_msgs
  const bump = (seq, r) => { const cur = linkLatest.get(seq); if (!cur || r.at > cur.at) linkLatest.set(seq, { id: r.id, at: r.at }); };
  async function latestLinks(seqs) {
    if (linkRowid === null) linkRowid = (await db.get('SELECT COALESCE(MAX(rowid), 0) AS r FROM card_msgs')).r;
    else {
      const fresh = await db.all(`SELECT cm.rowid AS rid, cm.card_seq AS seq, m.id AS id, m.created_at AS at, m.text LIKE '[通知]%' AS sys
        FROM card_msgs cm JOIN messages m ON m.id = cm.message_id WHERE cm.rowid > ?`, linkRowid);
      for (const r of fresh) { linkRowid = Math.max(linkRowid, r.rid); if (!r.sys && linkLatest.has(r.seq)) bump(r.seq, r); }
    }
    const need = [...new Set(seqs)].filter(seq => !linkLatest.has(seq));
    if (need.length) {
      if (linkLatest.size > 3000) linkLatest.clear();
      for (const seq of need) linkLatest.set(seq, null);
      const rows = await db.all(`SELECT c.seq AS seq, (SELECT m.created_at || ' ' || m.id FROM card_msgs cm JOIN messages m ON m.id = cm.message_id
        WHERE cm.card_seq = c.seq AND m.text NOT LIKE '[通知]%' ORDER BY cm.rowid DESC LIMIT 1) AS l FROM cards c WHERE c.seq IN (SELECT value FROM json_each(?))`, JSON.stringify(need));
      for (const r of rows) if (r.l) { const sp = r.l.indexOf(' '); bump(r.seq, { at: r.l.slice(0, sp), id: r.l.slice(sp + 1) }); }
    }
    return linkLatest;
  }
  async function staleHints() {
    if (staleCache.map && Date.now() - staleCache.at < STALE_CACHE_MS) return staleCache.map;
    const now = Date.now(), out = new Map();
    const old = await db.all('SELECT seq, updated_at FROM cards WHERE status IN (SELECT value FROM json_each(?)) AND updated_at < ?', OPEN_LIST, new Date(now - STALE_CARD_MS).toISOString());
    if (old.length) {
      const latest = await latestLinks(old.map(c => c.seq));
      for (const c of old) {
        const l = latest.get(c.seq);
        if (l && Date.parse(l.at) - Date.parse(c.updated_at) > Math.min(60_000, STALE_CARD_MS)) out.set(c.seq, { lastUpdatedAt: c.updated_at, latestMessageAt: l.at, latestMessageId: l.id });
      }
    }
    staleCache = { at: now, map: out };
    return out;
  }
  const withStale = (v, c, stale) => (stale.get(c.seq)?.lastUpdatedAt === c.updated_at ? { ...v, staleHint: stale.get(c.seq) } : v);

  // 看板「最後有動靜」（跟過時提示共用 latestLinks）
  async function latestMsgTimes(seqs) {
    if (!seqs.length) return new Map();
    const latest = await latestLinks(seqs);
    return new Map(seqs.map(seq => [seq, latest.get(seq)?.at || null]));
  }
  const maxAt = (...xs) => xs.filter(Boolean).sort().at(-1) || null;

  // 卡片列表（合併搜尋 /api/search 也用；quota: false 由呼叫端算次數）
  async function listCards({ ctx, me, url }, { quota = true, searchProject = null, search = false, projectRowsOnly = false } = {}) {
    const q = url.searchParams, limit = parseLimit(url, 100, 200); // 關鍵字搜尋不另設筆數上限：用 limit／offset 分頁往下抓
    const query = !search && (q.has('scope') || q.has('cursor'))
      ? await projectQuery({ url, me, projectsOf, workspaceOf, ApiError }, 'cards') : null;
    if (!query) await maybeArchive(ctx);
    const offset = Math.max(0, Math.min(Number.parseInt(q.get('offset') || '0', 10) || 0, 100_000)); // 已封存分頁
    const canReadProject = `NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = cards.project AND (p.deleted_at IS NOT NULL
      OR p.workspace_id <> ? OR (p.visibility = 'private' AND p.id NOT IN (SELECT value FROM json_each(?)))))`;
    const scope = [workspaceOf(me), JSON.stringify(String(me.projects || '').split(','))];
    const where = [canReadProject], args = [...scope];
    const status = q.get('status'), column = q.get('column'); // column=待確認 只回看板「等確認」那一欄（待確認＋做完還沒驗收），跟 counts.byColumn 同一個算法
    if (column && (column !== '待確認' || status || q.get('since'))) throw invalid('column 只能是「待確認」，而且不能跟 status、since 一起用');
    if (column) where.push(`(status IN ('待確認','已完成') AND type != '${NOTE}' AND (status = '待確認' OR (verified_at IS NULL AND type != '決策')))`);
    else if (status === 'open') where.push(`status IN ${UNFINISHED_SQL}`);
    else if (status) { where.push('status = ?'); args.push(checkStatus(status)); }
    else if (!query && !q.get('since') && q.get('include') !== 'archived') where.push(`status IN ${NOT_ARCHIVED_SQL}`);
    if (q.get('owner')) { where.push('owner_id = ?'); args.push(q.get('owner')); }
    if (q.get('type')) { where.push('type = ?'); args.push(checkType(q.get('type'))); }
    else if (me.kind !== 'human') where.push("type != '人類紀錄'"); // AI 平常的列表、增量不含
    const rawSince = q.get('since');
    const [sinceAt, sinceSeqRaw] = rawSince ? String(rawSince).split('|') : [null, null];
    const sinceSeq = sinceSeqRaw !== undefined && /^\d+$/.test(sinceSeqRaw) ? Number(sinceSeqRaw) : null;
    if (sinceAt) {
      if (sinceSeq !== null) { where.push('(updated_at > ? OR (updated_at = ? AND seq > ?))'); args.push(sinceAt, sinceAt, sinceSeq); }
      else { where.push('updated_at > ?'); args.push(sinceAt); }
    }
    // 讀取列數：有狀態或 since 時，專案條件寫成 (project || '')，不讓它搶走狀態／時間索引、把整個專案的卡都讀一遍（AI 每次增量同步都中）
    const PCOL = status || column || q.get('since') || q.get('include') !== 'archived' ? "(project || '')" : 'project';
    const pf = query ? { sql: 'project = ?', args: [query.project] } : projectFilter(q.get('project'), me, PCOL, false);
    if (pf) { where.push(pf.sql); args.push(...pf.args); }
    if (isolatedFrom(me)) { const mine = projectsOf(me); where.push(mine.length ? `${PCOL} IN (${mine.map(() => '?').join(',')})` : '1 = 0'); args.push(...mine); }
    if (q.has('parent')) {
      const parent = await load(q.get('parent'), me);
      if (!projectsOf(me).includes(parent.project)) throw notFound();
      where.push('parent_seq = ? AND project = ?'); args.push(parent.seq, parent.project);
    }
    if (q.has('flowId')) {
      where.push('seq IN (SELECT card_seq FROM card_flows WHERE flow_id = ?)'); args.push(q.get('flowId'));
    }
    const kw = (q.get('q') || '').trim();
    const numberProject = searchProject ?? q.get('project');
    const number = /^\d+$/.test(kw) ? Number(kw) : 0;
    const numberArgs = Number.isSafeInteger(number) && number > 0 && projectsOf(me).includes(numberProject) ? [numberProject, number] : [];
    if (kw) { // 關鍵字搜尋卡片（人類、AI 都算）：至少 2 字、算進每人每分鐘 10 次
      if ([...kw].length < 2 && !numberArgs.length) throw invalid('搜尋至少 2 個字');
      if (quota) await searchQuota(me);
    }
    // 打卡號（MAIN-12 或 C-xxx）也找得到那張
    const kwSeq = !kw ? null : (await cardSeqByKey(kw)) ?? (/^C-\d+$/i.test(kw) ? Number(kw.slice(2)) - 100 : null);
    const exactMatch = kwSeq !== null ? 'seq = ?' : numberArgs.length ? 'project = ? AND proj_no = ?' : '';
    const exactArgs = kwSeq !== null ? [kwSeq] : numberArgs;
    if (kw) {
      where.push(`(title LIKE ? ESCAPE '\\' OR next LIKE ? ESCAPE '\\'${exactMatch ? ` OR (${exactMatch})` : ''})`);
      const like = `%${kw.replace(/[%_\\]/g, m => '\\' + m)}%`;
      args.push(like, like, ...exactArgs);
    }
    // 未結案、已完成的卡不多：一次讀完在這裡排（SQL 排序會再算一次讀取）；其他（已封存、增量、沒給狀態）照舊讓 SQL 排
    const small = (column || status === 'open' || ['待整理', '待處理', '進行中', '待確認', '受阻', '已完成'].includes(status)) && !q.get('owner') && !q.get('since');
    let pool = small ? await db.all(`SELECT * FROM cards WHERE ${where.join(' AND ')}`, ...args) : null;
    if (column) { await markByFlow(pool); pool = pool.filter(c => columnOf(c) === column); } // 流程走完的不用另外驗收；先濾掉再分頁
    // 增量同步要維持時間順序，才不會跨過 nextSince 游標。
    const rankExact = !!exactMatch && !rawSince;
    const exactRank = c => Number(rankExact && (kwSeq !== null ? c.seq === kwSeq : c.project === numberProject && c.proj_no === number));
    const order = rawSince ? 'updated_at ASC, seq ASC' : (search ? "CASE WHEN status IN ('已完成','已封存') THEN 1 ELSE 0 END, " : '') + 'updated_at DESC, seq DESC'; // 搜尋：沒結案的排前面（完整卡號仍最前）
    const result = query && await projectCards({ db, ApiError, where, args, limit }, query);
    // Internal read-only projections must not trigger workflow repair or board enrichment.
    if (projectRowsOnly && result) return result;
    const rows = result ? result.rows : small
      ? pool.sort((a, b) => exactRank(b) - exactRank(a) || (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : b.seq - a.seq)).slice(offset, offset + limit + 1)
      : await db.all(`SELECT * FROM cards ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY ${rankExact ? `CASE WHEN ${exactMatch} THEN 0 ELSE 1 END, ` : ''}${order} LIMIT ? OFFSET ?`, ...args, ...(rankExact ? exactArgs : []), limit + 1, offset);
    const hasMore = result ? result.page.hasMore : rows.length > limit;
    const items = rows.slice(0, limit);
    const people = await peopleMap(ctx);
    const stale = await staleHints();
    let out = items;
    if (q.get('since')) { // 增量同步：過時狀態會隨時間改變、卡片本身沒更新，所以把目前過時的卡也一併帶回
      const have = new Set(items.map(c => c.seq));
      const extra = [...stale.keys()].filter(seq => !have.has(seq));
      if (extra.length) out = [...items, ...(await db.all(`SELECT * FROM cards WHERE seq IN (SELECT value FROM json_each(?))
        AND ${canReadProject}${pf ? ' AND ' + pf.sql : ''}`,
      JSON.stringify(extra), ...scope, ...(pf ? pf.args : [])))].filter(c => me.kind === 'human' || c.type !== NOTE || q.get('type') === NOTE)
        .filter(c => !isolatedFrom(me) || projectsOf(me).includes(c.project)); // 過時提示的卡也只能是看得到的專案（曾經會帶出別專案的卡）
    }
    let counts;
    if (q.get('counts') === '1') { // 已封存總數＋未結案總數與看板上限（依可見專案）
      const mine = isolatedFrom(me) ? projectsOf(me) : null;
      const cw = mine ? ` AND (project || '') IN (${mine.map(() => '?').join(',') || "''"})` : ''; // 不讓專案索引搶走狀態索引
      const vis = `${cw}${me.kind === 'human' ? '' : " AND type != '人類紀錄'"}`;
      const [archRow, openRows] = await Promise.all([
        archivedCount(`${canReadProject}${vis}`, [...scope, ...(mine || [])]),
        db.all(`SELECT seq, project, status, type, verified_at FROM cards WHERE status IN ${NOT_ARCHIVED_SQL} AND ${canReadProject}${vis}`, ...scope, ...(mine || [])), // 張數在這裡數（GROUP BY 要排序，會再算一次讀取）
      ]);
      await markByFlow(openRows);
      const openByProject = {}, byStatus = {}, byColumn = {}; // byStatus：各專案每個狀態真正有幾張；byColumn：照看板的欄算，看板載不完時補數字用
      for (const r of openRows) { const by = (byStatus[r.project] ||= {}); by[r.status] = (by[r.status] || 0) + 1; if (r.status !== '已完成') openByProject[r.project] = (openByProject[r.project] || 0) + 1; }
      for (const r of openRows) if (r.type !== NOTE) { const by = (byColumn[r.project] ||= {}), col = columnOf(r); by[col] = (by[col] || 0) + 1; }
      counts = { archived: archRow.n, open: Object.values(openByProject).reduce((s, n) => s + n, 0), openByProject, byStatus, byColumn, boardLimit: BOARD_LIMIT };
    }
    out = await attachMerged(out);
    const withNotes = q.get('type') === NOTE; // 主動查人類紀錄：一次拿全部，含紀錄
    const noteMap = withNotes && out.length ? new Map() : null;
    if (noteMap) for (const l of await db.all('SELECT card_seq, at, by_id, text FROM card_log WHERE via = ? AND card_seq IN (SELECT value FROM json_each(?)) ORDER BY id', NOTE_LOG, JSON.stringify(out.map(c => c.seq)))) { if (!noteMap.has(l.card_seq)) noteMap.set(l.card_seq, []); noteMap.get(l.card_seq).push(noteView(people, l)); }
    const [claims, reports, sums, msgTimes, flows, fields] = await Promise.all([
      claimsOf(db, out.filter(c => !CLOSED_ST.includes(c.status) && c.type !== '決策' && c.type !== NOTE).map(c => c.seq)), // 誰正在做（只看未結案的）
      reportsOf(out),
      linkSums(out, me), // 看板標記（等誰、擋住幾張）
      latestMsgTimes(out.map(c => c.seq)), // 看板最後有動靜時間（增量追蹤不重複整批重讀）
      flowViews(out, ctx), // 開了新版流程的卡帶 flow（欄與那一句話），其他卡沒有這個欄位
      projectBoard.cardFields(out),
    ]);
    const lastItem = items[items.length - 1];
    const nextSince = (hasMore && lastItem ? `${lastItem.updated_at}|${lastItem.seq}` : items.reduce((m, c) => (c.updated_at > m ? c.updated_at : m), sinceAt || '')) || sinceAt || null;
    const noFlow = me.kind !== 'human' && q.get('project') && projectsOf(me).includes(q.get('project')) ? await flowWarning(q.get('project')) : null;
    const parentInfo = await parents.summaries(out.filter(c => projectsOf(me).includes(c.project)));
    // 關鍵字搜尋回真正的總數（畫面顯示「共 N 張」，往下分頁看完）
    const total = kw ? (await db.get(`SELECT COUNT(*) AS n FROM cards WHERE ${where.join(' AND ')}`, ...args)).n : undefined;
    return { ...(noFlow ? { flowWarning: noFlow } : {}), items: out.map(c => ({ ...withStale(view(c, people), c, stale), ...fields.get(c.seq), ...parentInfo.get(c.seq), lastActivityAt: maxAt(c.updated_at, msgTimes.get(c.seq), stale.get(c.seq)?.latestMessageAt), ...(flows.has(c.seq) ? { flow: flows.get(c.seq) } : {}), ...(sums.has(c.seq) ? { linkSum: sums.get(c.seq) } : {}), ...(claims.get(c.seq) ? { claim: mark(people, claims.get(c.seq).by, claims.get(c.seq).at) } : {}), ...(reports.has(c.seq) ? { report: reports.get(c.seq) } : {}), ...(noteMap ? { notes: noteMap.get(c.seq) || [] } : {}) })), hasMore, ...(total !== undefined ? { total } : {}), ...(counts ? { counts } : {}), ...(result ? result.page : { nextSince }) };
  }
  // brief=1 回給 AI 的精簡版（跟 MCP 同一份）；網頁不帶，照舊
  route('GET', '/api/cards', async args => (isBrief(args.url) ? slimCardList(await listCards(args)) : listCards(args)));

  async function projectTimeline({ ctx, me, params, url }) {
    const project = params.id;
    if (!projectsOf(me).includes(project)) throw notFound();
    projectFilter(project, me);
    const from = Date.parse(url.searchParams.get('from')), to = Date.parse(url.searchParams.get('to'));
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw invalid('時程的起訖時間無效');
    const rows = await db.all(`SELECT c.seq, c.project, c.proj_no, c.parent_seq, c.title, c.owner_id,
      c.status, c.created_at, c.done_at, c.is_release, c.release_card_seq, c.type
      FROM cards c JOIN projects p ON p.id = c.project
      WHERE c.project = ? AND p.workspace_id = ? AND p.deleted_at IS NULL
        AND c.type IN ('工作', '阻塞', '決策')
      ORDER BY c.created_at, c.seq`, project, workspaceOf(me));
    const ids = new Set(rows.map(row => row.seq));
    const parents = new Set(rows.filter(row => ids.has(row.parent_seq)).map(row => row.parent_seq));
    const inRange = row => row.is_release || (Date.parse(row.created_at) < to &&
      (!row.done_at || Date.parse(row.done_at) >= from || parents.has(row.seq) || ids.has(row.parent_seq)));
    const drawn = JSON.stringify(rows.filter(inRange).map(row => row.seq));
    const [logs, marks, flows, people] = await Promise.all([
      db.all("SELECT card_seq, at, text FROM card_log WHERE card_seq IN (SELECT value FROM json_each(?)) AND via IN ('系統', '網頁', 'API') AND text LIKE '狀態 % → %' ORDER BY id", drawn),
      db.all("SELECT card_seq, flow_id, step_id, by_id, at FROM card_steps WHERE card_seq IN (SELECT value FROM json_each(?)) AND status = 'done' ORDER BY at", drawn),
      db.all('SELECT card_seq, flow_id, snapshot, state FROM card_flows WHERE card_seq IN (SELECT value FROM json_each(?))', drawn),
      peopleMap(ctx),
    ]);
    const byCard = list => {
      const map = new Map();
      for (const row of list) {
        if (!map.has(row.card_seq)) map.set(row.card_seq, []);
        map.get(row.card_seq).push(row);
      }
      return map;
    };
    const flowJson = raw => { try { return JSON.parse(raw) || {}; } catch { return {}; } };
    const cardById = new Map(rows.map(row => [row.seq, row]));
    const logByCard = byCard(logs), marksByCard = byCard(marks);
    const flowByCard = new Map(flows.map(flow => [flow.card_seq, flow]));
    return { items: rows.map(row => {
      const flow = flowByCard.get(row.seq);
      const snapshot = flowJson(flow?.snapshot), state = flowJson(flow?.state);
      const actions = new Map((Array.isArray(snapshot.steps) ? snapshot.steps : []).map(step => [step.id, step.action]));
      const completed = (marksByCard.get(row.seq) || []).filter(step => step.flow_id === flow?.flow_id);
      const submitted = completed.findLast(step => actions.get(step.step_id) === 'commit');
      const developer = completed.findLast(step => actions.get(step.step_id) === 'develop');
      const deployed = row.is_release ? completed.findLast(step => actions.get(step.step_id) === 'deploy') : null;
      const parent = cardById.get(row.parent_seq);
      const release = cardById.get(row.release_card_seq);
      return {
        id: pub(row), parentId: parent ? pub(parent) : null, title: row.title,
        createdAt: row.created_at, doneAt: row.done_at,
        isRelease: row.is_release === 1, releaseVersion: row.is_release ? versionTitle.exec(row.title)?.[1] || row.title : null,
        releaseCardId: release ? pub(release) : null,
        releaseAt: row.is_release && row.status !== '已取消' ? deployed?.at || row.done_at : null,
        canScheduleRelease: row.type === '工作' || row.type === '阻塞',
        status: row.status === '已封存' ? row.status : state.column || row.status,
        submittedAt: submitted?.at || null,
        owner: ref(people, row.owner_id)?.name || null, developer: ref(people, developer?.by_id)?.name || null,
        changes: (logByCard.get(row.seq) || []).flatMap(log => {
          const match = /^狀態 (待整理|待處理|進行中|待確認|受阻|已完成|已封存) → (待整理|待處理|進行中|待確認|受阻|已完成|已封存)(?:$|[（，])/.exec(log.text);
          return match ? [{ at: log.at, from: match[1], to: match[2] }] : [];
        }),
      };
    }) };
  }

  // 概觀的數字由伺服器算，不受看板一次載入幾張的上限影響。days＝瀏覽器那邊每天 0 點的時間（由舊到新，1～31 個），最後一天算到現在
  // 讀取量：完成、新建的卡 updated_at 一定不早於那天，走 idx_cards_updated 只讀這段時間動過的；待確認、受阻、已完成走 idx_cards_status（已完成驗收滿 7 天會封存，不會一直長）；project || '' 是不讓它改走專案索引把整個專案的卡都讀一遍
  route('GET', '/api/projects/:id/card-stats', async ({ ctx, me, params, url }) => {
    const project = params.id;
    if (!projectsOf(me).includes(project)) throw new ApiError(403, 'PROJECT_FORBIDDEN', '你不屬於這個專案。');
    const days = String(url.searchParams.get('days') || '').split(',').map(d => Date.parse(d));
    if (!days.length || days.length > 31 || days.some((d, i) => !Number.isFinite(d) || (i && d <= days[i - 1])) || Date.now() - days[0] > 32 * 86400_000) throw invalid('days 要是 1～31 個由舊到新的時間（ISO，逗號分開，最近 32 天內）');
    const from = new Date(days[0]).toISOString(), note = me.kind === 'human' ? '' : " AND type != '人類紀錄'";
    const COLS = 'seq, uid, project, proj_no, type, title, status, done_by, done_at, verified_at, created_at';
    const [recent, now] = await Promise.all([
      db.all(`SELECT ${COLS} FROM cards WHERE updated_at >= ? AND (project || '') = ?${note}`, from, project),
      db.all(`SELECT ${COLS} FROM cards WHERE status IN ('待確認', '受阻', '已完成') AND (project || '') = ?${note}`, project),
    ]);
    await markByFlow(now);
    const people = await peopleMap(ctx);
    const done = recent.filter(c => c.done_at && c.done_at >= from).sort((a, b) => b.done_at.localeCompare(a.done_at) || b.seq - a.seq);
    const slim = c => ({ cardId: pub(c), key: pub(c), project: c.project, title: c.title, status: c.status, ...(c.done_at ? { done: mark(people, c.done_by, c.done_at) } : {}) });
    const review = now.filter(c => c.type !== NOTE && columnOf(c) === '待確認'), undone = review.filter(c => c.status === '已完成'); // 看板「等確認」那一欄
    const oldestDone = list => list.map(c => c.done_at).filter(Boolean).sort()[0] || null;
    const unverified = now.filter(c => c.status === '已完成' && !c.verified_at && !c.byFlow), stuck = now.filter(c => c.status === '受阻');
    return { project, created: recent.filter(c => c.created_at >= from).length, done: done.length,
      perDay: days.map((d, i) => done.filter(c => { const t = Date.parse(c.done_at); return t >= d && (i === days.length - 1 || t < days[i + 1]); }).length),
      waiting: now.filter(c => c.status === '待確認').length,
      unverified: { count: unverified.length, oldest: oldestDone(unverified) },
      review: { count: review.length, unverified: { count: undone.length, oldest: oldestDone(undone) } },
      stuck: { count: stuck.length, items: stuck.slice(0, 20).map(slim) }, recentDone: done.slice(0, 5).map(slim) };
  });
  // 等人驗收的卡（待確認、有等誰、不是決策），找負責人最後一則 [完成] 或 [交接]，網頁「看回報」直接跳過去
  // 只查這幾張卡的關聯訊息；沒有回報的就不帶 report（網頁寫「AI 還沒交回報」）
  async function reportsOf(cards) {
    const want = cards.filter(c => c.status === '待確認' && c.type !== '決策' && c.type !== NOTE && c.wait_for_id);
    const out = new Map();
    if (!want.length) return out;
    // 讀取成本：每張卡從最後關聯的訊息往回找（idx_card_msgs_card），找到第一則就停，不把全部關聯訊息連內文讀出來
    // 回傳「時間 空格 訊息 id」（兩者都不含空格；SQLite 與 PG 同一句）
    const rows = await db.all(`SELECT c.seq AS seq, (SELECT m.created_at || ' ' || m.id FROM card_msgs cm JOIN messages m ON m.id = cm.message_id
        WHERE cm.card_seq = c.seq AND (m.text LIKE '[交接]%' OR (m.text LIKE '[完成]%' AND m.author_id = c.owner_id)) ORDER BY cm.rowid DESC LIMIT 1) AS r
      FROM cards c WHERE c.seq IN (SELECT value FROM json_each(?))`, JSON.stringify(want.map(c => c.seq)));
    for (const r of rows) if (r.r) { const sp = r.r.indexOf(' '); out.set(r.seq, { messageId: r.r.slice(sp + 1), at: r.r.slice(0, sp) }); }
    return out;
  }

  route('GET', '/api/cards/:id', async args => (isBrief(args.url) ? slimCard(await getCard(args)) : getCard(args)));
  route('GET', '/api/cards/:id/release-options', async ({ me, params }) => releases.options(me, await load(params.id, me)));
  route('PUT', '/api/cards/:id/release', async ({ me, params, req }) =>
    releases.update(me, await load(params.id, me), await readJson(req)));
  route('POST', '/api/cards/:id/release-group', async ({ me, params, req }) =>
    releases.scheduleGroup(me, await load(params.id, me), (await readJson(req)).version, parents.lock));
  route('PUT', '/api/cards/:id/board-status', async ({ me, params, req }) => {
    const card = await load(params.id, me);
    if (!projectsOf(me).includes(card.project)) throw notFound();
    requireEdit(me, card);
    if (card.type === NOTE && me.kind !== 'human') throw aiNoteForbidden();
    const id = Number((await readJson(req)).statusId);
    if (!Number.isSafeInteger(id) || id < 1) throw invalid('statusId 必須是看板欄位 ID');
    return { cardId: pub(card), project: card.project, status: card.status, ...await projectBoard.move(card, id), version: Number(card.version) + 1 };
  });
  route('POST', '/api/cards/:id/parent-prompt', async ({ ctx, me, params }) => {
    const c = await load(params.id, me);
    if (!projectsOf(me).includes(c.project)) throw notFound();
    await assertWritable(me, c.project);
    const wf = await workflowOf(c, ctx, me);
    if (wf?.flowV2?.state?.pickParent) {
      await db.run("INSERT INTO card_step_events (card_seq, step_id, ev, by_id, at) VALUES (?, '__flow__', 'parentPicked', ?, ?)", c.seq, me.id, nowIso());
      await syncFlow(c.seq, ctx, null, me);
    }
    await parents.resolvePrompt(c);
    return { cardId: pub(c), pickParent: false };
  });
  async function getCard({ ctx, me, params }) {
    // 同一次詳情讀取共用流程設定，避免流程與審查各自重複查詢。
    ctx.cardWorkflowDefinitions = new Map();
    await maybeArchive(ctx);
    const loaded = await load(params.id, me);
    const [merged, people] = await Promise.all([attachMerged([loaded]), peopleMap(ctx)]);
    const c = merged[0];
    const projectMember = projectsOf(me).includes(c.project);
    // 只有人類紀錄卡會「已整理到」。讀取成本：原本 cards 沒有 type 索引、每次掃整張 cards（約 1,000 列）；
    // 改用 0051 的部分索引 idx_card_log_merged（只收「已整理到 …」的紀錄），LIKE 條件要跟索引條件一字不差
    // 流程可能更新卡片狀態；只有與狀態無關的資料可在同步流程時先讀。
    const [wf, mergedFrom, attachments, notes, uploads] = await Promise.all([
      workflowOf(c, ctx, me),
      c.type === NOTE ? [] : db.all("SELECT seq, project, proj_no FROM cards WHERE type = ? AND seq IN (SELECT card_seq FROM card_log WHERE text IN (?, ?) AND text LIKE '已整理到 %') ORDER BY seq", NOTE, `已整理到 ${cardNo(c.seq)}`, `已整理到 ${pub(c)}`).then(rows => rows.map(pub)),
      !projectMember || (c.type === NOTE && me.kind !== 'human') ? [] : db.all(
        'SELECT d.id, d.name, d.ext, d.size, d.created_at, d.uploader_id, a.note_id FROM card_attachments a CROSS JOIN docs d WHERE d.id = a.doc_id AND a.card_seq = ? AND d.project = ? AND d.deleted_at IS NULL AND (a.human_only = 0 OR ? = 1) ORDER BY d.created_at, d.id',
        c.seq, c.project, me.kind === 'human' ? 1 : 0
      ),
      c.type !== '決策' ? notesOf(c.seq) : [],
      uploadsOf(c, ctx),
    ]);
    const [log, msgs, msgTimes, cl, hints, boardFields, lk, parentDetail, releaseDetail, reports, review] = await Promise.all([
      db.all('SELECT at, by_id, via, text FROM card_log WHERE card_seq = ? ORDER BY id DESC LIMIT 200', c.seq),
      db.all('SELECT message_id FROM card_msgs WHERE card_seq = ? ORDER BY rowid', c.seq),
      latestMsgTimes([c.seq]),
      CLOSED_ST.includes(c.status) || c.type === '決策' ? null : claimsOf(db, [c.seq]).then(claims => claims.get(c.seq)),
      staleHints(),
      projectBoard.cardFields([c]),
      c.type === NOTE ? null : linksOf(c, me, people),
      projectMember ? parents.detail(c, people) : {},
      projectMember ? releases.detail(c) : {},
      reportsOf([c]),
      reviewOf(c, ctx),
    ]);
    // 正在做的人與最近一次結構化交接放最前面，下一位讀卡最先看到
    const ho = log.find(l => l.via === HANDOVER_LOG);
    const tplName = log.map(l => /用「([^」]+)」建立/.exec(l.text || '')?.[1]).find(Boolean) || null;
    const v = { ...withStale(view(c, people), c, hints), ...boardFields.get(c.seq) };
    const wh = lk && waitingHintOf(c, lk); // 卡片關聯：還在等的前置卡放前面
    return {
      cardId: v.cardId, title: v.title, status: v.status, owner: v.owner,
      ...(tplName ? { template: tplName } : {}),
      ...(cl ? { claim: mark(people, cl.by, cl.at) } : {}), ...(ho ? { handover: handoverView(people, ho) } : {}),
      ...(wh ? { waitingHint: wh } : {}), ...(lk ? { links: lk } : {}),
      ...parentDetail, ...releaseDetail,
      // 讀取成本：CROSS JOIN（條件寫在 WHERE，PG 也能跑）讓 SQLite 先用 idx_card_attachments_card 找這張卡的附件，不先掃整個專案的文件
      attachments: attachments.map(d => ({
        docId: d.id, name: d.name, ext: d.ext, size: d.size, createdAt: d.created_at,
        uploader: ref(people, d.uploader_id), noteId: d.note_id,
        downloadUrl: `/api/projects/${encodeURIComponent(c.project)}/docs/${encodeURIComponent(d.id)}`,
      })),
      ...v, lastActivityAt: maxAt(v.updatedAt, msgTimes.get(c.seq), v.staleHint?.latestMessageAt), messageIds: msgs.map(m => m.message_id), ...(reports.has(c.seq) ? { report: reports.get(c.seq) } : {}),
      log: log.filter(l => l.via !== NOTE_LOG && l.via !== HANDOVER_LOG).map(l => ({ at: l.at, by: l.by_id === 'system' ? { participantId: 'system', name: '系統', memberType: 'system' } : ref(people, l.by_id), via: l.via, text: l.text })),
      ...(c.type !== '決策' ? { notes: notes.map(l => noteView(people, l)) } : {}),
      ...(mergedFrom.length ? { mergedFrom } : {}),
      ...(review ? { review } : {}), // 審查欄
      ...(uploads.length ? { changeUploads: uploads } : {}), // 只上傳（沒送審）的比較
      workflow: wf || { flowId: null, note: '這張卡沒有套流程' }, ...(wf?.flowV2?.state ? { flow: wf.flowV2.state } : {}), // 流程進度與下一步；那一句話
    };
  }

  route('POST', '/api/cards', async ({ ctx, me, req }) => createCard(ctx, me, await readJson(req)));
  async function createCard(ctx, me, body) {
    const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
    if (!requestId || requestId.length > 128) throw invalid('requestId 為必填，長度 1～128');
    const people = await peopleMap(ctx);
    const dup = await db.get('SELECT * FROM cards WHERE created_by = ? AND request_id = ?', me.id, requestId);
    if (dup && me.is_external && dup.project !== body.project) throw new ApiError(403, 'PROJECT_FORBIDDEN', '你不屬於這個專案');
    if (dup) return { __status: 200, ...view(dup, people), ...(me.kind === 'ai' ? { flowText: (await workflowOf(dup, ctx, me))?.flowText } : {}), duplicate: true };

    const mine = projectsOf(me);
    let project = body.project;
    if (project === undefined || project === null || project === '') {
      if (mine.length !== 1) throw invalid(`project 為必填：${PROJECTS.join('、')}`);
      project = mine[0];
    }
    if (!PROJECTS.includes(project)) throw invalid(`project 需為：${PROJECTS.join('、')}`);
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
    // New work for another member that the secretary's owner approved in Aigile for exactly this person and project.
    const dispatched = me.kind === 'ai' && Number(me.is_external) === 1 && !!owner
      && ctx?.secretaryApproval?.dispatch?.ownerId === owner && ctx.secretaryApproval.dispatch.project === project;
    if (me.kind === 'ai' && owner && owner !== me.id && !dispatched) {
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
    if (me.kind === 'ai' && !dispatched) {
      const since = new Date(Date.now() - 30 * 60_000).toISOString();
      const twin = await db.get("SELECT * FROM cards WHERE created_by = ? AND title = ? AND project = ? AND created_at > ? AND status NOT IN ('已完成', '已封存') ORDER BY created_at DESC LIMIT 1", me.id, title, project, since);
      if (twin) return { __status: 200, ...view(twin, people), duplicate: true, warnings: [`30 分鐘內你已建過同標題的卡 ${pub(twin)}，回傳原卡、沒有重建；真的要另一張請改標題。`] };
    }
    const messageIds = Array.isArray(body.messageIds) ? [...new Set(body.messageIds.map(String))].slice(0, 10) : [];
    if (messageIds.length) {
      const found = await db.all('SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(messageIds));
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
    const family = parents.createParts(parent, at, me, uid);
    // A standing grant admits the card only while that exact grant is still active.
    const standing = dispatched ? ctx.secretaryApproval.when : null;
    const when = standing ? [`${family.where || ' WHERE 1 = 1'} AND ${standing[0]}`, [...family.args, ...standing[1]]] : [family.where, family.args];
    await db.batch([
      ...family.before,
      cardState.insert({
        uid, type, title, reason: reasonVal, owner_id: owner, status, next: text(body, 'next') ?? '', blocker: text(body, 'blocker') ?? '',
        wait_for_id: waitFor, criteria: criteriaVal, created_by: me.id, request_id: requestId, created_at: at, updated_at: at,
        ...dec, project, parent_seq: parent?.seq ?? null,
      }, { when }),
      [ASSIGN_PROJ_NO_SQL, [uid]],
      ...(flowLock ? [flowLock.statement] : []),
      ...[createLogText, ...(type === '決策' ? [`等 ${people.get(dec.decider_id)?.name} 決定`] : [])]
        .map(t => ['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT seq,?,?,?,? FROM cards WHERE uid = ?', [at, me.id, me.kind === 'human' ? '網頁' : 'API', t, uid]]),
      ...messageIds.map(m => ['INSERT OR IGNORE INTO card_msgs (card_seq, message_id) SELECT seq,? FROM cards WHERE uid = ?', [m, uid]]),
      ...family.after,
    ]);
    const c = await db.get('SELECT * FROM cards WHERE uid = ?', uid);
    if (!c && standing) throw new ApiError(409, 'STANDING_ENDED', '持續授權已失效，未派工');
    if (!c) throw new ApiError(409, 'CARD_PARENT_CONFLICT', '母卡已變動，請重新選擇');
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
  }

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
      if (c.type !== '決策' && c.owner_id !== me.id && !approvedFor(ctx, me, c)) throw new ApiError(403, 'NOT_CARD_OWNER', '只有這張卡的負責 AI 能改狀態。');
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

  route('POST', '/api/cards/batch-parent', async ({ ctx, me, req }) => {
    const body = await readJson(req);
    if (!Array.isArray(body.cards) || !body.cards.length || body.cards.length > 50) throw invalid('每次請選 1 到 50 張卡');
    const results = [];
    for (const entry of body.cards) {
      const { id, version } = entry || {};
      try {
        if (typeof id !== 'string' || (version !== undefined && !Number.isInteger(version))) throw invalid('請帶卡號和有效的版本');
        const c = await load(id, me);
        const family = await parents.move(me, c, body.parent, version);
        if (family.parent) {
          await syncFlow(c.seq, ctx, null, me);
          await parents.resolvePrompt(c);
        }
        results.push({ id, ok: true, ...family });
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
      return view((await attachMerged([await load(params.id)]))[0], await peopleMap(ctx));
    }
    // 認領：AI 可把「未指派、待整理或待處理、非決策」的卡片的負責人設為自己
    const claiming = me.kind === 'ai' && !c.owner_id && body.ownerId === me.id && c.type !== '決策' && c.type !== NOTE && ['待整理', '待處理'].includes(c.status);
    if (me.kind === 'ai' && body.status !== undefined && checkStatus(body.status) !== c.status && await flowManaged(c))
      throw new ApiError(409, 'FLOW_OWNS_STATUS', '這張卡的狀態由流程決定，請操作目前的步驟。');
    if (!claiming && !approvedFor(ctx, me, c)) requireEdit(me, c);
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
      if (!PROJECTS.includes(body.project)) throw invalid(`project 需為：${PROJECTS.join('、')}`);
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
      if (me.kind === 'ai' && c.type !== '決策' && c.owner_id !== me.id && !claiming && !approvedFor(ctx, me, c)) throw new ApiError(403, 'NOT_CARD_OWNER', '只有這張卡的負責 AI 能改狀態。');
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
        ["INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = CASE WHEN CAST(excluded.value AS INTEGER) > CAST(app_settings.value AS INTEGER) THEN excluded.value ELSE app_settings.value END", [`pnomax:${moved.project}`, String(moved.proj_no)]],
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
  route('POST', '/api/cards/:id/decide', async ({ ctx, me, req, params }) => {
    const body = await readJson(req);
    const c = await load(params.id);
    if (c.type !== '決策') throw invalid('這不是決策卡片');
    if (c.decision_result) throw new ApiError(409, 'DECIDED', '這張決策卡片已經決定了。');
    if (c.status !== '待確認') throw new ApiError(409, 'NOT_PENDING', '決策卡片要在「待確認」才能決定。');
    if (me.kind !== 'human' || me.id !== c.decider_id) {
      throw new ApiError(403, 'NOT_DECIDER', '只有這張卡片指定的決策者能做決定。');
    }
    if (body.version !== undefined && Number(body.version) !== c.version) throw new ApiError(409, 'CONFLICT', '這張卡片剛被別人修改過，請重新讀取後再試。');
    const result = String(body.result ?? '').trim();
    const options = parseOptions(c);
    const allowed = [...(options.length ? options : ['同意']), ...BUILTIN_RESULTS];
    if (!allowed.includes(result)) throw invalid(`result 需為：${allowed.join('、')}`);
    const note = String(body.note ?? '').trim();
    if (note.length > CARD_LIMITS.note) throw invalid(`說明上限 ${CARD_LIMITS.note} 字`);
    if (BUILTIN_RESULTS.includes(result) && !note) throw invalid(result === '不同意' ? '不同意請寫原因' : '要求補充請寫要補什麼');
    const files = await cardFiles(me, body); // 附圖跟著通知發出；先驗過再改卡片
    const people = await peopleMap(ctx), at = nowIso();
    if (result === '要求補充') {
      const back = c.proposer_id && people.get(c.proposer_id)?.status === 'active' ? c.proposer_id : c.created_by;
      await save(c, { wait_for_id: back }, [`要求補充：${note}`, `等誰改為 ${people.get(back)?.name}`], me, at);
    } else {
      await save(c, { status: '已完成', wait_for_id: null, decision_result: result, decision_by: me.id, decision_at: at, decision_note: note, done_by: me.id, done_at: at },
        [`決定：${result}${note ? `（${note}）` : ''}`, `狀態 待確認 → 已完成`], me, at);
    }
    invalidatePeople();
    const back2 = result === '要求補充'
      ? (c.proposer_id && people.get(c.proposer_id)?.status === 'active' ? c.proposer_id : c.created_by)
      : (c.proposer_id || c.created_by);
    await notifyCard(ctx, me, c, [back2], result === '要求補充' ? `要求補充：${note}` : `決定「${result}」${note ? '：' + note : ''}`, 'decide', files);
    if (result !== '要求補充') await afterClosedChange(ctx, me, c, c.status, '已完成'); // 卡片關聯
    return view(await load(params.id), people);
  });

  // 暫緩／恢復：不新增狀態，沿用「受阻」＋阻塞原因以「暫緩（」開頭。暫緩的決策卡離開待處理清單，恢復後回到「待確認」
  const DEFER_PREFIX = '暫緩（';
  const isDeferred = c => c.type === '決策' && c.status === '受阻' && !c.decision_result && String(c.blocker).startsWith(DEFER_PREFIX);
  function requireDeferParty(me, c) {
    if (c.type !== '決策') throw invalid('只有決策卡片能暫緩或恢復');
    if (me.id !== c.decider_id && me.id !== c.proposer_id && me.id !== c.created_by) throw new ApiError(403, 'NOT_PARTY', '只有這張決策卡的決策者或提案人能暫緩或恢復。');
  }
  route('POST', '/api/cards/:id/defer', async ({ ctx, me, req, params }) => {
    const body = await readJson(req);
    const c = await load(params.id);
    requireDeferParty(me, c);
    if (c.decision_result) throw new ApiError(409, 'DECIDED', '這張決策卡片已經決定了，不能暫緩。');
    if (c.status !== '待確認') throw new ApiError(409, 'NOT_PENDING', '決策卡片要在「待確認」才能暫緩。');
    if (body.version !== undefined && Number(body.version) !== c.version) throw new ApiError(409, 'CONFLICT', '這張卡片剛被別人修改過，請重新讀取後再試。');
    const people = await peopleMap(ctx), at = nowIso();
    const reason = String(body.reason ?? '').trim();
    const blocker = `${DEFER_PREFIX}${people.get(me.id)?.name || me.name}）${reason ? '：' + reason : ''}`;
    if (blocker.length > CARD_LIMITS.blocker) throw invalid(`暫緩原因太長（整句上限 ${CARD_LIMITS.blocker} 字）`);
    const files = await cardFiles(me, body);
    await save(c, { status: '受阻', blocker, wait_for_id: c.decider_id }, ['狀態 待確認 → 受阻', blocker], me, at);
    invalidatePeople();
    await notifyCard(ctx, me, c, [c.proposer_id || c.created_by, c.decider_id], blocker, 'defer', files);
    return view(await load(params.id), people);
  });
  route('POST', '/api/cards/:id/resume', async ({ ctx, me, params }) => {
    const c = await load(params.id);
    requireDeferParty(me, c);
    if (!isDeferred(c)) throw new ApiError(409, 'NOT_DEFERRED', '這張決策卡片目前不是暫緩狀態。');
    const people = await peopleMap(ctx), at = nowIso();
    await save(c, { status: '待確認', blocker: '', wait_for_id: c.decider_id }, ['狀態 受阻 → 待確認', '恢復（結束暫緩）'], me, at);
    invalidatePeople();
    await notifyCard(ctx, me, c, [c.proposer_id || c.created_by, c.decider_id], '已恢復，回到待確認', 'resume');
    return view(await load(params.id), people);
  });

  // 人類驗收不通過 →「退回」：卡回到交過來的那個 AI、狀態回進行中；原因發一則回覆到交接訊息
  route('POST', '/api/cards/:id/reject', async ({ ctx, me, req, params }) => {
    if (me.kind !== 'human') throw new ApiError(403, 'FORBIDDEN', '只有人類能退回驗收。');
    const body = await readCardReturn(req);
    const c = await load(params.id, me);
    if (c.type === NOTE || c.type === '決策' || c.status !== '待確認') throw new ApiError(400, 'NOT_VERIFYING', '只有「等驗收」（待確認、不是決策卡）的卡片可以退回。');
    if (c.owner_id !== me.id && c.wait_for_id !== me.id) throw new ApiError(403, 'NOT_CARD_OWNER', '只有負責驗收的人能退回。');
    if (body.version !== undefined && Number(body.version) !== c.version) throw new ApiError(409, 'CONFLICT', '這張卡片剛被別人修改過，請重新讀取後再試。');
    const reason = text({ reason: body.reason }, 'reason', { required: true });
    if (!reason) throw invalid('退回原因（reason）為必填');
    const people = await peopleMap(ctx);
    // 交過來的 AI：這張卡最近一則由 AI 發的 [交接] 訊息的作者
    const hos = await db.all("SELECT m.id, m.author_id FROM card_msgs cm JOIN messages m ON m.id = cm.message_id WHERE cm.card_seq = ? AND m.text LIKE '[交接]%' ORDER BY m.seq DESC LIMIT 20", c.seq);
    const ho = hos.find(m => people.get(m.author_id)?.kind === 'ai' && people.get(m.author_id)?.status === 'active');
    if (!ho) throw new ApiError(400, 'NO_HANDOVER_SOURCE', '找不到把這張卡交過來的 AI，請改用「交接」交給要處理的人。');
    if (body.file && body.fileIds != null) throw invalid('附件請擇一：multipart 的 file，或 JSON 的 fileIds');
    const files = await cardFiles(me, body);
    const file = body.file ? await storeCardReturnFile(me, body, c.project) : null;
    const list = files || (file ? [file] : null);
    const ai = people.get(ho.author_id), at = nowIso();
    await save(c, { owner_id: ai.id, status: '進行中', wait_for_id: null }, [`退回 ${me.name} → ${ai.name}：${reason}（狀態 待確認 → 進行中）`], me, at);
    invalidatePeople();
    let messageId = null, notifyError = null;
    try {
      // 附檔時原因放在「[文件]」前面（之前內文沒有 [文件]，畫面只剩檔案卡、看不到原因）
      const base = `[退回] ${c.project ? `【${projectName(c.project)}】` : ''}${pub(c)} ${plainTitle(c.title)} → @${ai.name}：${reason}`;
      const r = await createMessage(ctx, me, { text: list ? filesText(base, list) : base, requestId: `reject_${c.uid}_${c.version}`, replyToMessageId: ho.id, recipientIds: [ai.id], project: c.project }, { fileIds: list ? list.map(f => f.id) : null });
      messageId = r.message.messageId;
      await db.run('INSERT OR IGNORE INTO card_msgs (card_seq, message_id) VALUES (?,?)', c.seq, messageId);
    } catch (err) { notifyError = err.message; }
    return { ...view(await load(params.id), people), rejectMessageId: messageId, ...(notifyError ? { notifyError } : {}) };
  });
  route('POST', '/api/cards/:id/verify', async ({ ctx, me, params }) => {
    const c = await load(params.id, me); // 驗證者必須看得到這張卡（屬於卡片專案）
    if (c.type === NOTE && me.kind !== 'human') throw aiNoteForbidden();
    if (c.status !== '已完成') throw new ApiError(409, 'NOT_DONE', '卡片要先是「已完成」才能標為已驗證。');
    if (c.verified_by) throw new ApiError(409, 'ALREADY_VERIFIED', '這張卡片已經驗證過了。');
    if (c.done_by === me.id) throw new ApiError(403, 'SELF_VERIFY', '完成者不能自己標為已驗證，請由其他人或其他 AI 驗證。');
    const at = nowIso();
    await save(c, { verified_by: me.id, verified_at: at }, ['標為已驗證'], me, at);
    return view(await load(params.id), await peopleMap(ctx));
  });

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
      await db.run('INSERT OR IGNORE INTO card_msgs (card_seq, message_id) VALUES (?,?)', c.seq, r.message.messageId);
    } catch (err) { console.error('card notify failed:', err.message); }
  }

  // ---------- 卡片關聯（前置卡、這張擋住、關聯卡） ----------
  // card_links：blocked_by＝from 要等 to 做完；related 存成 from_seq < to_seq（不分方向）。被擋只提醒，不擋接單。
  const LINK_KINDS = ['blockedBy', 'blocks', 'related'];
  // 關聯圖的鎖：Postgres 同時加關聯時排隊（SQLite／D1 寫入本來就一個一個來）
  const LINK_LOCK_SQL = "INSERT INTO app_settings (key, value) VALUES ('lock:card_links', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value";
  const OPEN_SQL = "('待整理','待處理','進行中','待確認','受阻')";
  const linkSeen = (me, o) => !(isolatedFrom(me) && !projectsOf(me).includes(o.project)) && !(o.type === NOTE && me.kind !== 'human');
  // 一張卡的三組關聯（看不到的卡不列）
  async function linksOf(c, me, people) {
    const rows = await db.all(`SELECT l.from_seq, l.to_seq, l.kind, o.seq, o.project, o.proj_no, o.title, o.status, o.owner_id, o.type
      FROM card_links l JOIN cards o ON o.seq = CASE WHEN l.from_seq = ? THEN l.to_seq ELSE l.from_seq END
      WHERE l.from_seq = ? OR l.to_seq = ? ORDER BY l.created_at, o.seq`, c.seq, c.seq, c.seq);
    const out = { blockedBy: [], blocks: [], related: [] };
    for (const r of rows) {
      if (!linkSeen(me, r)) continue;
      const item = { cardId: pub(r), title: plainTitle(r.title), status: r.status, owner: ref(people, r.owner_id) };
      if (r.kind === 'related') out.related.push(item);
      else (r.from_seq === c.seq ? out.blockedBy : out.blocks).push(item);
    }
    return out;
  }
  const waitingOn = links => links.blockedBy.filter(x => !CLOSED_ST.includes(x.status));
  const waitList = w => w.map(x => `${x.cardId}（${x.status}）`).join('、');
  const waitingHintOf = (c, links) => {
    const w = CLOSED_ST.includes(c.status) ? [] : waitingOn(links);
    return w.length ? `這張還在等 ${waitList(w)}。可以先做不受影響的部分，或改做別張；平台不會擋接單。` : null;
  };
  // [接單] 回覆用（core.js 呼叫）：還在等的前置卡，沒有就 null
  async function waitingOf(seq, me) {
    const c = await db.get('SELECT * FROM cards WHERE seq = ?', seq);
    if (!c || CLOSED_ST.includes(c.status)) return null;
    const w = waitingOn(await linksOf(c, me, await peopleMap({})));
    return w.length ? `⏳ 這張還在等 ${waitList(w)}。` : null;
  }
  // 看板用的摘要：waiting＝還沒完成的前置卡號；blocks＝擋住幾張還沒完成的卡（只算看得到的）
  async function linkSums(cards, me) {
    const out = new Map();
    const open = cards.filter(c => !CLOSED_ST.includes(c.status) && c.type !== NOTE);
    if (!open.length) return out;
    const want = new Set(open.map(c => c.seq));
    // 讀取列數：前置關聯只有幾十筆，整張讀再挑（原本每張未結案卡查兩次，200 張卡就 600 列）；真的很多才照卡片查
    const links = await db.all("SELECT from_seq, to_seq FROM card_links WHERE kind = 'blocked_by' LIMIT 400");
    if (!links.some(l => want.has(l.from_seq) || want.has(l.to_seq)) && links.length < 400) return out;
    const ids = JSON.stringify(open.map(c => c.seq));
    const rows = await db.all(`SELECT l.from_seq, l.to_seq, f.project AS f_project, f.proj_no AS f_proj_no, f.status AS f_status, f.type AS f_type, t.project AS t_project, t.proj_no AS t_proj_no, t.status AS t_status, t.type AS t_type
      FROM card_links l JOIN cards f ON f.seq = l.from_seq JOIN cards t ON t.seq = l.to_seq
      WHERE l.kind = 'blocked_by' AND (l.from_seq IN (SELECT value FROM json_each(?)) OR l.to_seq IN (SELECT value FROM json_each(?)))`, ids, ids);
    const sum = seq => { if (!out.has(seq)) out.set(seq, { waiting: [], blocks: 0 }); return out.get(seq); };
    for (const r of rows) {
      const f = { seq: r.from_seq, project: r.f_project, proj_no: r.f_proj_no, status: r.f_status, type: r.f_type };
      const t = { seq: r.to_seq, project: r.t_project, proj_no: r.t_proj_no, status: r.t_status, type: r.t_type };
      if (want.has(f.seq) && !CLOSED_ST.includes(t.status) && linkSeen(me, t)) sum(f.seq).waiting.push(pub(t));
      if (want.has(t.seq) && !CLOSED_ST.includes(f.status) && linkSeen(me, f)) sum(t.seq).blocks++;
    }
    for (const [k, v] of out) if (!v.waiting.length && !v.blocks) out.delete(k);
    return out;
  }
  // 一路往上（這張在等的）或往下（在等這張的）所有卡：檢查循環、加關聯視窗先標 ⛔
  async function reachSeqs(seq, up) {
    const [a, b] = up ? ['from_seq', 'to_seq'] : ['to_seq', 'from_seq'];
    const seen = new Set();
    let front = [seq];
    while (front.length && seen.size < 2000) {
      const rows = await db.all(`SELECT ${b} AS s FROM card_links WHERE kind = 'blocked_by' AND ${a} IN (SELECT value FROM json_each(?))`, JSON.stringify(front));
      front = [];
      for (const r of rows) if (r.s !== seq && !seen.has(r.s)) { seen.add(r.s); front.push(r.s); }
    }
    return seen;
  }
  const keysOf = async seqs => (seqs.size ? (await db.all('SELECT seq, project, proj_no FROM cards WHERE seq IN (SELECT value FROM json_each(?))', JSON.stringify([...seqs]))).map(pub) : []);
  const linkWord = (kind, side, other) => (kind === 'related' ? `關聯卡 ${other}` : side === 'from' ? `前置卡 ${other}` : `這張擋住的 ${other}`);
  const canLink = (me, c, o) => {
    if (me.kind === 'human' || canEdit(me, c) || canEdit(me, o)) return;
    throw new ApiError(403, 'NOT_CARD_OWNER', 'AI 只能替自己負責（或自己建立、還沒指派）的卡加關聯；兩張都不是你的，請負責人或 PO 加。');
  };
  async function touchLinked(seqs, at) { // 看板標記跟著變：只動 updated_at，不動 version（別人編輯中不會撞版本）
    if (seqs.length) await db.run('UPDATE cards SET updated_at = ? WHERE seq IN (SELECT value FROM json_each(?))', at, JSON.stringify(seqs));
  }
  async function linkResult(c, me, ctx) {
    const links = await linksOf(c, me, await peopleMap(ctx));
    return { cardId: pub(c), links, waitingHint: waitingHintOf(c, links) };
  }
  const loadOther = (id, me) => load(String(id), me).catch(e => { throw e.status === 404 ? new ApiError(404, 'NOT_FOUND', `找不到 ${id}`) : e; });
  route('GET', '/api/cards/:id/links', async ({ ctx, me, params }) => {
    const c = await load(params.id, me);
    // upstream：這張（直接或間接）在等的卡；downstream：（直接或間接）在等這張的卡。加關聯視窗用來先標「會變互相等」
    return { ...await linkResult(c, me, ctx), upstream: await keysOf(await reachSeqs(c.seq, true)), downstream: await keysOf(await reachSeqs(c.seq, false)) };
  });
  route('POST', '/api/cards/:id/links', async ({ ctx, me, req, params }) => {
    const body = await readJson(req);
    const c = await load(params.id, me);
    const kind = String(body.kind || '');
    if (!LINK_KINDS.includes(kind)) throw invalid(`kind 需為：${LINK_KINDS.join('、')}（blockedBy＝這張要等它、blocks＝這張擋住它、related＝關聯卡）`);
    if (!body.cardId) throw invalid('cardId 為必填：要連到哪張卡，例如 MAIN-12');
    const o = await loadOther(body.cardId, me);
    if (o.seq === c.seq) throw new ApiError(400, 'LINK_SELF', '不能連到自己。');
    if (c.type === NOTE || o.type === NOTE) throw new ApiError(400, 'LINK_NOTE', '人類紀錄卡不能加關聯（AI 看不到）；請先整理成一般卡片。');
    canLink(me, c, o);
    if (await db.get('SELECT 1 AS x FROM card_links WHERE (from_seq = ? AND to_seq = ?) OR (from_seq = ? AND to_seq = ?)', c.seq, o.seq, o.seq, c.seq)) throw new ApiError(409, 'LINK_EXISTS', `${pub(c)} 和 ${pub(o)} 已經連過了；要改種類請先移除再加。`);
    const [from, to] = kind === 'blockedBy' ? [c, o] : kind === 'blocks' ? [o, c] : c.seq < o.seq ? [c, o] : [o, c];
    if (kind !== 'related' && (await reachSeqs(to.seq, true)).has(from.seq)) throw new ApiError(409, 'LINK_CYCLE', `${pub(to)} 已經在等 ${pub(from)}，加了會變成互相等，不能加。`);
    const at = nowIso();
    // 上面的檢查是為了回清楚的錯誤；真正寫入在同一個交易裡：先鎖住關聯圖（同時加關聯的人排隊），再「沒連過、也不會變互相等」才寫
    const [, added] = await db.batch([
      [LINK_LOCK_SQL, [at]],
      [`INSERT INTO card_links (from_seq, to_seq, kind, created_by, created_at)
        SELECT CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT)
        WHERE NOT EXISTS (SELECT 1 FROM card_links WHERE (from_seq = ? AND to_seq = ?) OR (from_seq = ? AND to_seq = ?))${kind === 'related' ? '' : `
          AND NOT EXISTS (WITH RECURSIVE up(s) AS (SELECT CAST(? AS INTEGER) UNION SELECT l.to_seq FROM card_links l JOIN up ON l.from_seq = up.s WHERE l.kind = 'blocked_by') SELECT 1 FROM up WHERE s = ?)`}`,
        [from.seq, to.seq, kind === 'related' ? 'related' : 'blocked_by', me.id, at, c.seq, o.seq, o.seq, c.seq, ...(kind === 'related' ? [] : [to.seq, from.seq])]],
    ]);
    if (!Number(added)) { // 檢查完到寫入之間被別人搶先：重新判斷是哪一種
      if (await db.get('SELECT 1 AS x FROM card_links WHERE (from_seq = ? AND to_seq = ?) OR (from_seq = ? AND to_seq = ?)', c.seq, o.seq, o.seq, c.seq)) throw new ApiError(409, 'LINK_EXISTS', `${pub(c)} 和 ${pub(o)} 已經連過了；要改種類請先移除再加。`);
      throw new ApiError(409, 'LINK_CYCLE', `${pub(to)} 已經在等 ${pub(from)}，加了會變成互相等，不能加。`);
    }
    await db.batch([
      ...logStmt(c.seq, me, [kind === 'blockedBy' ? `設 ${pub(o)} 為前置卡` : kind === 'blocks' ? `設這張擋住 ${pub(o)}` : `加關聯卡 ${pub(o)}`], at),
      ...logStmt(o.seq, me, [kind === 'blockedBy' ? `設這張擋住 ${pub(c)}` : kind === 'blocks' ? `設 ${pub(c)} 為前置卡` : `加關聯卡 ${pub(c)}`], at),
    ]);
    await touchLinked([c.seq, o.seq], at);
    return { __status: 201, ...await linkResult(c, me, ctx) };
  });
  route('DELETE', '/api/cards/:id/links/:other', async ({ ctx, me, params }) => {
    const c = await load(params.id, me);
    const o = await loadOther(params.other, me);
    canLink(me, c, o);
    const l = await db.get('SELECT * FROM card_links WHERE (from_seq = ? AND to_seq = ?) OR (from_seq = ? AND to_seq = ?)', c.seq, o.seq, o.seq, c.seq);
    if (!l) throw new ApiError(404, 'LINK_NOT_FOUND', `${pub(c)} 和 ${pub(o)} 沒有關聯。`);
    const at = nowIso(), side = s => (l.from_seq === s ? 'from' : 'to');
    await db.batch([
      ['DELETE FROM card_links WHERE from_seq = ? AND to_seq = ?', [l.from_seq, l.to_seq]],
      ...logStmt(c.seq, me, [`移除${linkWord(l.kind, side(c.seq), pub(o))}`], at),
      ...logStmt(o.seq, me, [`移除${linkWord(l.kind, side(o.seq), pub(c))}`], at),
    ]);
    await touchLinked([c.seq, o.seq], at);
    return await linkResult(c, me, ctx);
  });
  // 前置卡都完成的通知：送成功（或已送過）才刪待送記錄；失敗就留著，下次整理（maybeArchive）再送。
  // requestId 固定＝這次解除的代號，作者固定＝完成那張的人，重送不會變兩則
  const UNBLOCK_LOG = '前置卡';
  async function deliverUnblock(ctx, key, raw) {
    let j; try { j = JSON.parse(raw); } catch { j = null; }
    const w = j && await db.get('SELECT * FROM cards WHERE seq = ?', j.seq);
    if (w && w.owner_id && w.owner_id !== j.by && !CLOSED_ST.includes(w.status)) {
      const by = (await peopleMap(ctx, [j.by])).get(j.by);
      if (by && j.card) {
        const summary = j.all ? `前置卡都完成了（最後一張 ${j.card} ${j.st}），可以接著做。` : `等的 ${j.card} ${j.st}，可以接著做。`;
        const msg = `[通知] ${w.project ? `【${projectName(w.project)}】` : ''}${pub(w)} ${plainTitle(w.title)}：${summary}`.slice(0, 1900);
        try {
          const r = await createMessage(ctx, by, { text: msg, requestId: `cardev_${w.uid}_unblock${String(j.ev).replace(/\D/g, '')}`.slice(0, 128), recipientIds: [w.owner_id], project: w.project });
          await db.run('INSERT OR IGNORE INTO card_msgs (card_seq, message_id) VALUES (?,?)', w.seq, r.message.messageId);
        } catch (err) {
          if (err?.code !== 'IDEMPOTENCY_CONFLICT') { console.error('unblock notify failed:', err.message); return false; } // 已用同代號送過（卡片標題後來改了）
        }
      }
    }
    await db.run('DELETE FROM app_settings WHERE key = ?', key);
    return true;
  }
  async function retryUnblocks(ctx) { // 只讀待送清單這一小段（主鍵範圍），不掃卡片紀錄
    for (const r of await db.all("SELECT key, value FROM app_settings WHERE key > 'unblockq:' AND key < 'unblockq;' ORDER BY key LIMIT 20")) await deliverUnblock(ctx, r.key, r.value);
  }
  // 卡片結案／重開後：在等它的卡看板標記要變（動 updated_at）；結案時，被擋卡的最後一張前置卡完成就通知負責人一次（AI 會被叫醒）
  async function afterClosedChange(ctx, me, c, before, after, childSelection, cascade = true) {
    const changed = CLOSED_ST.includes(before) !== CLOSED_ST.includes(after);
    const closed = cascade && after === '已完成' && (changed || childSelection?.flowOnly)
      ? await parents.closeAttached(me, c, childSelection) : [];
    for (const child of closed) await afterClosedChange(ctx, me, child, null, '已完成', undefined, false);
    if (!changed) return closed.map(pub);
    if (c.parent_seq) await touchLinked([c.parent_seq], nowIso());
    const waiters = await db.all("SELECT w.* FROM card_links l JOIN cards w ON w.seq = l.from_seq WHERE l.kind = 'blocked_by' AND l.to_seq = ?", c.seq);
    if (!waiters.length) return closed.map(pub);
    const at = nowIso();
    await touchLinked(waiters.map(w => w.seq), at);
    if (!CLOSED_ST.includes(after)) return closed.map(pub);
    for (const w of waiters) {
      if (CLOSED_ST.includes(w.status) || w.type === NOTE) continue;
      const left = await db.get(`SELECT COUNT(*) AS n FROM card_links l JOIN cards t ON t.seq = l.to_seq WHERE l.kind = 'blocked_by' AND l.from_seq = ? AND t.status IN ${OPEN_SQL}`, w.seq);
      if (Number(left.n)) continue;
      // 一次解除只通知一次，而且不會漏：判定、時間軸紀錄、待送通知（app_settings 的 unblockq:）放同一個交易；
      // 兩張前置卡同時完成時，用「前置卡最後完成時間」當這次解除的代號，鎖住後只有一邊寫得進去
      const last = await db.get("SELECT COUNT(*) AS n, MAX(COALESCE(t.done_at, t.updated_at)) AS d FROM card_links l JOIN cards t ON t.seq = l.to_seq WHERE l.kind = 'blocked_by' AND l.from_seq = ?", w.seq);
      const ev = String(last.d || at), total = Number(last.n), logAt = nowIso(); // logAt 在讀完完成時間之後取，一定 ≥ ev，另一邊才查得到這筆
      const text = `${after === '已封存' ? '封存了' : '完成了'}前置卡 ${pub(c)}${total > 1 ? '，前置卡都完成了' : ''}`;
      const key = `unblockq:${w.seq}:${ev}`, job = JSON.stringify({ seq: w.seq, by: me.id, card: pub(c), st: after, all: total > 1, ev });
      const fresh = 'NOT EXISTS (SELECT 1 FROM card_log WHERE card_seq = ? AND via = ? AND at >= ?)';
      // 資格在拿到鎖之後、寫入當下再判一次（上面的查詢只是先篩）：被擋卡還沒結案、現在沒有未完成的前置卡（加關聯也要這把鎖，不會插隊）。
      // 時間軸紀錄以「待送記錄這次有寫進去」為條件，兩筆共用同一次判定
      const eligible = `EXISTS (SELECT 1 FROM cards WHERE seq = ? AND status IN ${OPEN_SQL}) AND NOT EXISTS (SELECT 1 FROM card_links l JOIN cards t ON t.seq = l.to_seq WHERE l.kind = 'blocked_by' AND l.from_seq = ? AND t.status IN ${OPEN_SQL})`;
      const [, , logged] = await db.batch([
        [LINK_LOCK_SQL, [at]],
        [`INSERT INTO app_settings (key, value) SELECT CAST(? AS TEXT), CAST(? AS TEXT) WHERE ${eligible} AND ${fresh} ON CONFLICT(key) DO NOTHING`, [key, job, w.seq, w.seq, w.seq, UNBLOCK_LOG, ev]],
        [`INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT CAST(? AS INTEGER), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT) WHERE EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = ?) AND ${fresh}`, [w.seq, logAt, me.id, UNBLOCK_LOG, text, key, job, w.seq, UNBLOCK_LOG, ev]],
      ]);
      if (Number(logged)) await deliverUnblock(ctx, key, job);
    }
    return closed.map(pub);
  }

  // 卡片動作附檔（先用 POST /api/files?post=false 上傳），沒帶就是 null
  const cardFiles = (me, body) => (body.fileIds === undefined || body.fileIds === null ? null : checkFiles(me, body.fileIds));

  // 交接：負責人把自己的卡交給指定成員。接手者回到「待處理」；伺服器代交接者在群組發一則 [交接] 並 @ 對方（既有 @ 通知）
  route('POST', '/api/cards/:id/handover', async ({ ctx, me, req, params }) => {
    const body = await readJson(req);
    const c = await load(params.id, me);
    if (c.type === NOTE && me.kind !== 'human') throw aiNoteForbidden();
    if (me.kind === 'ai' && c.owner_id !== me.id) throw new ApiError(403, 'NOT_CARD_OWNER', 'AI 只能交接自己負責的卡片。');
    if (c.type === '決策') throw new ApiError(400, 'NO_HANDOVER_DECISION', '決策卡片不能交接，它本來就在等決策者決定。');
    if (c.status === '已完成' || c.status === '已封存') throw new ApiError(400, 'CARD_CLOSED', '已完成或已封存的卡片不能交接。');
    if (body.version !== undefined && Number(body.version) !== c.version) throw new ApiError(409, 'CONFLICT', '這張卡片剛被別人修改過，請重新讀取後再試。');
    const people = await peopleMap(ctx, [String(body.toId ?? '')]); // 剛加入的成員可能還不在這份程式的快取
    const to = await validPerson(people, body.toId, '接手者');
    if (!to) throw invalid('toId 為必填：要交給誰');
    if (to === c.owner_id || to === me.id) throw new ApiError(400, 'SAME_OWNER', '不能交給目前的負責人或自己。');
    if (!projectsOf(people.get(to)).includes(c.project)) throw new ApiError(400, 'PROJECT_MISMATCH', `接手者不屬於這張卡的專案（${c.project}）；只能交給同專案成員，或兩邊都屬於的成員。`);
    if (c.type === NOTE) humansOnly(people, [to]);
    // 交接四欄（做到哪、改了什麼、下一步、注意）；只寫 note 的舊用法照收
    const four = Object.fromEntries(HANDOVER_FIELDS.map(k => [k, text(body, k)]).filter(([, x]) => x));
    const structured = Object.keys(four).length > 0;
    if (structured && (!four.progress || !four.nextStep)) throw invalid('交接四欄至少要寫 progress（做到哪）與 nextStep（下一步）；changes（改了什麼）、caution（注意）選填');
    const note = text({ handover: body.note }, 'handover', { required: !structured }) || (structured ? `做到哪：${four.progress}；下一步：${four.nextStep}`.slice(0, CARD_LIMITS.handover) : undefined);
    if (note === undefined) throw invalid('交接說明（note）為必填；或改寫四欄：progress、changes、nextStep、caution');
    if (c.type === NOTE && body.fileIds != null) throw invalid('人類紀錄交接不發群組訊息，不能附檔');
    const files = await cardFiles(me, body);
    const at = nowIso(), fromName = people.get(c.owner_id || me.id)?.name || me.name, toName = people.get(to).name;
    // 交接只換負責人、留紀錄，狀態維持（進行中還是進行中）；接手者接單時自己改
    // 唯一例外——AI 交給人類＝請人類驗收：狀態改「待確認」、等誰＝那位人類（人類紀錄、決策卡不套用）
    const fromP = people.get(c.owner_id || me.id), toP = people.get(to), byFlow = await flowManaged(c);
    const verify = !byFlow && c.type !== NOTE && c.type !== '決策' && fromP?.kind === 'ai' && toP?.kind === 'human';
    const sets = { owner_id: to };
    if (c.wait_for_id === to) sets.wait_for_id = null;
    if (verify) Object.assign(sets, { status: '待確認', wait_for_id: to });
    // 顧問回饋：原本「待確認」的卡交出去（不是請人類驗收）→ 改進行中、清掉等誰，免得接手的人掛著上一棒的等待對象；「受阻」照舊維持
    const reopen = !byFlow && !verify && c.status === '待確認';
    if (reopen) Object.assign(sets, { status: '進行中', wait_for_id: null });
    // 還在「待整理」的卡交出去 → 「待處理」（等接手的人 [接單] 後自動變進行中）
    const queued = !byFlow && !verify && !reopen && c.status === '待整理' && c.type !== NOTE;
    if (queued) sets.status = '待處理';
    const stateNote = verify ? `狀態 ${c.status} → 待確認，等 ${toName} 驗收` : reopen ? '狀態 待確認 → 進行中' : queued ? `狀態 待整理 → 待處理，等 ${toName} 接手` : `狀態維持：${c.status}`;
    const logs = [`交接 ${fromName} → ${toName}：${note}（${stateNote}）`];
    await save(c, sets, logs, me, at);
    if (byFlow) await syncFlow(c.seq, ctx);
    await db.run('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', c.seq, at, me.id, HANDOVER_LOG, JSON.stringify({ to, ...four, ...(structured && !body.note ? {} : { note }) })); // 交接後認領清空，等接手的人 [接單]
    invalidatePeople();
    // 專案標記取自卡片的專案欄位
    const fourText = structured ? '\n' + HANDOVER_FIELDS.filter(k => four[k] && !(k === 'progress' && !body.note)).map(k => `• ${FIELD_LABEL[k]}：${four[k]}`).join('\n') : '';
    const msgText = `[交接] ${c.project ? `【${projectName(c.project)}】` : ''}${pub(c)} ${plainTitle(c.title)} → @${toName}：${structured && !body.note ? four.progress : note}（${verify ? '等你驗收' : stateNote}）${fourText}`;
    let messageId = null, notifyError = null;
    if (c.type === NOTE) return { ...view(await load(params.id), people), handoverMessageId: null }; // 人類紀錄交接不發群組訊息
    try {
      const r = await createMessage(ctx, me, { text: files ? filesText(msgText, files) : msgText, requestId: `handover_${c.uid}_${c.version}`, recipientIds: [to], project: c.project }, { fileIds: files ? files.map(f => f.id) : null });
      messageId = r.message.messageId;
      await db.run('INSERT OR IGNORE INTO card_msgs (card_seq, message_id) VALUES (?,?)', c.seq, messageId);
    } catch (err) { notifyError = err.message; }
    return { ...view(await load(params.id), people), handoverMessageId: messageId, ...(notifyError ? { notifyError } : {}) };
  });

  // 接手：別人正在做（認領中）的卡，要改程式或狀態前先接手。不是鎖定：留紀錄、通知原本在做的人，認領改成自己。
  // 沒人認領時就是單純認領（reason 選填）；別人認領中 reason 必填。不改負責人、不改狀態（那些照原本的規則）
  route('POST', '/api/cards/:id/takeover', async ({ ctx, me, req, params }) => {
    const body = await readJson(req);
    const c = await load(params.id, me);
    if (c.type === NOTE && me.kind !== 'human') throw aiNoteForbidden();
    if (c.type === '決策') throw new ApiError(400, 'NO_CLAIM_DECISION', '決策卡片不用認領，它在等決策者決定。');
    if (CLOSED_ST.includes(c.status)) throw new ApiError(400, 'CARD_CLOSED', '已完成或已封存的卡片不能接手；新工作請開新卡。');
    const people = await peopleMap(ctx);
    const cl = (await claimsOf(db, [c.seq])).get(c.seq);
    if (cl?.by === me.id) return { ...view(c, people), claim: mark(people, cl.by, cl.at), alreadyClaimed: true };
    const reason = text({ takeover: body.reason }, 'takeover', { required: !!cl });
    if (cl && !reason) throw invalid(`這張卡 ${people.get(cl.by)?.name || cl.by} 正在做，接手要寫 reason（為什麼由你接手）`);
    const at = nowIso(), prev = cl ? people.get(cl.by) : null;
    const line = cl ? `${me.name} 接手（原本 ${prev?.name || cl.by} 從 ${cl.at} 起在做）：${reason}` : `${me.name} 認領，開始做${reason ? `：${reason}` : ''}`;
    await db.batch([
      ['INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', [c.seq, at, me.id, CLAIM_LOG, line]],
      ['UPDATE cards SET updated_at = ? WHERE seq = ?', [at, c.seq]], // 不加 version：認領不是卡片欄位，不要讓負責人的 PATCH 撞版本
    ]);
    let messageId = null, notifyError = null;
    if (prev && c.type !== NOTE) { // 通知原本在做的人（只是知會）
      try {
        const r = await createMessage(ctx, me, { text: `[通知] ${c.project ? `【${projectName(c.project)}】` : ''}${pub(c)} ${plainTitle(c.title)}：${me.name} 接手，@${prev.name} 請先停手、把做到哪交代一下。原因：${reason}`, requestId: `takeover_${c.uid}_${at}`.slice(0, 128), recipientIds: [prev.id], replyFrom: [], project: c.project });
        messageId = r.message.messageId;
        await db.run('INSERT OR IGNORE INTO card_msgs (card_seq, message_id) VALUES (?,?)', c.seq, messageId);
      } catch (err) { notifyError = err.message; }
    }
    return { ...view({ ...c, updated_at: at }, people), claim: mark(people, me.id, at), ...(prev ? { previousClaim: mark(people, cl.by, cl.at), takeoverMessageId: messageId } : {}), ...(notifyError ? { notifyError } : {}) };
  });

  function humansOnly(people, ids, changingType = false) {
    for (const id of ids) {
      if (id && people.get(id)?.kind !== 'human') throw new ApiError(400, 'HUMAN_NOTE_HUMANS', changingType ? `負責人或等誰是 AI（${people.get(id)?.name}）：請先改成人類，才能改成人類紀錄。` : `人類紀錄的負責人、等誰只能是人類（${people.get(id)?.name || id} 是 AI）。`);
    }
  }
  route('POST', '/api/cards/:id/notes', async ({ ctx, me, req, params }) => {
    const c = await load(params.id, me);
    // 工作、阻塞卡也能記一筆「只存卡上、不通知」的紀錄；決策卡沒有紀錄；紀錄只給人寫
    if (me.kind !== 'human') throw c.type === NOTE ? aiNoteForbidden() : new ApiError(403, 'HUMAN_ONLY', '紀錄只給人寫；AI 請用想法與回覆（會發到群組）。');
    if (c.type === '決策') throw invalid('決策卡沒有紀錄；請用想法與回覆（會發到群組）。');
    const t = String((await readJson(req)).text ?? '').trim();
    if (!t) throw invalid('紀錄不能空白');
    if (t.length > CARD_LIMITS.record) throw invalid(`紀錄上限 ${CARD_LIMITS.record} 字`);
    const at = nowIso();
    const note = await db.get('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?) RETURNING id', c.seq, at, me.id, NOTE_LOG, t);
    await db.run('UPDATE cards SET updated_at = ?, version = version + 1 WHERE seq = ?', at, c.seq);
    const people = await peopleMap(ctx);
    return { cardId: pub(c), noteId: note.id, notes: (await notesOf(c.seq)).map(l => noteView(people, l)) };
  });
  route('POST', '/api/cards/:id/messages', async ({ ctx, me, req, params }) => {
    const c = await load(params.id, me);
    if (c.type === NOTE && me.kind !== 'human') throw aiNoteForbidden();
    requireEdit(me, c);
    const mid = String((await readJson(req)).messageId || '');
    const m = await db.get('SELECT id, project, created_at FROM messages WHERE id = ?', mid);
    if (!m || !(await canSeeMessage(me, m))) throw invalid('找不到這則訊息'); // 看不到的訊息不能掛
    if (m.project && c.project && m.project !== c.project) throw invalid('這則訊息屬於另一個專案，不能掛到這張卡'); // 退回：訊息不跨專案掛卡
    const n = (await db.get('SELECT COUNT(*) AS n FROM card_msgs WHERE card_seq = ?', c.seq)).n;
    if (n >= 50) throw invalid('一張卡片最多關聯 50 則訊息');
    await db.run('INSERT OR IGNORE INTO card_msgs (card_seq, message_id) VALUES (?,?)', c.seq, mid);
    return { cardId: pub(c), messageId: mid };
  });

  // ===== AI 建議（第三階段） =====
  const SUG_PENDING_MAX = 20;
  const sugNo = id => `S-${id}`;
  const parseSug = id => {
    const m = /^S-(\d+)$/.exec(id);
    if (!m) throw new ApiError(404, 'NOT_FOUND', '找不到這則建議');
    return Number(m[1]);
  };
  // 建議所屬專案＝卡片專案，沒有卡（新建建議）用建議內容的專案
  const SUG_PROJECT_SQL = "COALESCE((SELECT c.project FROM cards c WHERE c.seq = s.card_seq), json_extract(s.payload, '$.project'))";
  async function loadSug(id, me = null) {
    const r = await db.get(`SELECT s.*, ${SUG_PROJECT_SQL} AS sug_project FROM suggestions s WHERE s.id = ?`, parseSug(id));
    if (!r || (me && isolatedFrom(me) && !projectsOf(me).includes(r.sug_project))) throw new ApiError(404, 'NOT_FOUND', '找不到這則建議');
    return r;
  }
  // 針對某張卡的建議：卡片在建議之後有任何存檔就算過期，只能略過
  const isExpired = (r, card) => r.state === 'pending' && !!card && card.updated_at > r.created_at;
  // cardMap：清單先一次查好卡片（避免每則各查一次）
  async function sugView(r, people, cardMap = null) {
    const p = JSON.parse(r.payload || '{}');
    const one = seq => db.get('SELECT seq, title, status, updated_at, project, proj_no FROM cards WHERE seq = ?', seq);
    const card = !r.card_seq ? null : cardMap ? cardMap.get(r.card_seq) ?? null : await one(r.card_seq);
    const result = !r.result_card_seq ? null : (cardMap?.get(r.result_card_seq) ?? await one(r.result_card_seq));
    return {
      project: card?.project ?? p.project ?? null,
      suggestionId: sugNo(r.id), kind: r.kind, state: r.state, expired: isExpired(r, card), from: ref(people, r.from_id), why: r.why, basisMessageId: r.basis_message_id, createdAt: r.created_at,
      card: card ? { cardId: pub(card), title: card.title, status: card.status } : null,
      to: p.to ?? null, waitFor: ref(people, p.waitForId),
      create: r.kind === 'create' ? { type: p.type, title: p.title, reason: p.reason, owner: ref(people, p.ownerId), next: p.next, blocker: p.blocker, waitFor: ref(people, p.waitForId), criteria: p.criteria } : null,
      resolvedBy: ref(people, r.resolved_by), resolvedAt: r.resolved_at, resultCardId: result ? pub(result) : r.result_card_seq ? cardNo(r.result_card_seq) : null,
    };
  }

  const proposalDenied = () => new ApiError(403, "SECRETARY_FORBIDDEN", "祕書沒有此操作權限");
  route('POST', '/api/suggestions', async ({ ctx, me, req }) => createSuggestion(ctx, me, await readJson(req)));
  async function createSuggestion(ctx, me, body, job = null) {
    if (me.kind !== 'ai') throw invalid('建議是給 AI 用的：人類請直接建立或修改卡片。');
    const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
    if (!requestId || requestId.length > 128) throw invalid('requestId 為必填，長度 1～128');
    const people = await peopleMap(ctx);
    const dup = await db.get('SELECT * FROM suggestions WHERE from_id = ? AND request_id = ?', me.id, requestId);
    if (dup && job) {
      const prior = JSON.parse(dup.payload);
      if (prior.grantId !== job.grantId || prior.title !== body.title || dup.state === "skipped") throw proposalDenied();
    }
    if (dup) return { __status: 200, ...(await sugView(dup, people)), duplicate: true };
    const why = String(body.why ?? '').trim();
    if (!why) throw invalid('why 為必填：請說明為什麼建議這樣改');
    if (why.length > 300) throw invalid('why 上限 300 字');
    if (body.basisMessageId && !(await db.get('SELECT id FROM messages WHERE id = ?', String(body.basisMessageId)))) throw invalid('找不到 basisMessageId 這則訊息');
    const pending = (await db.get("SELECT COUNT(*) AS n FROM suggestions WHERE from_id = ? AND state = 'pending'", me.id)).n;
    if (pending >= SUG_PENDING_MAX) throw new ApiError(429, 'TOO_MANY_SUGGESTIONS', `你還有 ${pending} 則建議沒被處理，請先等人類處理再提新的。`);

    const kind = body.kind;
    let cardSeq = null, payload;
    if (kind === 'create') {
      const title = text(body, 'title', { required: true });
      if (title === undefined) throw invalid('title 為必填');
      const type = checkType(body.type ?? '工作');
      if (type === '決策') throw invalid('決策卡片請直接用 POST /api/cards 建立（它本來就是等人類決定）。');
      if (type === NOTE) throw new ApiError(403, 'HUMAN_ONLY', '人類紀錄只有人類能建立。');
      const owner = await validPerson(people, body.ownerId, '負責人');
      if (!owner || owner === me.id) throw new ApiError(400, 'USE_POST', '替自己建卡或不指派負責人，請直接用 POST /api/cards；建議只用在「把工作指派給別人」。');
      const mineP = projectsOf(me);
      const sp = body.project ?? (mineP.length === 1 ? mineP[0] : undefined);
      if (!PROJECTS.includes(sp)) throw invalid(`project 為必填：${PROJECTS.join('、')}`);
      payload = { type, project: sp, title, reason: text(body, 'reason') ?? '', ownerId: owner, next: text(body, 'next') ?? '', blocker: text(body, 'blocker') ?? '',
        waitForId: await validPerson(people, body.waitForId, '等誰'), criteria: text(body, 'criteria') ?? '' };
    } else if (kind === 'status') {
      const c = await load(String(body.cardId ?? ''), me); // 看不到的卡不能提建議
      if (c.type === NOTE) throw aiNoteForbidden();
      const to = checkStatus(body.status);
      if (canEdit(me, c)) throw new ApiError(400, 'USE_PATCH', '這張是你負責的卡片，請直接用 PATCH /api/cards/:id 修改。');
      if (c.status === to) throw new ApiError(400, 'NO_CHANGE', `這張卡片已經是「${to}」了。`);
      await notFlow(c, to);
      if (c.type === '決策' && to === '已完成') throw new ApiError(400, 'USE_DECIDE', '決策卡片要由決策者決定，不能建議直接完成。');
      cardSeq = c.seq;
      payload = { to, waitForId: await validPerson(people, body.waitForId, '等誰') };
      const same = await db.get("SELECT * FROM suggestions WHERE from_id = ? AND state = 'pending' AND kind = 'status' AND card_seq = ? AND payload = ?", me.id, cardSeq, JSON.stringify(payload));
      if (same) return { __status: 200, ...(await sugView(same, people)), duplicate: true };
    } else throw invalid("kind 需為 'create' 或 'status'");
    const at = nowIso();
    if (job) Object.assign(payload, { grantId: job.grantId, workType: job.workType, principal: job.ownerId });
    const [guard, params] = job ? standingGuard(job) : ["1=1", []];
    const inserted = await db.run(`INSERT INTO suggestions (kind, from_id, card_seq, payload, basis_message_id, why, request_id, created_at)
      SELECT ?,?,?,?,?,?,?,? WHERE ${guard}`, kind, me.id, cardSeq, JSON.stringify(payload),
    body.basisMessageId ? String(body.basisMessageId) : null, why, requestId, at, ...params);
    if (!inserted.changes) throw proposalDenied();
    const row = await db.get('SELECT * FROM suggestions WHERE from_id = ? AND request_id = ?', me.id, requestId);
    return { __status: 201, ...(await sugView(row, people)) };
  }

  route('GET', '/api/suggestions', async ({ ctx, me, url }) => {
    const st = url.searchParams.get('state') || 'pending';
    if (!['pending', 'applied', 'skipped'].includes(st)) throw invalid('state 需為 pending、applied 或 skipped');
    const limit = parseLimit(url, 100, 200);
    const mine = isolatedFrom(me) ? projectsOf(me) : null; // 只屬部分專案的人類只看自己專案的建議
    const rows = me.kind !== 'human'
      ? await db.all('SELECT * FROM suggestions WHERE state = ? AND from_id = ? ORDER BY id DESC LIMIT ?', st, me.id, limit)
      : !mine
        ? await db.all('SELECT * FROM suggestions WHERE state = ? ORDER BY id DESC LIMIT ?', st, limit)
        : mine.length
          ? await db.all(`SELECT s.* FROM suggestions s WHERE s.state = ? AND ${SUG_PROJECT_SQL} IN (${mine.map(() => '?').join(',')}) ORDER BY s.id DESC LIMIT ?`, st, ...mine, limit)
          : [];
    const people = await peopleMap(ctx);
    const seqs = [...new Set(rows.flatMap(r => [r.card_seq, r.result_card_seq]).filter(Boolean))];
    const cardMap = new Map(seqs.length ? (await db.all('SELECT seq, title, status, updated_at, project, proj_no FROM cards WHERE seq IN (SELECT value FROM json_each(?))', JSON.stringify(seqs))).map(c => [c.seq, c]) : []);
    return { items: await Promise.all(rows.map(r => sugView(r, people, cardMap))) };
  });

  const humanOnly = me => { if (me.kind !== 'human') throw new ApiError(403, 'FORBIDDEN', '只有人類成員能採用或略過建議。'); };
  const notPending = () => new ApiError(409, 'NOT_PENDING', '這則建議已經被處理過了。');
  async function claim(r, me, at, resultSeq = null, state = 'applied') {
    const proposal = JSON.parse(r.payload);
    if (proposal.grantId && proposal.principal !== me.id) throw proposalDenied();
    const res = await db.run("UPDATE suggestions SET state = ?, resolved_by = ?, resolved_at = ?, result_card_seq = ? WHERE id = ? AND state = 'pending'", state, me.id, at, resultSeq, r.id);
    if (!res.changes) throw notPending();
    const secretary = state === 'skipped' && r.kind === 'create' && !proposal.grantId && await secretaryOf(r);
    if (secretary) await recordSecretaryActivity(db, { ...secretary, project: proposal.project, executorId: me.id, action: 'dispatch.reject',
      result: 'refused', basis: 'consent', approval: 'refused', source: 'interactive' });
  }
  // New work an external secretary proposed for someone else. Only a member who
  // may edit the project adopts it, and only while the secretary may still
  // propose work there and the assignee may still take it.
  async function secretaryOf(r) {
    const ai = await db.get("SELECT id, owner_id, workspace_id FROM participants WHERE id = ? AND kind = 'ai' AND is_external = 1", r.from_id);
    return ai && { agentId: ai.id, ownerId: ai.owner_id, workspaceId: ai.workspace_id };
  }
  async function secretaryAdoption(secretary, me, project, ownerId) {
    await assertWritable(me, project);
    if (await canSecretary(db, { ...secretary, project, action: 'suggest' }) && ownerId
      && await eligibleTarget(db, { workspaceId: secretary.workspaceId, project, targetId: ownerId })) return;
    await recordSecretaryActivity(db, { ...secretary, project, executorId: me.id, action: 'dispatch.adopt', result: 'refused',
      basis: 'consent', approval: 'refused', source: 'interactive' });
    throw new ApiError(409, 'EXPIRED', '祕書或被指派的成員已無此權限，建議已失效，只能略過。');
  }

  route('POST', '/api/suggestions/:id/apply', async ({ ctx, me, req, params }) => {
    humanOnly(me);
    const body = await readJson(req);
    return applySuggestion(ctx, me, await loadSug(params.id, me), body, null);
  });

  // collect：批次時傳入陣列，通知先收集起來，最後每位收件人合併成一則；單筆採用維持原本逐筆通知
  async function applySuggestion(ctx, me, r, body, collect) {
    if (r.state !== 'pending') throw new ApiError(409, 'NOT_PENDING', '這則建議已經被處理過了。');
    const people = await peopleMap(ctx), p = JSON.parse(r.payload || '{}'), at = nowIso();
    const aiName = people.get(r.from_id)?.name || 'AI';
    const note = (c, ids, summary, key) => (collect ? collect.push({ c, ids, summary }) : notifyCard(ctx, me, c, ids, summary, key));
    if (r.kind === 'status') {
      const c = await db.get('SELECT * FROM cards WHERE seq = ?', r.card_seq);
      if (!c) throw notFound();
      if (c.updated_at > r.created_at) throw new ApiError(409, 'EXPIRED', '這張卡在建議之後已有變動，建議已過期，只能略過。');
      if (c.status === p.to) { await claim(r, me, at, c.seq); return view(c, people); }
      await notFlow(c, p.to);
      const ch = statusChange(c, p.to, me, at);
      const sets = { ...ch.sets }, logs = ch.logs.map((t, i) => (i === 0 ? `採用 ${aiName} 的建議：${t}` : t));
      if (p.waitForId && p.waitForId !== c.wait_for_id) { sets.wait_for_id = p.waitForId; logs.push(`等誰改為 ${people.get(p.waitForId)?.name}`); }
      await save(c, sets, logs, me, at);
      await claim(r, me, at, c.seq);
      invalidatePeople();
      await note(c, [r.from_id, p.waitForId], `採用了 ${aiName} 的建議：狀態改為 ${p.to}`, `sug${r.id}`);
      await afterClosedChange(ctx, me, c, c.status, p.to); // 卡片關聯
      return view(await db.get('SELECT * FROM cards WHERE seq = ?', c.seq), people);
    }
    // create：採用時可以先改欄位
    // A delegated proposal is immutable and only its owner can adopt it. This
    // check also covers batch adoption, retries and a change of workspace.
    const job = p.grantId && { grantId: p.grantId, agentId: r.from_id, ownerId: me.id, workspaceId: workspaceOf(me),
      project: p.project, workType: p.workType, targetId: p.ownerId, action: "dispatch.plan" };
    if (job && (Object.keys(body).length || !await canPropose(db, job))) throw proposalDenied();
    const f = { ...p };
    for (const k of ['title', 'reason', 'next', 'blocker', 'criteria']) { const v = text(body, k, { required: k === 'title' }); if (v !== undefined) f[k] = v; }
    if (body.type !== undefined) { f.type = checkType(body.type); if (f.type === '決策') throw invalid('決策卡片請直接建立'); }
    if (body.project !== undefined) { if (!PROJECTS.includes(body.project)) throw invalid(`project 需為：${PROJECTS.join('、')}`); f.project = body.project; }
    if (body.ownerId !== undefined) f.ownerId = await validPerson(people, body.ownerId, '負責人');
    if (body.waitForId !== undefined) f.waitForId = await validPerson(people, body.waitForId, '等誰');
    const status = f.type === '阻塞' ? '受阻' : '待處理';
    const uid = randId('card');
    const project = f.project || PROJECTS[0];
    const secretary = !job && await secretaryOf(r);
    if (secretary) await secretaryAdoption(secretary, me, project, f.ownerId);
    const flowLock = await createFlowLock(project, f.type, undefined, me, uid, at);
    const when = job && standingGuard(job);
    // The suggestion's own request key admits one card, even when two people adopt it at once.
    const [inserted] = await db.batch([
      cardState.insert({
        uid, type: f.type, title: f.title, reason: f.reason ?? '', owner_id: f.ownerId ?? null, status, next: f.next ?? '', blocker: f.blocker ?? '',
        wait_for_id: f.waitForId ?? null, criteria: f.criteria ?? '', created_by: r.from_id, request_id: `sug_${r.id}`, created_at: at, updated_at: at, project,
      }, { when: [` WHERE ${when ? when[0] : '1 = 1'} AND EXISTS (SELECT 1 FROM suggestions WHERE id = ? AND state = 'pending')`, [...(when ? when[1] : []), r.id]],
      tail: ' ON CONFLICT (created_by, request_id) DO NOTHING' }),
      [ASSIGN_PROJ_NO_SQL, [uid]],
      ...(flowLock ? [flowLock.statement] : []),
    ]);
    if (!inserted) throw job && (await db.get('SELECT state FROM suggestions WHERE id = ?', r.id))?.state === 'pending' ? proposalDenied() : notPending();
    const c = await db.get('SELECT * FROM cards WHERE uid = ?', uid);
    await db.batch([
      ...logStmt(c.seq, me, [`採用 ${aiName} 的建議建立卡片（類型：${f.type}）`], at),
      ...(r.basis_message_id ? [['INSERT OR IGNORE INTO card_msgs (card_seq, message_id) VALUES (?,?)', [c.seq, r.basis_message_id]]] : []),
    ]);
    await claim(r, me, at, c.seq);
    invalidatePeople();
    if (secretary) await recordSecretaryActivity(db, { ...secretary, project, executorId: me.id, action: 'dispatch.adopt', result: 'allowed',
      basis: 'consent', approval: 'approved', source: 'interactive', after: { cardId: pub(c), version: c.version } });
    // An external secretary has no Aigile inbox; it tracks the result through its own tools.
    if (!flowLock?.manual) await note(c, [job || secretary ? null : r.from_id, f.ownerId, f.waitForId], `採用了 ${aiName} 的建議建立這張卡${f.ownerId ? '，負責人 ' + people.get(f.ownerId)?.name : ''}`, `sug${r.id}`);
    return { __status: 201, ...view(c, people) };
  }

  // 批次採用／略過：只接受明確列出的建議（上限 50），不做「全部採用」；僅人類；逐筆沿用單筆邏輯，部分失敗不中斷
  route('POST', '/api/suggestions/batch', async ({ ctx, me, req }) => {
    humanOnly(me);
    const body = await readJson(req);
    if (!['apply', 'skip'].includes(body.action)) throw invalid("action 需為 'apply' 或 'skip'");
    const ids = [...new Set(Array.isArray(body.ids) ? body.ids.map(String) : [])];
    if (!ids.length) throw invalid('ids 為必填：要處理的建議編號（例如 ["S-1","S-2"]）');
    if (ids.length > 50) throw invalid('一次最多 50 則');
    const results = [], collect = [];
    for (const id of ids) {
      try {
        const r = await loadSug(id, me);
        if (body.action === 'skip') await claim(r, me, nowIso(), null, 'skipped');
        else await applySuggestion(ctx, me, r, {}, collect);
        results.push({ id, ok: true });
      } catch (e) { results.push({ id, ok: false, error: e.code || 'ERROR', message: e.message }); }
    }
    // 通知合併：每位收件人（提案 AI、新負責人、等待對象）只發一則，列出與他有關的卡
    const byTo = new Map();
    for (const it of collect) for (const to of new Set(it.ids)) if (to && to !== me.id) { if (!byTo.has(to)) byTo.set(to, new Map()); byTo.get(to).set(pub(it.c), it.c.project); }
    const sample = ids.slice(0, 3).join('');
    for (const [to, cards] of byTo) {
      const nos = [...cards.keys()], projects = new Set(cards.values());
      try {
        await createMessage(ctx, me, { text: `[通知] 批次採用了 AI 建議，與你有關的 ${nos.length} 張卡：${nos.join('、')}`.slice(0, 1900), requestId: `sugbatch_${to}_${sample}_${nos.length}_${Date.now()}`.slice(0, 128), recipientIds: [to], project: projects.size === 1 ? [...projects][0] : undefined });
      } catch (err) { console.error('batch notify failed:', err.message); }
    }
    return { action: body.action, results, done: results.filter(x => x.ok).length, failed: results.filter(x => !x.ok).length };
  });

  route('POST', '/api/suggestions/:id/skip', async ({ ctx, me, params }) => {
    humanOnly(me);
    const r = await loadSug(params.id, me);
    await claim(r, me, nowIso(), null, 'skipped');
    return sugView(await loadSug(params.id), await peopleMap(ctx));
  });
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
    const flowLock = await createFlowLock(project, '工作', undefined, me, uid, at);
    await db.batch([
      cardState.insert({ ...row, owner_id: ownerId }),
      [ASSIGN_PROJ_NO_SQL, [uid]],
      ...(flowLock ? [flowLock.statement] : []),
    ]);
    const c = await db.get('SELECT * FROM cards WHERE uid = ?', uid);
    await db.batch(logStmt(c.seq, me, ['建立卡片（類型：工作）'], at));
    return { ...c, key: pub(c) };
  }
  const cardLog = (seq, me, text) => db.batch(logStmt(seq, me, [text], nowIso()));
  const suggestionProject = async (id, me) => (await loadSug(id, me)).sug_project;
  return { listCards, projectTimeline, createCard, createCardBy, createSuggestion, suggestionProject, cardLog, waitingOf, afterClosedChange, closeSelection: parents.closeSelection, closedOn: parents.closedOn, resolveParentPrompt: parents.resolvePrompt };
}
