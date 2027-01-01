// 工作頁純函式（舊版 colOf／matchWork／countHidden 之後的計算）。卡片落在哪一欄沿用 shared/cards
import { NOTE_TYPE, cardColumn, isClosedStatus } from '../../../shared/cards/logic.ts';
import type { Card, CardsCacheState } from '../../../shared/cards/types.ts';

export const COLUMNS = ['待處理', '進行中', '受阻', '待確認', '已完成'];
export const WORK_TYPES = ['工作', '決策'];
export const NONE_OWNER = 'none';
export const DAY_MS = 86_400_000;

/** 欄位／狀態顯示名稱 [中, 英] */
export const STATUS_NAMES: Record<string, [string, string]> = {
  待整理: ['待處理', 'To do'],
  待處理: ['待處理', 'To do'],
  進行中: ['進行中', 'In progress'],
  受阻: ['卡住', 'Blocked'],
  待確認: ['等確認', 'In review'],
  已完成: ['已完成', 'Done'],
  已封存: ['已封存', 'Archived'],
};

export const typeOf = (c: Pick<Card, 'type'>) => (c.type === '阻塞' ? '工作' : c.type);
export const isClosedColumn = (c: Card) => isClosedStatus(cardColumn(c));

export interface WorkFilters {
  q: string;
  parent: string;
  owners: string[];
  types: string[];
  sts: string[];
  time: string;
  dateFrom: string;
  dateTo: string;
}
export const EMPTY_FILTERS: WorkFilters = {
  q: '',
  parent: '',
  owners: [],
  types: [],
  sts: [],
  time: '',
  dateFrom: '',
  dateTo: '',
};
export const filtersOn = (f: WorkFilters) =>
  !!(f.q || f.parent || f.owners.length || f.types.length || f.sts.length || f.time);

export function activityAt(c: Card) {
  const times = [
    c.lastActivityAt,
    c.updatedAt,
    c.staleHint?.latestMessageAt,
    c.claim?.at,
    c.report?.at,
    c.done?.at,
    c.verified?.at,
    c.decision?.at,
  ];
  return (
    times
      .filter((x): x is string => !!x)
      .sort()
      .at(-1) ||
    c.createdAt ||
    ''
  );
}

export function parseYmd(text: string | null | undefined) {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(String(text || '').trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  const real = date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d;
  return real ? `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null;
}

function timeBounds(time: string, dateFrom: string, dateTo: string, now: Date) {
  const daysBack = (n: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - n).getTime();
  if (time === 'today') return { from: daysBack(0), to: Infinity };
  if (time === '3d') return { from: daysBack(2), to: Infinity };
  if (time === '7d') return { from: daysBack(6), to: Infinity };
  if (time !== 'custom') return null;
  const f = parseYmd(dateFrom);
  const t = parseYmd(dateTo);
  if (!f && !t) return null;
  const at = (ymd: string, ...clock: [number, number, number, number]) => {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(y!, m! - 1, d, ...clock).getTime();
  };
  return { from: f ? at(f, 0, 0, 0, 0) : -Infinity, to: t ? at(t, 23, 59, 59, 999) : Infinity };
}

export function matchTime(c: Card, time: string, f: WorkFilters, now = new Date()) {
  const iso = activityAt(c);
  if (time === 'stale3d') return Date.parse(iso) < now.getTime() - 3 * DAY_MS;
  const bounds = timeBounds(time, f.dateFrom, f.dateTo, now);
  if (!bounds) return true;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= bounds.from && ms <= bounds.to;
}

export type FilterColumn = 'owner' | 'status' | 'type' | 'time';
/** 同一欄「或」、不同欄「且」。skip＝算某一欄每個選項有幾張時，不看那一欄自己 */
export function matchFilters(c: Card, f: WorkFilters, showArchived: boolean, skip?: FilterColumn) {
  const q = f.q.trim().toLowerCase();
  const owner = c.owner?.participantId || NONE_OWNER;
  return (
    (skip === 'owner' || !f.owners.length || f.owners.includes(owner)) &&
    (skip === 'status' ||
      !f.sts.length ||
      f.sts.includes(cardColumn(c)) ||
      (c.status === '已封存' && showArchived)) &&
    (skip === 'type' || !f.types.length || f.types.includes(typeOf(c))) &&
    (!q || [c.title, c.next, c.cardId, c.legacyId].some(v => (v || '').toLowerCase().includes(q))) &&
    (skip === 'time' || matchTime(c, f.time, f))
  );
}

/** 這個專案、符合篩選的卡，最近有動靜的在前 */
export function visibleCards(cards: Card[], project: string, f: WorkFilters, showArchived: boolean) {
  return cards
    .filter(
      c =>
        c.project === project &&
        (!f.parent || c.parent?.cardId === f.parent) &&
        matchFilters(c, f, showArchived),
    )
    .sort((a, b) => activityAt(b).localeCompare(activityAt(a)));
}

/** 上限內沒載進來的張數；有搜尋或篩選時只算載進來的 */
export const hiddenIn = (cache: CardsCacheState, project: string, column: string, f: WorkFilters) =>
  filtersOn(f) ? 0 : (cache.hidden[project]?.[column] ?? 0);

/** 標題旁的未完成張數；被上限截掉時回伺服器的總數 */
export function openCounts(cache: CardsCacheState, project: string, shown: Card[], f: WorkFilters) {
  const loaded = shown.filter(c => c.type !== NOTE_TYPE && !isClosedColumn(c)).length;
  const total = COLUMNS.reduce(
    (n, col) => n + (isClosedStatus(col) ? 0 : hiddenIn(cache, project, col, f)),
    loaded,
  );
  const capped = !filtersOn(f) && cache.openHidden > 0 && total > loaded;
  return { loaded, total, capped };
}

export interface ColumnSetting {
  id: number;
  name: string;
  category: string;
  color?: string;
}
export interface BoardColumn {
  key: string;
  category: string;
  name: string;
  id?: number;
  color?: string;
}

/** 專案自訂欄＋沒有自訂欄的類別（舊卡、待驗收、已封存照樣有地方放） */
export function boardColumns(configured: ColumnSetting[]): BoardColumn[] {
  const columns: BoardColumn[] = configured.map(c => ({
    ...c,
    key: c.name === c.category ? c.category : String(c.id),
  }));
  for (const category of [...COLUMNS, '已封存'])
    if (!columns.some(c => c.category === category))
      columns.push({ key: category, category, name: category });
  return columns;
}

export function columnOfCard(columns: BoardColumn[], card: Card) {
  const first = (category: string) => columns.find(c => c.category === category);
  if (card.type === NOTE_TYPE) return first('待處理') ?? first('待整理');
  const category = card.status === '待整理' && first('待整理') ? '待整理' : cardColumn(card);
  return (
    columns.find(c => c.id != null && String(c.id) === String(card.statusId) && c.category === category) ||
    first(category)
  );
}

const seqOf = (c: Card) => Number(/^C-(\d+)$/.exec(c.legacyId || '')?.[1] ?? 0);
/** 欄內由上到下：順序值大的在上面，同值時新的在上面（跟 src/cards/card-order.ts 一致） */
export const byCardOrder = (a: Card, b: Card) =>
  (b.boardOrder ?? 0) - (a.boardOrder ?? 0) || seqOf(b) - seqOf(a);

/** 要放在哪張卡旁邊；空物件＝最上面 */
export interface CardPlace {
  before?: string;
  after?: string;
}

/** 放開滑鼠：below 是放開位置下方那張（沒有就是欄尾）。位置沒變回 null */
export function placeFromDrop(ids: string[], moving: string, below: string | undefined): CardPlace | null {
  const from = ids.indexOf(moving);
  const rest = ids.filter(id => id !== moving);
  const to = below === undefined ? rest.length : rest.indexOf(below);
  if (to < 0 || from === to) return null;
  if (below !== undefined) return { before: below };
  return rest.length ? { after: rest.at(-1) } : {};
}

export type CardStep = 'top' | 'up' | 'down';
/** 選單的上移、下移、移到最上面；不能再移就回 null。篩選中看不到上面還有沒有卡，最上面一律可按 */
export function placeFromStep(
  ids: string[],
  moving: string,
  step: CardStep,
  filtered = false,
): CardPlace | null {
  const at = ids.indexOf(moving);
  if (at < 0) return null;
  if (step === 'top') return at > 0 || filtered ? {} : null;
  const next = ids[step === 'up' ? at - 1 : at + 1];
  if (!next) return null;
  return step === 'up' ? { before: next } : { after: next };
}
