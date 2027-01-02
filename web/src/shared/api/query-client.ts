import {
  QueryClient,
  type InvalidateOptions,
  type InvalidateQueryFilters,
  type Query,
} from '@tanstack/react-query';

/** 第一次還在讀、還沒有資料 */
const isFirstLoad = (query: Query) =>
  query.state.data === undefined && query.state.fetchStatus === 'fetching' && !!query.promise;

/** 第一次讀取結束後呼叫 done，isLoaded 是有沒有讀到；不是第一次讀取就回 false */
export function afterFirstLoad(query: Query | undefined, done: (isLoaded: boolean) => void) {
  if (!query || !isFirstLoad(query)) return false;
  // 等它把結果放進快取（下一輪事件迴圈）才做
  query.promise!.then(
    () => setTimeout(() => done(true)),
    () => done(false),
  );
  return true;
}

/**
 * 正在第一次讀取時收到「資料變了」，讀完要再讀一次：正在讀的那份可能是舊的。
 * 套件自己的 invalidateQueries 這時只會沿用正在讀的那份，通知就不見了
 */
export class AppQueryClient extends QueryClient {
  /** 已經排好再讀的。很多通知一起來也只多讀一次 */
  private readonly rereads = new WeakSet<Query>();

  override invalidateQueries<Key extends readonly unknown[] = readonly unknown[]>(
    filters?: InvalidateQueryFilters<Key>,
    options?: InvalidateOptions,
  ): Promise<void> {
    for (const query of this.getQueryCache().findAll(filters as InvalidateQueryFilters)) {
      if (this.rereads.has(query)) continue;
      const isWaiting = afterFirstLoad(query, isLoaded => {
        this.rereads.delete(query);
        // 讀不到就等下一次輪詢，不要一直試
        if (isLoaded) void super.invalidateQueries({ queryKey: query.queryKey, exact: true });
      });
      if (isWaiting) this.rereads.add(query);
    }
    return super.invalidateQueries(filters, options);
  }
}
