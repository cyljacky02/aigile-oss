// 即時更新引擎：SSE /api/live ＋ 游標增量輪詢 ＋ TanStack Query 快取寫入
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../api/api';
import { keys } from '../api/keys';
import { refreshProjects } from '../api/queries';
import { afterFirstLoad } from '../api/query-client';
import { grantAsks } from '../auth-reply/logic';
import { workspaceHeaders } from '../auth/store';
import { syncCardsIncremental } from '../cards/queries';
import type { CardsCacheState } from '../cards/types';
import {
  CATCHUP_STUCK_MS,
  POLL_FOREGROUND_MS,
  PULL_SOON_MS,
  SSE_COALESCE_MS,
  SSE_RETRY_AFTER_CLOSE_MS,
  SSE_RETRY_AFTER_ERROR_MS,
  isMessageStructureEvent,
  mergeMessages,
  nextConnBanner,
  nextPollDelay,
  parseSseBuffer,
  shouldPollTeam,
  shouldSlowPoll,
  shouldSyncCards,
} from './logic';
import type { LiveListeners, LiveMessage, LiveStatus, MessagesCacheState } from './types';

interface MessagesPageResponse {
  items: LiveMessage[];
  nextCursor: string | null;
  hasMore?: boolean;
}

/** 網路時快時慢，多往前看一點；太多的話，開頁前的變動也會讓頁面白讀一次 */
const AGE_MARGIN_MS = 200;

export interface LiveEngineContext {
  getToken: () => string | null;
}

export class LiveEngine {
  private readonly queryClient: QueryClient;
  private readonly ctx: LiveEngineContext;
  private page = '';
  private openCardId: string | null = null;
  private readonly listeners = new Set<LiveListeners>();
  private readonly statusSubs = new Set<() => void>();

  private status: LiveStatus = { sseConnected: false, connDown: false, lastEventAt: null };
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollGen = 0;
  private lastSlowPoll = 0;
  private lastTeamPoll = 0;
  private lastInput = Date.now();
  private catching = 0;
  /** 補抓的時候又有通知：抓完再抓一次 */
  private catchAgain = false;
  private connFails = 0;
  private pullTimer: ReturnType<typeof setTimeout> | null = null;

  private sseCtl: AbortController | null = null;
  private sseRetry: ReturnType<typeof setTimeout> | null = null;
  private sseGen = 0;
  private sseKinds = new Set<string>();
  private sseCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private sseNotSupported = false;
  /** 從什麼時候起的更新可能沒收到（performance.now）：開頁，或上次斷線 */
  private unseenFrom = 0;

  private started = false;
  private cleanupWindowListeners: (() => void) | null = null;

  constructor(queryClient: QueryClient, ctx: LiveEngineContext) {
    this.queryClient = queryClient;
    this.ctx = ctx;
  }

  setPageContext(next: { page?: string; openCardId?: string | null }) {
    if (next.page !== undefined) this.page = next.page;
    if (next.openCardId !== undefined) this.openCardId = next.openCardId;
  }

  getStatus = (): LiveStatus => this.status;

  subscribeStatus = (fn: () => void): (() => void) => {
    this.statusSubs.add(fn);
    return () => {
      this.statusSubs.delete(fn);
    };
  };

  subscribeEvents = (listener: LiveListeners): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setStatus(patch: Partial<LiveStatus>) {
    const next: LiveStatus = { ...this.status, ...patch };
    if (
      next.sseConnected === this.status.sseConnected &&
      next.connDown === this.status.connDown &&
      next.lastEventAt === this.status.lastEventAt
    ) {
      return;
    }
    this.status = next;
    this.statusSubs.forEach(fn => fn());
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.lastInput = Date.now();

    const bumpInput = () => {
      this.lastInput = Date.now();
    };
    const inputEvents = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    for (const ev of inputEvents) window.addEventListener(ev, bumpInput, { passive: true });

    const onVisibility = () => {
      if (!document.hidden && this.ctx.getToken()) {
        this.lastInput = Date.now();
        this.connectEvents(true);
      }
    };
    const onOnline = () => {
      if (this.ctx.getToken()) this.connectEvents(true);
    };
    const onPageHide = () => {
      this.stopSse();
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) this.ensureSse();
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);

    this.cleanupWindowListeners = () => {
      for (const ev of inputEvents) window.removeEventListener(ev, bumpInput);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };

    this.connectEvents(false);
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    this.pollGen++;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (this.pullTimer) clearTimeout(this.pullTimer);
    this.pullTimer = null;
    if (this.sseCoalesceTimer) clearTimeout(this.sseCoalesceTimer);
    this.sseCoalesceTimer = null;
    this.stopSse();
    this.cleanupWindowListeners?.();
    this.cleanupWindowListeners = null;
  }

  /** 自己做的寫入成功後立刻補抓，不等 15 秒輪詢；正在抓就等抓完再補 */
  pullSoon = () => {
    if (!this.started) return;
    if (this.pullTimer) clearTimeout(this.pullTimer);
    this.pullTimer = setTimeout(() => {
      if (this.catching && Date.now() - this.catching < CATCHUP_STUCK_MS) {
        this.pullSoon();
        return;
      }
      void this.catchUp();
    }, PULL_SOON_MS);
  };

  /** 手動觸發立即輪詢（例：重連或切回前景） */
  connectEvents(immediate = false) {
    if (!this.started) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.ensureSse();
    const gen = ++this.pollGen;

    const tick = async () => {
      if (!this.ctx.getToken() || gen !== this.pollGen) return;
      let ok = true;
      try {
        ok = await this.catchUp();
        const now = Date.now();
        const hidden = document.hidden;

        if (shouldSlowPoll({ hidden, now, lastSlowPoll: this.lastSlowPoll, lastInput: this.lastInput })) {
          this.lastSlowPoll = now;
          // 沒有即時通道、或斷線時漏掉的專案與成員異動，靠這裡補上
          void refreshProjects(this.queryClient);
          void this.queryClient.invalidateQueries({ queryKey: keys.notifications() });
          if (!this.status.sseConnected && this.page === 'messages') {
            this.listeners.forEach(l => l.onMessageDelete?.({ kind: 'messages_restored' }));
          }
        }

        const cardsCache = this.queryClient.getQueryData<CardsCacheState>(keys.cards());
        if (
          shouldSyncCards({
            hidden,
            loaded: !!cardsCache?.loaded,
            now,
            lastSync: cardsCache?.lastSync ?? 0,
            onWorkPage: this.page === 'work',
          })
        ) {
          void this.syncCardsNow();
        }

        if (shouldPollTeam({ hidden, now, lastTeamPoll: this.lastTeamPoll })) {
          this.lastTeamPoll = now;
          void this.queryClient.invalidateQueries({ queryKey: keys.team() });
        }
      } catch {
        // 單輪例外不中斷排程
      } finally {
        if (gen === this.pollGen) {
          const delay = nextPollDelay({ ok, hidden: document.hidden, sseOn: this.status.sseConnected });
          this.pollTimer = setTimeout(() => void tick(), delay);
        }
      }
    };

    this.pollTimer = setTimeout(() => void tick(), immediate ? 0 : POLL_FOREGROUND_MS);
  }

  /** 有人回覆請示：重讀那則請示的同意進度（舊版 refreshApprovals），不然「不算」的提示要重新整理才看得到 */
  private async refreshApprovals(incoming: LiveMessage[]) {
    const cached = this.queryClient.getQueryData<MessagesCacheState>(keys.messages())?.items ?? [];
    const ids = new Set<string>();
    for (const m of incoming) {
      const replyTo = m.replyToMessageId as string | undefined;
      const parent = replyTo ? cached.find(x => x.messageId === replyTo) : undefined;
      if (!parent || m.author?.memberType === 'ai') continue;
      if (parent.approvals || grantAsks(parent.text).length) ids.add(parent.messageId);
    }
    for (const id of ids) {
      try {
        const fresh = await api<LiveMessage>(`/api/messages/${encodeURIComponent(id)}`);
        this.queryClient.setQueryData<MessagesCacheState>(
          keys.messages(),
          prev =>
            prev && {
              ...prev,
              items: prev.items.map(x => (x.messageId === id ? { ...x, approvals: fresh.approvals } : x)),
            },
        );
      } catch {
        // 讀不到就等下次整批重抓
      }
    }
  }

  /** 增量補抓訊息（最多 5 頁），以 setQueryData 寫入 Query 快取 */
  async catchUp(): Promise<boolean> {
    const token = this.ctx.getToken();
    const cached = this.queryClient.getQueryData<MessagesCacheState>(keys.messages());
    const cursor = cached?.nextCursor;
    if (!token) return true;
    if (!cursor) {
      this.afterLoad(keys.messages(), () => void this.catchUp());
      return true;
    }
    if (this.catching && Date.now() - this.catching < CATCHUP_STUCK_MS) {
      this.catchAgain = true;
      return true;
    }

    const mine = (this.catching = Date.now());
    this.catchAgain = false;
    let nextCursor = cursor;
    let openCardMentioned = false;
    const openCardId = this.openCardId;

    try {
      for (let i = 0; i < 5; i++) {
        const d = await api<MessagesPageResponse>(
          `/api/messages?limit=100&after=${encodeURIComponent(nextCursor)}`,
          { timeoutMs: 8_000 },
        );
        if (d.items.length) {
          this.queryClient.setQueryData<MessagesCacheState>(keys.messages(), prev =>
            mergeMessages(prev, d.items, d.nextCursor, Date.now()),
          );
          this.listeners.forEach(l => l.onNewMessages?.(d.items));
          void this.refreshApprovals(d.items);
          if (openCardId && d.items.some(m => String(m.text || '').includes(openCardId))) {
            openCardMentioned = true;
          }
        } else if (d.nextCursor && d.nextCursor !== nextCursor) {
          this.queryClient.setQueryData<MessagesCacheState>(keys.messages(), prev =>
            mergeMessages(prev, [], d.nextCursor, Date.now()),
          );
        }
        nextCursor = d.nextCursor ?? nextCursor;
        if (!d.hasMore) break;
      }

      if (openCardMentioned) void this.syncCardsNow();
      const banner = nextConnBanner(this.connFails, true);
      this.connFails = banner.fails;
      this.setStatus({ connDown: banner.down });
      return true;
    } catch {
      const banner = nextConnBanner(this.connFails, false);
      this.connFails = banner.fails;
      this.setStatus({ connDown: banner.down });
      return false;
    } finally {
      if (this.catching === mine) {
        this.catching = 0;
        // 失敗的話等下一次輪詢，不要一直試
        if (this.catchAgain && !this.connFails) void this.catchUp();
      }
    }
  }

  private readonly waiting = new Set<string>();
  /** 清單第一次還在讀：讀完再做，正在讀的那份可能是舊的。同一份清單只排一次 */
  private afterLoad(queryKey: readonly unknown[], work: () => void) {
    const name = JSON.stringify(queryKey);
    if (this.waiting.has(name)) return;
    const query = this.queryClient.getQueryCache().find({ queryKey });
    const isWaiting = afterFirstLoad(query, isLoaded => {
      this.waiting.delete(name);
      if (isLoaded && this.started) work();
    });
    if (isWaiting) this.waiting.add(name);
  }

  private async syncCardsNow() {
    try {
      await syncCardsIncremental(this.queryClient, {
        openCardId: this.openCardId,
      });
      void this.queryClient.invalidateQueries({ queryKey: keys.suggestions() });
    } catch {
      // 卡片增量同步失敗等下一輪重試
    }
  }

  private ensureSse() {
    if (this.sseNotSupported || this.sseCtl || this.sseRetry || !this.ctx.getToken()) return;
    void this.connectSse();
  }

  private stopSse() {
    this.sseGen++;
    if (this.sseRetry) clearTimeout(this.sseRetry);
    this.sseRetry = null;
    this.sseCtl?.abort();
    this.sseCtl = null;
    if (this.status.sseConnected) this.unseenFrom = performance.now();
    this.setStatus({ sseConnected: false });
  }

  private sseDown(gen: number, retryMs: number) {
    if (gen !== this.sseGen) return;
    if (this.status.sseConnected) this.unseenFrom = performance.now();
    this.sseCtl = null;
    this.setStatus({ sseConnected: false });
    if (retryMs > 0 && this.started) {
      this.sseRetry = setTimeout(() => {
        this.sseRetry = null;
        void this.connectSse();
      }, retryMs);
    }
  }

  private async connectSse() {
    if (this.sseRetry) {
      clearTimeout(this.sseRetry);
      this.sseRetry = null;
    }
    this.sseCtl?.abort();
    const token = this.ctx.getToken();
    if (!token || !this.started) return;

    const gen = ++this.sseGen;
    const ctl = (this.sseCtl = new AbortController());
    let response: Response;
    try {
      // 請伺服器看看這段時間有沒有新的，有就馬上推
      const age = Math.ceil(performance.now() - this.unseenFrom) + AGE_MARGIN_MS;
      response = await fetch('/api/live', {
        headers: { ...workspaceHeaders(), Authorization: `Bearer ${token}`, 'X-Aigile-Age': String(age) },
        signal: ctl.signal,
      });
    } catch {
      this.sseDown(gen, SSE_RETRY_AFTER_ERROR_MS);
      return;
    }

    if (response.status === 404) {
      // LIVE=0 的站沒有 /api/live，不再重試
      this.sseNotSupported = true;
      this.sseCtl = null;
      this.setStatus({ sseConnected: false });
      return;
    }
    if (!response.ok || !response.body) {
      this.sseDown(gen, response.status === 401 ? 0 : SSE_RETRY_AFTER_ERROR_MS);
      return;
    }

    this.setStatus({ sseConnected: true });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parsed = parseSseBuffer(buf);
        buf = parsed.rest;
        for (const ev of parsed.events) this.handleSseEvent(ev.kind, ev.raw);
      }
    } catch {
      // 斷線或中止走下方重連
    }
    this.sseDown(gen, SSE_RETRY_AFTER_CLOSE_MS);
  }

  private handleSseEvent(kind: string, raw: string) {
    this.setStatus({ lastEventAt: new Date().toISOString() });

    if (kind === 'response-items') {
      void this.queryClient.invalidateQueries({ queryKey: keys.team() });
      void this.queryClient.invalidateQueries({ queryKey: keys.notifications() });
      return;
    }

    if (kind === 'project-creation-requests') {
      // 分頁的清單：可能正在讀下一頁，要先停掉再重讀，不然收不到更新（project-request-inbox 測試）
      const queryKey = keys.projectRequests();
      void this.queryClient
        .cancelQueries({ queryKey, exact: true })
        .then(() => this.queryClient.invalidateQueries({ queryKey }));
      void this.queryClient.invalidateQueries({ queryKey: keys.projectCreationPolicy() });
      this.listeners.forEach(l => l.onProjectRequestsUpdated?.());
      return;
    }

    if (kind === 'join') {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(raw || '{}') as Record<string, unknown>;
      } catch {
        // 忽略非 JSON 載荷
      }
      void this.queryClient.invalidateQueries({ queryKey: keys.joinRequests() });
      void this.queryClient.invalidateQueries({ queryKey: keys.participants() });
      void this.queryClient.invalidateQueries({ queryKey: keys.projects() });
      void this.queryClient.invalidateQueries({ queryKey: keys.notifications() });
      if (payload.status === 'approved') {
        void this.queryClient.invalidateQueries({ queryKey: keys.me(this.ctx.getToken()) });
        void this.queryClient.invalidateQueries({ queryKey: keys.messages() });
        void this.queryClient.invalidateQueries({ queryKey: keys.cards() });
      }
      this.listeners.forEach(l => l.onJoinDecided?.(payload));
      return;
    }

    if (isMessageStructureEvent(kind)) {
      let payload: { project?: string; id?: string } = {};
      try {
        payload = JSON.parse(raw || '{}') as { project?: string; id?: string };
      } catch {
        return;
      }
      this.listeners.forEach(l => l.onMessageDelete?.({ kind, project: payload.project, id: payload.id }));
      return;
    }

    // 同一陣子來的多個事件合併成一次更新（150ms）
    this.sseKinds.add(kind);
    if (this.sseCoalesceTimer) clearTimeout(this.sseCoalesceTimer);
    this.sseCoalesceTimer = setTimeout(() => {
      const kinds = this.sseKinds;
      this.sseKinds = new Set();
      if (kinds.has('projects')) void refreshProjects(this.queryClient);
      if (kinds.has('message') || kinds.has('notify')) {
        // 收件草稿、問答這類流程動作只寫事件與通知、不動卡片版本；開著的卡片詳情要自己重讀，不然停在舊畫面
        if (this.openCardId)
          void this.queryClient.invalidateQueries({ queryKey: keys.cardDetail(this.openCardId) });
        void this.catchUp();
        void this.queryClient.invalidateQueries({ queryKey: keys.notifications() });
        if (this.page === 'inbox') void this.queryClient.invalidateQueries({ queryKey: keys.team() });
      }
      if (kinds.has('dm')) {
        void this.queryClient.invalidateQueries({ queryKey: keys.notifications() });
        void this.queryClient.invalidateQueries({ queryKey: keys.dmSummary() });
      }
      if (kinds.has('card')) {
        const cards = this.queryClient.getQueryData<CardsCacheState>(keys.cards());
        if (cards?.loaded) void this.syncCardsNow();
        else {
          this.afterLoad(keys.cards(), () => void this.syncCardsNow());
          if (this.openCardId)
            void this.queryClient.invalidateQueries({ queryKey: keys.cardDetail(this.openCardId) });
        }
      }
    }, SSE_COALESCE_MS);
  }
}
