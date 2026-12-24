// 卡片快取純函式：版本比較（不以舊蓋新）、移專案換號去重、增量併入、未載入張數計算
import type { Card, CardLinkSummary, CardListCounts, CardsCacheState } from './types.ts';

export const NOTE_TYPE = '人類紀錄';

const COLUMN_NAME: Record<string, string> = {
  待整理: '待處理',
  待處理: '待處理',
  進行中: '進行中',
  受阻: '卡住',
  待確認: '等確認',
  已完成: '已完成',
  已封存: '已封存',
};
/** 舊版 stName：欄位顯示名稱（中文原文，畫面再翻） */
export const columnName = (column: string) => COLUMN_NAME[column] ?? column;

export const isClosedStatus = (status: string) => status === '已完成' || status === '已封存';

/** 舊版 colOf：決定卡片落在看板哪一欄 */
export function cardColumn(card: Pick<Card, 'status' | 'verified' | 'flow' | 'type'>): string {
  if (card.status === '待整理') return '待處理';
  if (
    card.status === '已完成' &&
    !card.verified &&
    !card.flow &&
    card.type !== '決策' &&
    card.type !== NOTE_TYPE
  ) {
    return '待確認';
  }
  return card.status;
}

export function deriveLinkSum(card: Card): CardLinkSummary | null {
  if (!card.links) return card.linkSum ?? null;
  const waiting = (card.links.blockedBy ?? [])
    .filter(x => !isClosedStatus(x.status ?? ''))
    .map(x => x.cardId);
  const blocking = (card.links.blocks ?? []).map(x => x.cardId);
  const related = (card.links.related ?? []).map(x => x.cardId);
  return { waiting, blocking, related };
}

export function emptyCardsCache(): CardsCacheState {
  return {
    byId: {},
    since: null,
    loaded: false,
    lastSync: 0,
    boardCap: 200,
    openCount: 0,
    openHidden: 0,
    doneSkipped: false,
    hidden: {},
    countedIds: [],
    byColumn: null,
    archived: { count: 0, loaded: 0, hasMore: false, fetched: false },
  };
}

/** 排序不換 version：晚到的舊回應帶的是舊順序，留住比較新的那次排序 */
export function keepNewerOrder(prev: Card | undefined, next: Card): Card {
  if (!prev?.boardMovedAt || prev.boardMovedAt <= (next.boardMovedAt ?? '')) return next;
  return { ...next, boardOrder: prev.boardOrder, boardMovedAt: prev.boardMovedAt };
}

/**
 * 將單張卡片寫入快取表：
 * - 比對 version，晚到的舊資料不蓋掉較新的資料
 * - 若有 legacyId（移專案換號），移除舊卡號那筆避免重複
 * - keepLinks=true 且回應沒帶 links 時，未結案卡沿用原本 linkSum
 */
export function putCardInRecord(
  prevMap: Record<string, Card>,
  incoming: Card,
  options: { keepLinks?: boolean } = {},
): Record<string, Card> {
  const prev = prevMap[incoming.cardId];
  if (prev && prev.version > incoming.version) return prevMap;

  incoming = keepNewerOrder(prev, incoming);
  let nextCard = incoming;
  if (incoming.links) {
    nextCard = { ...incoming, linkSum: deriveLinkSum(incoming) };
  } else if (options.keepLinks && prev?.linkSum && !isClosedStatus(incoming.status)) {
    nextCard = { ...incoming, linkSum: prev.linkSum };
  }

  const nextMap: Record<string, Card> = { ...prevMap };
  if (nextCard.legacyId) {
    for (const [k, existing] of Object.entries(nextMap)) {
      if (k !== nextCard.cardId && existing.legacyId === nextCard.legacyId) {
        delete nextMap[k];
      }
    }
  }
  nextMap[nextCard.cardId] = nextCard;
  return nextMap;
}

/** 整包重讀合併：讀取途中本機改過的卡若版本較高，保留較新的 */
export function mergeCardsSnapshot(prevMap: Record<string, Card>, incoming: Card[]): Record<string, Card> {
  const nextMap: Record<string, Card> = {};
  for (const card of incoming) {
    if (!nextMap[card.cardId]) nextMap[card.cardId] = card;
  }
  for (const [id, cur] of Object.entries(prevMap)) {
    const fresh = nextMap[id];
    if (fresh) nextMap[id] = cur.version > fresh.version ? cur : keepNewerOrder(cur, fresh);
  }
  return nextMap;
}

export function pickNewerSince(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return b > a ? b : a;
}

/** 計算各專案各欄還有幾張卡未載入看板（伺服器的 counts.byColumn 減去已載入張數） */
export function computeHiddenCounts(
  byId: Record<string, Card>,
  counts: CardListCounts | null | undefined,
): {
  hidden: Record<string, Record<string, number>>;
  countedIds: string[];
  byColumn: Record<string, Record<string, number>> | null;
} {
  const hidden: Record<string, Record<string, number>> = {};
  const cards = Object.values(byId);
  const countedIds = Object.keys(byId);
  const byColumn = counts?.byColumn ?? null;

  for (const [project, cols] of Object.entries(byColumn ?? {})) {
    for (const [col, total] of Object.entries(cols)) {
      const loaded = cards.filter(
        c => c.project === project && c.type !== NOTE_TYPE && cardColumn(c) === col,
      ).length;
      const more = total - loaded;
      if (more > 0) {
        if (!hidden[project]) hidden[project] = {};
        hidden[project][col] = more;
      }
    }
  }
  return { hidden, countedIds, byColumn };
}

export interface IncrementalMergeResult {
  next: CardsCacheState;
  changedIds: string[];
  archMoved: boolean;
  hiddenMoved: boolean;
}

/** 套用 since= 增量同步批次，版本較舊不覆寫，游標單調前進 */
export function mergeIncrementalCards(
  prev: CardsCacheState,
  incoming: Card[],
  nextSince: string | null | undefined,
  now = Date.now(),
): IncrementalMergeResult {
  if (!incoming.length) {
    return {
      next: { ...prev, lastSync: now, since: pickNewerSince(prev.since, nextSince) },
      changedIds: [],
      archMoved: false,
      hiddenMoved: false,
    };
  }

  const counted = new Set(prev.countedIds);
  const hasHidden = Object.keys(prev.hidden).length > 0;
  let archMoved = false;
  let hiddenMoved = false;
  let byId = prev.byId;
  const changedIds: string[] = [];

  for (const card of incoming) {
    const existing = byId[card.cardId];
    if (card.status === '已封存' || existing?.status === '已封存') archMoved = true;
    if (hasHidden && !counted.has(card.cardId)) hiddenMoved = true;
    if (!(existing && existing.version > card.version)) {
      byId = putCardInRecord(byId, card);
      changedIds.push(card.cardId);
    }
  }

  return {
    next: {
      ...prev,
      byId,
      since: pickNewerSince(prev.since, nextSince),
      lastSync: now,
    },
    changedIds,
    archMoved,
    hiddenMoved,
  };
}

type DoneFields = Pick<Card, 'status' | 'verified' | 'flow' | 'done'>;
/** 做完、還沒有人驗收的卡 */
export const doneWaiting = (card: DoneFields) =>
  card.status === '已完成' && !card.verified && !card.flow && !!card.done;
/** 自己做完的要別人驗 */
export const canVerifyDone = (card: DoneFields, meId: string, memberType: string) =>
  doneWaiting(card) && memberType === 'human' && card.done?.by?.participantId !== meId;
