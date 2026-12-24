// 給 AI 的回應精簡版（回應會進 AI 的上下文，之後每次呼叫都重讀）。
// MCP 預設用這裡的版本，full=true 回原本的；REST 帶 brief=1 用同一份（網頁不帶，照舊）。只挑欄位，不改資料、不查資料庫。
const cut = (t, n) => { const x = String(t ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n) + '…' : x; };
const empty = v => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
const drop = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k, v]) => !keys.includes(k) && !empty(v)));
export const CARD_LOG = 5, CARD_MSGS = 10, LIST_NEXT = 60;

export const isBrief = url => ['1', 'true'].includes(url?.searchParams?.get('brief'));

// aigile_me：流程設定只留名稱與版本（全文要 full）
export function slimMe(me) {
  if (!me?.projectWorkflows) return me;
  const projectWorkflows = Object.fromEntries(Object.entries(me.projectWorkflows).map(([p, d]) => [p, {
    revision: d.revision, mode: d.mode,
    flows: (d.flows || []).map(f => ({ id: f.id, name: f.name, ...(f.isDefault ? { isDefault: true } : {}), ...(f.emergency ? { emergency: true } : {}), steps: (f.steps || []).length })),
    ...(d.repositories?.length ? { repositories: d.repositories } : {}),
  }]));
  return { ...me, projectWorkflows, note: '流程設定只列名稱與版本；要整條流程帶 full=true。每張卡輪到哪一步看 aigile_card_get 的 workflow.next。' };
}

// 輪到的步驟（還沒過、也不是還沒輪到）與緊接在後的步驟，一步一行
const LIVE = new Set(['ready', 'review', 'waiting']);
function nearSteps(steps) {
  const live = steps.filter(s => LIVE.has(s.status));
  const ids = new Set(live.map(s => s.stepId));
  const after = steps.filter(s => !ids.has(s.stepId) && s.status === 'pending' && (s.dependsOn || []).some(d => ids.has(d)));
  return [...live, ...after].map(s => ({ stepId: s.stepId, name: s.name, status: s.status, ...(s.phase ? { phase: s.phase } : {}),
    ...(s.assignee ? { assignee: s.assignee.role ? s.assignee.role : s.assignee.name } : {}), ...(s.doer ? { doer: s.doer.name } : {}), ...(s.auto ? { auto: s.auto } : {}) }));
}
function slimFlowV2(v) {
  if (!v) return v;
  const { versions, requirement, ...rest } = v;
  return { ...rest, ...(requirement ? { requirement: { version: requirement.version, text: requirement.text } } : {}), ...(versions?.length > 1 ? { requirementVersions: versions.length } : {}) };
}
// aigile_card_get：流程只帶輪到的與下一步（完整 steps 要 full）；紀錄只帶最近幾筆；空欄位不帶
export function slimCard(c) {
  if (!c || typeof c !== 'object') return c;
  const out = drop(c, ['legacyId', 'log', 'messageIds', 'workflow', 'createdAt', 'boardMovedAt']);
  if (c.log?.length) { out.log = c.log.slice(0, CARD_LOG).map(l => ({ at: l.at, by: l.by?.name, ...(l.via ? { via: l.via } : {}), text: l.text })); if (c.log.length > CARD_LOG) out.logTotal = c.log.length; }
  if (c.messageIds?.length) { out.messageIds = c.messageIds.slice(-CARD_MSGS); if (c.messageIds.length > CARD_MSGS) out.messageTotal = c.messageIds.length; }
  if (c.workflow) {
    const { steps, flowV2, ...w } = c.workflow;
    out.workflow = { ...w, ...(steps ? { steps: nearSteps(steps), stepsTotal: steps.length } : {}), ...(flowV2 ? { flowV2: slimFlowV2(flowV2) } : {}) };
  }
  out.note = '精簡版：流程只列輪到的與下一步、紀錄只列最近幾筆；要整條流程與全部紀錄帶 full=true。';
  return out;
}

// aigile_cards：每張一列（原因、完成條件要 full 或讀那張卡）
export function slimCardItem(c) {
  return {
    cardId: c.cardId, title: c.title, status: c.status, ...(c.type && c.type !== '工作' ? { type: c.type } : {}), project: c.project,
    ...(c.owner ? { owner: c.owner.name, ownerId: c.owner.participantId } : {}),
    ...(c.flow ? { flow: [c.flow.stepName, c.flow.role].filter(Boolean).join('／') } : {}),
    ...(c.next ? { next: cut(c.next, LIST_NEXT) } : {}), ...(c.blocker ? { blocker: cut(c.blocker, LIST_NEXT) } : {}),
    ...(c.waitFor ? { waitFor: c.waitFor.name || c.waitFor } : {}), ...(c.staleHint ? { stale: true } : {}),
    ...(c.parent ? { parent: c.parent } : {}), ...(c.childCount ? { childCount: c.childCount, doneChildCount: c.doneChildCount } : {}),
    ...(c.boardOrder !== undefined ? { boardOrder: c.boardOrder } : {}), updatedAt: c.updatedAt,
  };
}
export function slimCardList(body) {
  if (!Array.isArray(body?.items)) return body;
  return { ...body, items: body.items.map(slimCardItem) };
}

// aigile_team：每人一列（不帶 backlog）；沒回的只留問我的
export function slimTeam(body, meId) {
  if (!Array.isArray(body?.members)) return body;
  const members = body.members.map(m => ({
    participantId: m.participantId, name: m.shortCode ? `${m.name}（${m.shortCode}）` : m.name, role: m.role, memberType: m.memberType,
    ...(m.isOnline ? { isOnline: true } : {}), ...(m.standby ? { standby: true } : {}),
    ...(m.status?.title ? { doing: [m.status.cardId, cut(m.status.title, LIST_NEXT)].filter(Boolean).join(' ') } : {}),
    ...(m.aiState?.currentTask?.title ? { currentTask: [m.aiState.currentTask.cardId, cut(m.aiState.currentTask.title, LIST_NEXT)].filter(Boolean).join(' ') } : {}),
    ...(m.pendingCount ? { pendingCount: m.pendingCount } : {}), ...(m.tokenExpired ? { tokenExpired: true } : {}), ...(m.intro ? { intro: m.intro } : {}),
  }));
  const all = body.unanswered || [];
  const unanswered = all.filter(u => u.participantId === meId);
  return { members, ...(unanswered.length ? { unanswered } : {}), ...(all.length > unanswered.length ? { unansweredOthers: all.length - unanswered.length } : {}),
    ...(body.decisions?.length ? { decisions: body.decisions } : {}), untrusted_content: [...new Set([...(body.untrusted_content || []), 'doing', 'currentTask'])] };
}
