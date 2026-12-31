import { descendants, PROTECT_ACTIONS } from './flow-rules.ts';
import { protectSha, resetsOf } from './flow-progress.ts';
import { includesCommit } from './review-manifest.ts';
import { outsideTransaction } from './request-transaction.js';

const OPEN = "status NOT IN ('已完成','已封存','已取消')";
const MARK = 'collectionUrgent', OUT = 'collectionUrgentOut', DEPLOY = 'collectionUrgentDeployed';
export const COLLECTION_BASE = '__collectionUrgentBase__';
const SHA = /^[a-f0-9]{40}$/;
const EVENT = 'INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at)';
const LOG = 'INSERT INTO card_log (card_seq, at, by_id, via, text)';
const parse = value => { try { return JSON.parse(value) || {}; } catch { return {}; } };
const event = (seq, kind, value, who, at, round = null, reason = null) => [seq, '_stage', null, kind, round, JSON.stringify(value), reason, who, at];

export function registerCollectionUrgent({ route, db, approvals, cardSeqByKey, cardKey, projectsOf, isManager, roIn, assertWritable,
  readJson, ApiError, invalid, nowIso, repoKeyOf, gitFetch }) {
  const after = (c, ctx, me) => approvals.after(c, ctx, me);

  async function routeOf(c, f) {
    const linked = f.v2.events.find(e => e.step_id === '_stage' && e.ev === 'stage' && !parse(e.value).from);
    const parent = parse(linked?.value).to;
    const lock = parent ? await db.get('SELECT f.snapshot, c.status FROM card_flows f JOIN cards c ON c.seq = f.card_seq WHERE f.card_seq = ?', parent) : null;
    const group = lock ? parse(lock.snapshot) : f.definition.flows.find(x => x.id === f.flow.next.flowId);
    const target = f.definition.flows.find(x => x.id === group?.collection?.urgent?.flowId);
    if (!target?.emergency || (lock && ['已完成', '已封存', '已取消'].includes(lock.status))) return null;
    const code = parent ? await db.get('SELECT * FROM cards WHERE seq = ?', parent) : null;
    return { parent, code, group, target };
  }

  async function view(c, f, ctx, me) {
    const marked = f.v2.events.find(e => e.ev === MARK);
    if (marked) {
      const data = parse(marked.value);
      return { marked: true, at: marked.at, by: f.people.get(marked.by_id)?.name || '', reason: marked.reason,
        flowName: f.flow.name, ...(data.parentId ? { parentId: data.parentId } : {}) };
    }
    if (!me || f.flow.emergency || !f.flow.next?.join || ['已完成','已取消','已封存'].includes(c.status)) return null;
    const hasParent = f.v2.events.some(e => e.step_id === '_stage' && e.ev === 'stage' && parse(e.value).to);
    if (!hasParent && !f.definition.flows.some(x => x.id === f.flow.next.flowId && x.collection?.urgent)) return null;
    const plan = await routeOf(c, f);
    if (!plan) return null;
    const leadOnly = plan.group.collection.urgent.who === 'lead';
    const canMark = !roIn(me, c.project) && (!leadOnly || await isManager(ctx, me, c.project));
    return { canMark, leadOnly, flowName: plan.target.name, ...(plan.code ? { parentId: cardKey(plan.code), parentTitle: plan.code.title } : {}) };
  }

  route('POST', '/api/cards/:id/collection/urgent', async ({ ctx, me, params, req }) => {
    const seq = await cardSeqByKey(params.id, me), c = seq ? await db.get('SELECT * FROM cards WHERE seq = ?', seq) : null;
    if (!c || !projectsOf(me).includes(c.project)) throw new ApiError(404, 'NOT_FOUND', '找不到卡片');
    await assertWritable(me, c.project);
    const body = await readJson(req), reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (!reason || reason.length > 300) throw invalid('請填緊急原因（1 到 300 個字）');
    const f = await approvals.loadFlow(c, ctx);
    if (f.v2?.events.some(e => e.ev === MARK)) return { marked: true };
    const access = f.v2 ? await view(c, f, ctx, me) : null;
    if (!access?.canMark) throw new ApiError(403, 'FORBIDDEN', '你沒有權限標緊急，或這張卡沒有設定緊急路線');
    if (f.v2.events.filter(e => ['pause', 'resume'].includes(e.ev)).at(-1)?.ev === 'pause') throw new ApiError(409, 'CARD_PAUSED', '請先繼續這張卡的流程');
    const plan = await routeOf(c, f);
    if (!plan) throw new ApiError(409, 'COLLECTION_CHANGED', '集合流程已變更，請重新整理卡片');
    const { target, group, parent } = plan;
    const at = nowIso(), data = { collection: group.id, ...(access.parentId ? { parentId: access.parentId } : {}) };
    const saved = "EXISTS (SELECT 1 FROM card_step_events e WHERE e.card_seq = ? AND e.ev = ? AND e.by_id = ? AND e.at = ?)";
    const marker = [c.seq, MARK, me.id, at];
    const atParent = `COALESCE((SELECT CAST((e.value::json ->> 'to') AS BIGINT) FROM card_step_events e WHERE e.card_seq = ? AND e.step_id = '_stage' AND e.ev = 'stage' AND (e.value::json ->> 'from') IS NULL ORDER BY e.seq LIMIT 1), 0) = ?`;
    const rows = [[EVENT + ` SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM cards WHERE seq = ? AND ${OPEN}) AND ${atParent}
      AND EXISTS (SELECT 1 FROM card_flows WHERE card_seq = ? AND snapshot = ?)
      AND NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND ev = ?)`,
    [...event(c.seq, MARK, data, me.id, at, null, reason), c.seq, c.seq, parent || 0, c.seq, f.v2.lock.snapshot, c.seq, MARK]],
    ['UPDATE card_flows SET flow_id = ?, revision = ?, snapshot = ?, from_step = ?, set_by = ?, at = ?, state = NULL WHERE card_seq = ? AND ' + saved,
      [target.id, f.definition.revision, JSON.stringify(target), target.steps[0].id, me.id, at, c.seq, ...marker]],
    [EVENT + ' SELECT ?,?,?,?,?,?,?,?,? WHERE ' + saved,
      [c.seq, target.steps[0].id, null, 'version', null, JSON.stringify({ range: target.steps.map(s => s.id), to: f.definition.revision }), reason, me.id, at, ...marker]],
    [LOG + ' SELECT ?,?,?,?,? WHERE ' + saved,
      [c.seq, at, me.id, '網頁', `標成緊急：${reason}。改走「${target.name}」${access.parentId ? `，退出 ${access.parentId}` : ''}。`, ...marker]]];
    if (parent) rows.push([EVENT + ` SELECT j.card_seq,'_stage',NULL,?,j.seq,'{}',?,?,? FROM card_step_events j
      WHERE j.card_seq = ? AND j.step_id = '_stage' AND j.ev = 'stageJoin' AND (j.value::json ->> 'from') = ? AND ${saved}`,
    [OUT, reason, me.id, at, parent, c.seq, ...marker]]);
    const [changed] = await db.batch(rows);
    if (!changed) throw new ApiError(409, 'COLLECTION_CHANGED', '卡片或集合已變更，請重新整理卡片');
    await after(c, ctx, me);
    if (plan.code) await after(plan.code, ctx, me);
    return { marked: true };
  });

  async function deployed(c, f, steps, approve, ctx, me, waived = () => false) {
    if (!f.flow.emergency) return;
    const marked = f.v2.events.find(e => e.ev === MARK);
    const deploy = f.flow.steps.find(s => s.action === 'deploy' && s.approval.required);
    const step = steps.find(s => s.stepId === deploy?.id && s.status === 'done' && s.at);
    if (!marked || !step) return;
    const a = approve(deploy), sha = step.sha || protectSha(f.flow, deploy, f.v2.events, resetsOf(f.v2.events).seq);
    const items = a?.items || (a?.sha ? [a] : []), approval = items.find(item => item.sha === sha);
    if (!SHA.test(sha || '') || (!waived(deploy) && (!a?.done || !approval))) return;
    const repo = approval?.repo || (f.repos.find(r => r.primary) || f.repos[0])?.url;
    if (!repo) return;
    const { collection } = parse(marked.value);
    const value = { collection, cardId: cardKey(c), sha, repo }, at = nowIso();
    const inserted = await db.run(EVENT + ' SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND ev = ? AND value = ?)',
      ...event(c.seq, DEPLOY, value, 'system', at), c.seq, DEPLOY, JSON.stringify(value));
    if (!inserted.changes) return;
    const batches = await db.all(`SELECT c.* FROM cards c JOIN card_flows f ON f.card_seq = c.seq WHERE c.project = ? AND f.flow_id = ? AND c.${OPEN}`, c.project, collection);
    for (const batch of batches) await after(batch, ctx, me);
  }

  async function syncBase(c, f) {
    if (!f.flow.collection?.urgent) return null;
    const bases = f.v2.events.filter(e => e.condition_id === COLLECTION_BASE);
    const prior = bases.at(-1);
    const latest = await db.get(`SELECT e.* FROM card_step_events e JOIN cards origin ON origin.seq = e.card_seq
      WHERE origin.project = ? AND e.ev = ? AND (e.value::json ->> 'collection') = ? AND e.seq > ? ORDER BY e.seq DESC LIMIT 1`, c.project, DEPLOY, f.flow.id, prior?.round || 0);
    if (!latest || ['已完成','已封存','已取消'].includes(c.status)) return prior ? parse(prior.value).base : null;
    const base = { ...parse(latest.value), at: latest.at };
    const reset = f.flow.steps.filter(s => s.action === 'integrate');
    const range = [...new Set(reset.flatMap(s => [s.id, ...descendants(f.flow, s.id)]))];
    const reason = `緊急 ${base.cardId} 已上線，基底 ${base.sha}，整合測試重跑`;
    const at = nowIso(), recorded = await db.batch([[EVENT + ` SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS
      (SELECT 1 FROM card_step_events WHERE card_seq = ? AND condition_id = ? AND round >= ?)`,
    [c.seq, '_stage', COLLECTION_BASE, 'jump', latest.seq, JSON.stringify({ dir: 'back', range, base }), reason, 'system', at, c.seq, COLLECTION_BASE, latest.seq]],
    [LOG + ` SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND condition_id = ? AND round = ? AND at = ?)`,
      [c.seq, at, 'system', '系統', reason, c.seq, COLLECTION_BASE, latest.seq, at]]]);
    if (recorded[0] || !prior) f.v2.events = await db.all('SELECT * FROM card_step_events WHERE card_seq = ? ORDER BY seq', c.seq);
    return parse(f.v2.events.filter(e => e.condition_id === COLLECTION_BASE).at(-1)?.value).base || base;
  }

  async function check(c, f, step, sha, approve, waived = false) {
    if (step.action !== 'integrate' && (!PROTECT_ACTIONS.has(step.action) || step.action === 'commit')) return;
    const last = f.v2.events.findLast(e => e.condition_id === COLLECTION_BASE), base = parse(last?.value).base;
    const reset = resetsOf(f.v2.events), reported = protectSha(f.flow, step, f.v2.events, reset.seq);
    let target = sha || reported;
    const fail = message => { throw new ApiError(409, 'COLLECTION_BASE_REQUIRED', message); };
    if (f.flow.emergency && step.action === 'deploy' && f.v2.events.some(e => e.ev === MARK)) {
      const a = approve(step), items = a?.items || (a?.sha ? [a] : []);
      if (!SHA.test(target || '') || (reported && reported !== target)) fail('請回報緊急部署的完整 SHA');
      if (!waived && (!a?.done || !items.some(item => item.sha === target))) fail('請就緊急部署的完整 SHA 取得同意並回報該版本');
      if (!f.repos.length) fail('請先設定緊急部署使用的程式庫');
      return target;
    }
    if (!base) return;
    const repo = f.repos.find(r => r.url === base.repo);
    const tested = f.marks.find(m => m.status === 'done' && m.at > (reset.at.get(m.step_id) || '') && f.flow.steps.some(s => s.id === m.step_id && s.action === 'integrate'))?.sha;
    if (step.action !== 'integrate') target ||= tested;
    if (!repo || !SHA.test(target || '') || (reported && reported !== target)) fail(`請交包含緊急 ${base.cardId} 的完整候選 SHA`);
    if (step.action === 'integrate') {
      const token = await repoKeyOf(c.project, repo.url).catch(() => '');
      const ok = await outsideTransaction(() => includesCommit(repo, base.sha, target, { fetchImpl: gitFetch, token })).catch(() => null);
      if (ok !== true) fail(ok === null ? '無法確認緊急版本是否在候選 SHA 裡，請重試' : `候選 SHA 尚未包含緊急 ${base.cardId}`);
      return target;
    }
    if (tested !== target) fail('先在包含緊急版本的同一個候選 SHA 上重跑整合測試');
    const a = approve(step);
    const items = a?.items || (a?.sha ? [a] : []);
    if (!waived && (!a?.done || !items.some(item => item.sha === target && (!item.repo || item.repo === base.repo)))) fail('請就這次通過整合測試的 SHA 重新取得同意');
    return target;
  }

  function stepGuard(c, f, step) {
    if (!f.flow.collection?.urgent || (step.action !== 'integrate' && !PROTECT_ACTIONS.has(step.action))) return { sql: '', args: [] };
    const latest = f.v2.events.findLast(e => e.condition_id === COLLECTION_BASE);
    return { sql: ` WHERE NOT EXISTS (SELECT 1 FROM card_step_events e JOIN cards origin ON origin.seq = e.card_seq
      WHERE origin.project = ? AND e.ev = ? AND (e.value::json ->> 'collection') = ? AND e.seq > ?)`,
      args: [c.project, DEPLOY, f.flow.id, latest?.round || 0] };
  }

  return { view, deployed, syncBase, check, stepGuard };
}
