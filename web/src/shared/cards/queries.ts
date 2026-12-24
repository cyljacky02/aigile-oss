// 卡片資料快取查詢與增量同步（TanStack Query）
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from '../api/api';
import { keys } from '../api/keys';
import {
  computeHiddenCounts,
  emptyCardsCache,
  isClosedStatus,
  keepNewerOrder,
  mergeCardsSnapshot,
  mergeIncrementalCards,
  pickNewerSince,
  putCardInRecord,
} from './logic';
import type { Card, CardListCounts, CardListResponse, CardsCacheState, Suggestion } from './types';

async function loadCardPages(
  query: string,
  options: { counts?: boolean; initialSince?: string | null; cap?: number } = {},
): Promise<{ items: Card[]; counts: CardListCounts | null; nextSince: string | null }> {
  const { counts = false, initialSince = null, cap = 100_000 } = options;
  const items: Card[] = [];
  let next: string | null = initialSince;
  let resCounts: CardListCounts | null = null;
  let more = true;
  let limitCap = cap;

  for (let off = 0; more && items.length < limitCap && off <= 100_000;) {
    const lim = Math.min(200, limitCap - items.length);
    if (lim <= 0) break;
    const qs = [query, `limit=${lim}`, `offset=${off}`, !off && counts ? 'counts=1' : '']
      .filter(Boolean)
      .join('&');
    const data = await api<CardListResponse>(`/api/cards?${qs}`);
    if (!off && data.counts) {
      resCounts = data.counts;
      if (counts && data.counts.boardLimit) {
        limitCap = Math.min(limitCap, data.counts.boardLimit);
      }
    }
    items.push(...data.items);
    off += lim;
    more = !!data.hasMore && data.items.length > 0;
    next = pickNewerSince(next, data.nextSince);
  }
  if (items.length > limitCap) items.length = limitCap;
  return { items, counts: resCounts, nextSince: next };
}

let snapshotGen = 0;

/** 整包讀取（未結案優先＋剩餘名額補最近已完成），寫入 TanStack Query 快取 */
export async function loadCardsSnapshot(
  queryClient: QueryClient,
  boardLimit = 200,
): Promise<CardsCacheState> {
  const gen = ++snapshotGen;
  const open = await loadCardPages('status=open&order=board', { counts: true, cap: boardLimit });
  if (gen !== snapshotGen) {
    return queryClient.getQueryData<CardsCacheState>(keys.cards()) ?? emptyCardsCache();
  }

  const cap = open.counts?.boardLimit ?? boardLimit;
  const openList = open.items.slice(0, cap);
  const rem = Math.max(0, cap - openList.length);
  // 做完還沒驗收的已經跟「等確認」一起載入，已完成那批會再讀到，名額要另外算
  const loaded = new Set(openList.map(c => c.cardId));
  const review = openList.filter(c => isClosedStatus(c.status)).length;
  const done =
    rem > 0
      ? await loadCardPages(`status=${encodeURIComponent('已完成')}`, { cap: rem + review })
      : { items: [], counts: null, nextSince: null };
  if (gen !== snapshotGen) {
    return queryClient.getQueryData<CardsCacheState>(keys.cards()) ?? emptyCardsCache();
  }

  const prev = queryClient.getQueryData<CardsCacheState>(keys.cards()) ?? emptyCardsCache();
  const byId = mergeCardsSnapshot(prev.byId, [
    ...openList,
    ...done.items.filter(c => !loaded.has(c.cardId)).slice(0, rem),
  ]);
  const { hidden, countedIds, byColumn } = computeHiddenCounts(byId, open.counts);
  const openCount = open.counts?.open ?? openList.length;

  const next: CardsCacheState = {
    byId,
    since: pickNewerSince(open.nextSince, done.nextSince),
    loaded: true,
    lastSync: Date.now(),
    boardCap: cap,
    openCount,
    openHidden: Math.max(0, openCount - (openList.length - review)),
    doneSkipped: rem === 0,
    hidden,
    countedIds,
    byColumn,
    archived: {
      count: open.counts?.archived ?? 0,
      loaded: 0,
      hasMore: false,
      fetched: false,
    },
  };
  queryClient.setQueryData(keys.cards(), next);
  return next;
}

/** 增量同步（since= 讀到底），比對版本後以 setQueryData 併入，不整批重抓 */
export async function syncCardsIncremental(
  queryClient: QueryClient,
  options: { openCardId?: string | null } = {},
): Promise<{ changedIds: string[] }> {
  const current = queryClient.getQueryData<CardsCacheState>(keys.cards());
  if (!current?.loaded) return { changedIds: [] };

  const since = current.since ?? '';
  const data = await loadCardPages(`since=${encodeURIComponent(since)}`, {
    initialSince: current.since,
  });

  const latest = queryClient.getQueryData<CardsCacheState>(keys.cards()) ?? current;
  const merged = mergeIncrementalCards(latest, data.items, data.nextSince, Date.now());
  queryClient.setQueryData(keys.cards(), merged.next);

  // 有卡被封存或影響到未載入張數時，只查 1 筆帶 counts=1 重算張數
  if (merged.archMoved || merged.hiddenMoved) await refreshCardCounts(queryClient);

  // 若目前開著的卡片抽屜在變動清單內，使詳情查詢失效重抓
  if (options.openCardId && merged.changedIds.includes(options.openCardId)) {
    void queryClient.invalidateQueries({ queryKey: keys.cardDetail(options.openCardId) });
  }

  return { changedIds: merged.changedIds };
}

/** 清單讀到的卡併入快取（版本較舊不覆寫）。不寫詳情查詢：清單沒有詳情的欄位 */
export function putListCards(queryClient: QueryClient, items: Card[]) {
  queryClient.setQueryData<CardsCacheState>(keys.cards(), prev => {
    if (!prev) return prev;
    const byId = items.reduce((map, card) => putCardInRecord(map, card, { keepLinks: true }), prev.byId);
    return byId === prev.byId ? prev : { ...prev, byId };
  });
}

/** 只回幾個欄位的寫入（排順序、換自訂欄）：併進原本那張，其他欄位照舊 */
export function patchListCard(queryClient: QueryClient, patch: Pick<Card, 'cardId'> & Partial<Card>) {
  queryClient.setQueryData<CardsCacheState>(keys.cards(), prev => {
    const card = prev?.byId[patch.cardId];
    return prev && card
      ? { ...prev, byId: { ...prev.byId, [card.cardId]: keepNewerOrder(card, { ...card, ...patch }) } }
      : prev;
  });
}

/** 重問「已封存幾張、各欄還有幾張沒載入」（舊版 refreshArchivedCount）。失敗留舊數字 */
export async function refreshCardCounts(queryClient: QueryClient) {
  try {
    const c = await api<CardListResponse>('/api/cards?limit=1&counts=1');
    queryClient.setQueryData<CardsCacheState>(keys.cards(), cur => {
      if (!cur) return cur;
      const { hidden, countedIds, byColumn } = computeHiddenCounts(cur.byId, c.counts);
      const archived = { ...cur.archived, count: c.counts?.archived ?? cur.archived.count };
      return { ...cur, hidden, countedIds, byColumn, archived };
    });
  } catch {
    // 重算張數失敗不影響卡片本身
  }
}

/** 已封存不預先載入：打開時一次 50 張（舊版 loadArchived） */
export async function loadArchivedCards(queryClient: QueryClient, more = false) {
  const current = queryClient.getQueryData<CardsCacheState>(keys.cards());
  const offset = more ? (current?.archived.loaded ?? 0) : 0;
  const data = await api<CardListResponse>(
    `/api/cards?status=${encodeURIComponent('已封存')}&limit=50&offset=${offset}`,
  );
  putListCards(queryClient, data.items);
  queryClient.setQueryData<CardsCacheState>(keys.cards(), cur => {
    if (!cur) return cur;
    const loaded = offset + data.items.length;
    return { ...cur, archived: { ...cur.archived, loaded, hasMore: !!data.hasMore, fetched: true } };
  });
}

/** 「等確認」沒載進來的卡補載：從頭讀到要的張數（驗過的會離開這一欄，用 offset 往後接會漏） */
export async function loadReviewCards(queryClient: QueryClient, project: string, want: number) {
  const query = `column=${encodeURIComponent('待確認')}&project=${encodeURIComponent(project)}&order=board`;
  const gen = snapshotGen;
  const data = await loadCardPages(query, { cap: want });
  if (gen !== snapshotGen) return; // 途中整包重讀過，那邊會再補
  putListCards(queryClient, data.items);
  await refreshCardCounts(queryClient);
}

/** 寫入單張卡片到快取（版本較舊不覆寫） */
export function upsertCardInCache(
  queryClient: QueryClient,
  card: Card,
  options: { keepLinks?: boolean } = {},
) {
  queryClient.setQueryData<CardsCacheState>(keys.cards(), prev => {
    const base = prev ?? emptyCardsCache();
    const byId = putCardInRecord(base.byId, card, options);
    if (byId === base.byId) return base;
    return { ...base, byId };
  });
  queryClient.setQueryData<Card>(keys.cardDetail(card.cardId), prev => {
    if (prev && prev.version > card.version) return prev;
    return card;
  });
}

export function useCardsCache(boardLimit = 200) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: keys.cards(),
    queryFn: () => loadCardsSnapshot(queryClient, boardLimit),
    staleTime: Infinity, // 由 shared/live 走 since= 增量同步維護，不自動整包重抓
  });
}

export function useCard(cardId: string | null | undefined): Card | undefined {
  const { data } = useCardsCache();
  return cardId ? data?.byId[cardId] : undefined;
}

export function useSuggestions(enabled = true) {
  return useQuery({
    queryKey: keys.suggestions(),
    queryFn: async () => (await api<{ items: Suggestion[] }>('/api/suggestions?state=pending')).items,
    enabled,
    staleTime: 30_000,
  });
}
