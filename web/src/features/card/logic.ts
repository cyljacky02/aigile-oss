// 看板乙純函式：狀態顯示、流程步驟分欄、範本欄位檢查、建卡／編輯送出資料整理
import { NOTE_TYPE, cardColumn } from '../../shared/cards/logic.ts';
import type { Card } from '../../shared/cards/types.ts';
import { formatShortTime, L } from '../../shared/i18n/index.ts';
import type { CardTemplate, FlowStep, TemplateCheckFailure } from './types.ts';

export { canVerifyDone, doneWaiting } from '../../shared/cards/logic.ts';

/**
 * 卡片動作的回應是不是整張卡（才能寫進看板／詳情快取）。
 * 回覆審查回 {cardId, result, state}、加關聯回 {cardId, links} 這類只有部分欄位，
 * 蓋進快取會讓卡片沒有狀態而從看板消失；這種只重抓詳情。
 */
export function isCardView(res: unknown): res is Card {
  if (!res || typeof res !== 'object') return false;
  const c = res as Partial<Card>;
  return typeof c.cardId === 'string' && typeof c.version === 'number' && typeof c.status === 'string';
}

export const ARCHIVE_DAYS = 7;
const DAY_MS = 86_400_000;

export function shortTime(iso?: string | null): string {
  return formatShortTime(iso);
}

export function plainName(text: string | undefined | null): string {
  const s = String(text || '');
  return s.replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '') || s;
}

/** 內建範本名：去掉前面的表情符號，英文介面顯示英文名 */
export function templateLabel(tpl: { id: string; name: string; builtin?: boolean }): string {
  if (!tpl.builtin) return tpl.name;
  const name = plainName(tpl.name);
  if (tpl.id === 'builtin_bug' && name === 'Bug 回報') return L('Bug 回報', 'Bug report');
  if (tpl.id === 'builtin_feature' && name === '功能') return L('功能', 'Feature');
  return name;
}

export function noteStatusText(status: string): string {
  if (status === '已完成') return L('已整理', 'Organized');
  if (status === '已封存') return L('已封存', 'Archived');
  return L('收集中', 'Collecting');
}

export function cardDisplayStatus(
  card: Pick<Card, 'type' | 'status' | 'statusName' | 'verified' | 'flow'>,
): string {
  if (card.type === NOTE_TYPE) return noteStatusText(card.status);
  const col = cardColumn(card);
  if (card.statusName && card.statusName !== card.status && col === card.status) {
    return card.statusName;
  }
  const map: Record<string, string> = {
    待整理: L('待處理', 'To do'),
    待處理: L('待處理', 'To do'),
    進行中: L('進行中', 'In progress'),
    受阻: L('卡住', 'Blocked'),
    待確認: L('等確認', 'In review'),
    已完成: L('已完成', 'Done'),
    已封存: L('已封存', 'Archived'),
  };
  return map[col] ?? col;
}

export function isClosingSoon(
  card: Pick<Card, 'verified' | 'done' | 'updatedAt'>,
  now = Date.now(),
): boolean {
  const base = card.verified?.at || card.done?.at || card.updatedAt;
  const left = new Date(base).getTime() + ARCHIVE_DAYS * DAY_MS - now;
  return left < DAY_MS;
}

/** 將相同前置依賴的流程步驟疊在同一欄（同時進行） */
export function groupFlowColumns(steps: FlowStep[]): FlowStep[][] {
  const depKey = (s: FlowStep) => JSON.stringify([...(s.dependsOn ?? [])].sort());
  const cols: FlowStep[][] = [];
  const placed = new Set<string>();
  for (const s of steps) {
    if (placed.has(s.stepId)) continue;
    const peers = s.dependsOn?.length
      ? steps.filter(x => !placed.has(x.stepId) && depKey(x) === depKey(s))
      : [s];
    for (const p of peers) placed.add(p.stepId);
    cols.push(peers);
  }
  return cols;
}

/** 建卡範本完整性檢查：標題前綴後至少 5 字，且原因／完成條件各「段落名：」不可留空 */
export function evalTemplateChecks(
  tpl: CardTemplate | null,
  values: { title: string; reason: string; criteria: string },
): TemplateCheckFailure[] {
  if (!tpl) return [];
  const failed: TemplateCheckFailure[] = [];

  const prefix = (tpl.titlePrefix || '').trim();
  const titleRest =
    prefix && values.title.trim().startsWith(prefix)
      ? values.title.trim().slice(prefix.length).trim()
      : values.title.trim();
  if (prefix && titleRest.length < 5) {
    failed.push({ field: 'title', section: '標題', why: '標題前綴後至少 5 個字' });
  }

  const checkSections = (field: 'reason' | 'criteria', tplText: string | undefined, userText: string) => {
    if (!tplText) return;
    const tplLines = tplText
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean);
    const userLines = userText.split('\n').map(l => l.trim());
    for (const line of tplLines) {
      const m = /^([^：:]{1,20})[：:]\s*(.*)$/.exec(line);
      if (!m) continue;
      const heading = m[1];
      const placeholder = m[2];
      const match = userLines.find(ul => ul.startsWith(`${heading}：`) || ul.startsWith(`${heading}:`));
      const content = match ? match.replace(/^[^：:]+[：:]\s*/, '').trim() : '';
      if (!content || (placeholder && content === placeholder)) {
        failed.push({ field, section: heading, why: '還沒填寫' });
      }
    }
  };

  checkSections('reason', tpl.reason, values.reason);
  checkSections('criteria', tpl.criteria, values.criteria);
  return failed;
}

export function buildNewCardBody(form: {
  title: string;
  project: string;
  type: string;
  ownerId: string;
  status: string;
  reason: string;
  next: string;
  criteria: string;
  waitForId: string;
  flowId: string;
  question: string;
  recommendation: string;
  options: string;
  impact: string;
  deciderId: string;
  afterNext: string;
  templateId?: string;
  requestId: string;
  messageIds?: string[];
  parent?: string;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    title: form.title.trim(),
    project: form.project.trim(),
    type: form.type.trim() || '工作',
    reason: form.reason.trim(),
    next: form.next.trim(),
    criteria: form.criteria.trim(),
    requestId: form.requestId,
  };
  if (form.ownerId.trim()) body.ownerId = form.ownerId.trim();
  if (form.type === '工作' && form.status.trim()) body.status = form.status.trim();
  if (form.type === NOTE_TYPE) body.status = '進行中';
  if (form.type !== '決策' && form.waitForId.trim()) body.waitForId = form.waitForId.trim();
  if (form.flowId === '_manual_') body.flowId = null;
  else if (form.flowId.trim()) body.flowId = form.flowId.trim();

  if (form.type === '決策') {
    body.question = form.question.trim() || form.title.trim();
    body.recommendation = form.recommendation.trim();
    body.options = form.options
      .split('\n')
      .map(x => x.trim())
      .filter(Boolean);
    body.impact = form.impact.trim();
    body.afterNext = form.afterNext.trim();
    if (form.deciderId.trim()) body.deciderId = form.deciderId.trim();
  }
  if (form.templateId) body.templateId = form.templateId;
  if (form.messageIds?.length) body.messageIds = form.messageIds;
  if (form.parent) body.parent = form.parent;
  return body;
}

export function shortSha(sha: string | undefined | null): string {
  return String(sha || '').slice(0, 7);
}

/** 建議的 apply 只收這幾欄；沒選負責人、等誰要送 null */
export function suggestionBody(body: Record<string, unknown>): Record<string, unknown> {
  const { title, reason, next, criteria, type, project, ownerId = null, waitForId = null } = body;
  return { title, reason, ownerId, next, criteria, type, project, waitForId };
}
