import { FlowQaHost } from '../board/components/inbox/flow-qa-host';
import { createPortal } from 'react-dom';
import { badgeText, useTodo } from '../../shared/todo';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../../shared/api/api';
import { keys } from '../../shared/api/keys';
import { useParticipants, useProjects } from '../../shared/api/queries';
import type { Me } from '../../shared/api/types';
import { L, t } from '../../shared/i18n';
import type { MessagesCacheState } from '../../shared/live/types';
import { toast } from '../../shared/ui/toast';
import { addFiles as addAttachmentFiles, useFileDrop } from '../../shared/attachments';
import { NewCardModal } from '../card';
import { AiNowStrip } from './components/ai-now-strip';
import { COMPOSER_ATT, MsgComposer } from './components/msg-composer';
import { MsgFilterButton, MsgFilterDrawer, type MsgTimeRange } from './components/msg-filter-bar';
import './messages.css';
import { useCardsCache } from '../../shared/cards';
import { cardRefsIn, decidingMe } from '../../shared/todo';
import { FlowLineRow, MsgItemRow, SlimMsgRow, ThinMsgRow } from './components/msg-item';
import { useTeamStatus } from '../../shared/todo/queries';
import { filterMessages } from './logic';
import { useMessageRange } from './use-message-range';
import {
  buildMessageBlocks,
  displayMessageTag,
  isFlowLineMessage,
  isSlimMessage,
  localizedTag,
  MSG_VIEW_KEY,
  seenStorageKey,
  tOnly,
  dayTime,
} from './view-helpers';
import type { MsgItem } from './types';
import { store } from '../../shared/auth/store';
import { scrollBehavior } from '../../shared/ui/motion';

const ONLY_MINE_KEY = 'aigile-switch-only-mine';
type Scope = 'all' | 'mine' | 'related';
const storedScope = (): Scope => (store.get(ONLY_MINE_KEY) === '1' ? 'related' : 'all');

/** 清單頂端那列：預設載最近 12 小時，不足 30 則會往前補 */
const CARD_DOT: Record<string, string> = { 進行中: 'run', 受阻: 'bad', 待確認: 'ok', 已完成: 'ok' };

function windowLabel(first?: string) {
  const at = dayTime(first);
  return Date.parse(first ?? '') < Date.now() - 12 * 3600_000
    ? L(`從 ${at} 起（最近 12 小時不足 30 則，往前補）`, `Since ${at} (filled up to 30)`)
    : L(`最近 12 小時 · 從 ${at}`, `Last 12 hours · since ${at}`);
}

export function MessagesPage({
  me,
  view,
  onOpenCard,
  onReviewChanges,
}: {
  me: Me;
  view: string;
  onOpenCard: (cardId: string, stepId?: string) => void;
  /** 比較畫面在卡片區，由外層打開 */
  onReviewChanges?: (cardId: string) => void;
}) {
  const qc = useQueryClient();
  const { hash } = useLocation();
  const messageId = /^#msg-([\w-]+)$/.exec(hash)?.[1];
  const partQ = useParticipants();
  const projQ = useProjects();

  // 只顯示與我相關記在這台裝置（個人設定的開關也寫同一個值）
  const [scope, setScopeState] = useState<Scope>(storedScope);
  const setScope = (next: Scope) => {
    store.set(ONLY_MINE_KEY, next === 'related' ? '1' : '0');
    setScopeState(next);
  };
  useEffect(() => {
    const sync = () => setScopeState(storedScope());
    window.addEventListener('aigile:only-mine', sync);
    return () => window.removeEventListener('aigile:only-mine', sync);
  }, []);
  const [member, setMember] = useState('');
  const [tag, setTag] = useState('');
  const [qText, setQText] = useState('');
  const [replyTo, setReplyTo] = useState<(MsgItem & { replyCardId?: string }) | null>(null);
  const [newCardFromMsg, setNewCardFromMsg] = useState<MsgItem | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [viewMode, setViewMode] = useState<'slim' | 'full'>(() => {
    const saved = localStorage.getItem(MSG_VIEW_KEY);
    if (saved === 'slim' || saved === 'full') return saved;
    return window.matchMedia('(max-width: 767px)').matches ? 'slim' : 'full';
  });
  const slim = viewMode === 'slim';
  const [expandedCheckins, setExpandedCheckins] = useState<Set<string>>(() => new Set());
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [expandedFlowGroups, setExpandedFlowGroups] = useState<Set<string>>(() => new Set());
  const [expandedMsgs, setExpandedMsgs] = useState<Set<string>>(() => new Set());
  const [seenSeq] = useState<number>(() => Number(localStorage.getItem(seenStorageKey(view))) || 0);
  const listRef = useRef<HTMLDivElement>(null);
  const listDrop = useFileDrop(files => addAttachmentFiles(COMPOSER_ATT, files));
  // 原本就在底部才跟著新訊息捲
  const stick = useRef(true);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const prevLastSeq = useRef(0);
  const [newInfo, setNewInfo] = useState({ view, count: 0, mentions: 0 });
  const newCount = newInfo.view === view ? newInfo.count : 0;
  const newMention = newInfo.view === view ? newInfo.mentions : 0;
  const resetNew = useCallback(() => setNewInfo({ view, count: 0, mentions: 0 }), [view]);

  function changeViewMode(next: 'slim' | 'full') {
    setViewMode(next);
    localStorage.setItem(MSG_VIEW_KEY, next);
  }

  // 點回覆引用要看的那一則（網址指定的優先權較低）
  const navigate = useNavigate();
  const [jumpId, setJumpId] = useState('');
  const wanted = jumpId || messageId;
  const team = useTeamStatus().data;
  const waitingBy = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const u of team?.unanswered ?? []) map.set(u.messageId, [...(map.get(u.messageId) ?? []), u.name]);
    return map;
  }, [team]);
  const [reachedStart, setReachedStart] = useState(false);
  // 要跳去看的那一則不能還收在精簡列或合併列裡
  const opened = (id: string) => id === wanted || expandedMsgs.has(id);
  const holdsWanted = (list: MsgItem[]) => !!wanted && list.some(m => m.messageId === wanted);

  async function jumpTo(id: string) {
    const el = document.getElementById('msg-' + id);
    if (el) {
      setJumpId(id);
      el.scrollIntoView({ block: 'center' });
      el.classList.add('flash');
      window.setTimeout(() => el.classList.remove('flash'), 1500);
      return;
    }
    try {
      await api<MsgItem>(`/api/messages/${encodeURIComponent(id)}`);
      setJumpId(id);
    } catch {
      toast(t('找不到原訊息'));
    }
  }

  const msgsQ = useQuery({
    queryKey: keys.messages(),
    queryFn: async (): Promise<MessagesCacheState> => {
      const res = await api<{ items: MsgItem[]; nextCursor: string | null }>(
        '/api/messages?limit=100&span=12&min=30',
      );
      return {
        items: res.items ?? [],
        nextCursor: res.nextCursor ?? null,
        lastMessageAt: Date.now(),
      };
    },
    staleTime: Infinity,
  });

  const allMsgs = useMemo(() => (msgsQ.data?.items ?? []) as MsgItem[], [msgsQ.data?.items]);
  const target = useQuery({
    queryKey: [...keys.messages(), 'jump', wanted],
    queryFn: () => api<{ items: MsgItem[] }>(`/api/messages/${wanted}/around?n=20`),
    enabled: !!wanted && !allMsgs.some(item => item.messageId === wanted),
  });
  // 要看的那則不在已載入的範圍：改看它前後的訊息（舊版 enterContext）
  const context = wanted && !allMsgs.some(m => m.messageId === wanted) ? target.data?.items : undefined;
  const contextAt = context?.find(m => m.messageId === wanted)?.createdAt;
  function backToLatest() {
    stick.current = true;
    setJumpId('');
    if (messageId) void navigate({ hash: '' }, { replace: true });
  }
  // 看舊訊息前後文時往後接
  async function loadNewer() {
    const last = context?.[context.length - 1];
    if (!last || loadingNewer) return;
    setLoadingNewer(true);
    try {
      const res = await api<{ items: MsgItem[] }>(`/api/messages/${last.messageId}/around?n=20`);
      qc.setQueryData<{ items: MsgItem[] }>([...keys.messages(), 'jump', wanted], old => {
        const have = new Set(old?.items.map(m => m.messageId));
        return { items: [...(old?.items ?? []), ...res.items.filter(m => !have.has(m.messageId))] };
      });
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setLoadingNewer(false);
    }
  }
  const [contextStart, setContextStart] = useState('');
  async function loadContextOlder() {
    const first = context?.[0];
    if (!first) return;
    try {
      const res = await api<{ items: MsgItem[] }>(`/api/messages/${first.messageId}/around?n=20`);
      const have = new Set(context.map(m => m.messageId));
      const at = res.items.findIndex(m => m.messageId === first.messageId);
      const older = res.items.slice(0, Math.max(at, 0)).filter(m => !have.has(m.messageId));
      if (!older.length) return setContextStart(wanted ?? '');
      qc.setQueryData<{ items: MsgItem[] }>([...keys.messages(), 'jump', wanted], old => ({
        items: [...older, ...(old?.items ?? [])],
      }));
    } catch (err) {
      toast((err as Error).message);
    }
  }
  const [aiVisible, setAiVisible] = useState(() => localStorage.getItem('aigile-ai-now') !== '0');
  const [filtersOpen, setFiltersOpen] = useState(false);
  useEffect(() => {
    if (!filtersOpen) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('.ui-sel-menu, [role="dialog"]')) return;
      e.preventDefault();
      setFiltersOpen(false);
      requestAnimationFrame(() => {
        const btn = [...document.querySelectorAll<HTMLButtonElement>('.tb-filter-btn')].find(
          b => b.getClientRects().length > 0,
        );
        btn?.focus();
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [filtersOpen]);
  const [range, setRange] = useState<MsgTimeRange>({ time: '', dateFrom: '', dateTo: '' });
  const { bounds, poolMsgs, rangeLoading, rangeError, rangeMore, retryRange } = useMessageRange(
    allMsgs,
    range,
  );
  const hasTimeFilter = !!(range.time && (range.time !== 'custom' || range.dateFrom || range.dateTo));
  const activeFilterCount = (member ? 1 : 0) + (tag ? 1 : 0) + (hasTimeFilter ? 1 : 0);
  const clearFilters = () => {
    setMember('');
    setTag('');
    setRange({ time: '', dateFrom: '', dateTo: '' });
  };
  const visibleMsgs = useMemo(() => {
    if (context) return context;
    const myAiIds = (partQ.data ?? [])
      .filter(p => p.memberType === 'ai' && p.ownerParticipantId === me.participantId)
      .map(p => p.participantId);
    return filterMessages(
      poolMsgs,
      { scope, tag, q: qText, ...range, myAiIds },
      view,
      me.participantId,
    ).filter(message => !member || message.author?.participantId === member);
  }, [context, poolMsgs, scope, tag, member, qText, range, view, me.participantId, partQ.data]);
  const markLatestSeen = useCallback(() => {
    const maxSeq = visibleMsgs.reduce((max, m) => Math.max(max, m.sequence ?? 0), 0);
    if (!maxSeq) return;
    const key = seenStorageKey(view);
    const prev = Number(localStorage.getItem(key)) || 0;
    if (maxSeq > prev) localStorage.setItem(key, String(maxSeq));
  }, [visibleMsgs, view]);

  const handleListScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    stick.current = atBottom;
    setShowJumpLatest(!atBottom && visibleMsgs.length > 0);
    if (atBottom) {
      markLatestSeen();
      resetNew();
    }
  }, [visibleMsgs.length, markLatestSeen, resetNew]);
  useEffect(() => {
    const maxSeq = allMsgs.reduce((max, m) => Math.max(max, m.sequence ?? 0), 0);
    if (!maxSeq) return;
    if (prevLastSeq.current > 0 && maxSeq > prevLastSeq.current && (!stick.current || !!context)) {
      const incoming = allMsgs.filter(
        m => (m.sequence ?? 0) > prevLastSeq.current && m.author?.participantId !== me.participantId,
      );
      if (incoming.length) {
        const mentions = incoming.filter(m =>
          (m.recipients ?? []).some(r => r.participantId === me.participantId),
        ).length;
        setNewInfo(prev => ({
          view,
          count: (prev.view === view ? prev.count : 0) + incoming.length,
          mentions: (prev.view === view ? prev.mentions : 0) + mentions,
        }));
      }
    }
    if (maxSeq > prevLastSeq.current) prevLastSeq.current = maxSeq;
  }, [allMsgs, context, me.participantId, view]);
  useEffect(() => {
    stick.current = true;
  }, [view, scope, tag, member, qText, range, slim]);
  const lastId = visibleMsgs[visibleMsgs.length - 1]?.messageId;
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && !wanted && stick.current) el.scrollTop = el.scrollHeight;
  }, [wanted, lastId, view, scope, tag, member, qText, range, slim]);
  const targetVisible = !!wanted && visibleMsgs.some(item => item.messageId === wanted);
  useEffect(() => {
    if (!targetVisible) return;
    const el = document.getElementById('msg-' + wanted);
    el?.scrollIntoView({ block: 'center' });
    el?.classList.add('flash');
    return () => el?.classList.remove('flash');
  }, [wanted, targetVisible]);
  const people = useMemo(() => partQ.data ?? [], [partQ.data]);
  const memberOptions = (['human', 'ai'] as const).flatMap(kind =>
    people
      .filter(person => person.memberType === kind)
      .map(person => ({
        value: person.participantId,
        label: person.name,
        group: kind === 'human' ? L('\u4eba', 'People') : 'AI',
      })),
  );
  const projects = projQ.data?.items ?? [];

  // 這則在講一張等我決定（或我擱著）的決策卡：回覆區改成只留言
  const cards = useCardsCache(me.boardLimit || 200).data?.byId;
  const decisionCardOf = (text = '') => {
    const byId = new Map(Object.entries(cards ?? {}));
    const codes = projects.map(p => p.code).filter((c): c is string => !!c);
    for (const id of cardRefsIn(text, byId, codes)) {
      const card = byId.get(id);
      const mine = card?.decision?.decider?.participantId === me.participantId;
      if (card && (decidingMe(card, me.participantId) || (card.decision?.deferred && mine)))
        return { cardId: card.cardId, version: card.version, deferred: !!card.decision?.deferred };
    }
    return undefined;
  };

  async function loadOlder() {
    const first = allMsgs[0];
    if (!first || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const res = await api<{ items: MsgItem[] }>(
        `/api/messages?limit=100&span=12&beforeId=${encodeURIComponent(first.messageId)}`,
      );
      const fresh = (res.items ?? []).filter(m => !allMsgs.some(x => x.messageId === m.messageId));
      if (fresh.length) {
        qc.setQueryData<MessagesCacheState>(keys.messages(), old =>
          old ? { ...old, items: [...fresh, ...old.items] } : old,
        );
      } else {
        setReachedStart(true);
        toast(L('沒有更早的訊息了', 'No older messages'));
      }
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setLoadingOlder(false);
    }
  }

  function updateCachedMessage(updated: MsgItem) {
    qc.setQueryData<MessagesCacheState>(keys.messages(), old => {
      if (!old) return old;
      const exists = old.items.some(m => m.messageId === updated.messageId);
      return {
        ...old,
        items: exists
          ? old.items.map(m => (m.messageId === updated.messageId ? updated : m))
          : [...old.items, updated],
      };
    });
  }

  const projectForNewCard = view !== 'hub' && view !== 'cross' ? view : (projects[0]?.id ?? '');

  const byId = useMemo(() => new Map(allMsgs.map(m => [m.messageId, m])), [allMsgs]);
  const blocks = useMemo(() => {
    const codes = new Set((projQ.data?.items ?? []).map(p => p.code).filter(Boolean));
    const isRef = (id: string) => /^C-\d{3,}$/.test(id) || !!cards?.[id] || codes.has(id.split('-')[0]);
    return buildMessageBlocks(visibleMsgs, byId, people, me.participantId, expandedMsgs, isRef);
  }, [visibleMsgs, byId, people, me.participantId, expandedMsgs, cards, projQ.data]);
  const seenMsgId = useMemo(() => {
    if (!seenSeq) return null;
    return visibleMsgs.find(m => (m.sequence ?? 0) > seenSeq)?.messageId ?? null;
  }, [visibleMsgs, seenSeq]);

  const seenBanner = (
    <div className="new-line seen-line" id="seen-line">
      <span>{L('以下是新訊息', 'New messages below')}</span>
    </div>
  );

  const toggleExpandedMsg = (id: string) =>
    setExpandedMsgs(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const renderMsg = (m: MsgItem, cardIdInGroup?: string) => {
    const tagName = displayMessageTag(m.text);
    const isMine = m.author?.participantId === me.participantId;
    const needMe = !isMine && !m.resolution && (m.replyFrom ?? []).includes(me.participantId);
    const isAiCheckin =
      tagName === 'AI 簽到' &&
      (people.find(p => p.participantId === m.author?.participantId)?.memberType ?? m.author?.memberType) ===
        'ai';
    const isThin =
      !m.deletedAt &&
      !opened(m.messageId) &&
      !needMe &&
      !m.file &&
      !(m.files && m.files.length) &&
      ((cardIdInGroup && tagName === '接單') || isAiCheckin);
    const isFlow = !cardIdInGroup && isFlowLineMessage(m, me.participantId, people, opened(m.messageId));
    const isSlim = !cardIdInGroup && isSlimMessage(m, me.participantId, people, slim, opened(m.messageId));

    return (
      <Fragment key={m.messageId}>
        {seenMsgId === m.messageId && seenBanner}
        {isThin ? (
          <ThinMsgRow
            msg={m}
            people={people}
            cardIdInGroup={cardIdInGroup}
            onExpand={() => toggleExpandedMsg(m.messageId)}
          />
        ) : isFlow ? (
          <FlowLineRow msg={m} people={people} onExpand={() => toggleExpandedMsg(m.messageId)} />
        ) : isSlim ? (
          <SlimMsgRow
            msg={m}
            meId={me.participantId}
            people={people}
            onExpand={() => toggleExpandedMsg(m.messageId)}
          />
        ) : (
          <MsgItemRow
            msg={m}
            meId={me.participantId}
            meType={me.memberType}
            people={people}
            replies={allMsgs.filter(r => r.replyToMessageId === m.messageId && !r.deletedAt)}
            decisionCard={decisionCardOf(m.text)}
            cardIdInGroup={cardIdInGroup}
            onReply={msg => setReplyTo(cardIdInGroup ? { ...msg, replyCardId: cardIdInGroup } : msg)}
            onOpenCard={onOpenCard}
            onReviewChanges={onReviewChanges}
            onNewCard={msg => setNewCardFromMsg(msg)}
            onMutated={updateCachedMessage}
            parent={allMsgs.find(x => x.messageId === m.replyToMessageId)}
            onJump={id => void jumpTo(id)}
            waiting={waitingBy.get(m.messageId)}
            slimMode={slim}
            onCollapse={
              !cardIdInGroup && opened(m.messageId) && isSlimMessage(m, me.participantId, people, slim, false)
                ? () => toggleExpandedMsg(m.messageId)
                : undefined
            }
          />
        )}
      </Fragment>
    );
  };

  const { items: todoItems } = useTodo(me);
  const replies = new Set(
    todoItems
      .filter(item => item.mid && (view === 'hub' || (view === 'cross' ? !item.p : item.p === view)))
      .map(item => item.mid),
  ).size;

  const topPage = document.getElementById('tb-page');
  const scopeTabs = (
    <div className="seg-scope" role="group" aria-label={L('訊息範圍', 'Message scope')}>
      <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')}>
        {L('全部', 'All')}
      </button>
      <button
        type="button"
        aria-pressed={scope === 'mine'}
        aria-label={
          replies ? L(`給我的，${replies} 則要你回`, `For me, ${replies} to reply`) : L('給我的', 'For me')
        }
        onClick={() => setScope('mine')}
      >
        {L('給我的', 'For me')}
        {!!replies && (
          <>
            {' '}
            <span className="scope-n" aria-hidden="true">
              {badgeText(replies)}
            </span>
          </>
        )}
      </button>
      <button type="button" aria-pressed={scope === 'related'} onClick={() => setScope('related')}>
        {L('與我相關', 'Related to me')}
      </button>
    </div>
  );
  const search = (
    <input
      className="flt-q msg-q"
      type="search"
      maxLength={50}
      aria-label={L('搜尋這個專案的訊息', 'Search messages in this project')}
      placeholder={L('搜尋這個專案的訊息', 'Search messages in this project')}
      value={qText}
      onChange={e => setQText(e.target.value)}
    />
  );
  const filterButton = (
    <MsgFilterButton
      open={filtersOpen}
      activeCount={activeFilterCount}
      onToggle={() => setFiltersOpen(open => !open)}
    />
  );

  return (
    <div className="messages-shell" data-testid="messages-page" style={{ minWidth: 0, maxWidth: '100%' }}>
      {topPage &&
        createPortal(
          <div className="msg-desktop-tools">
            {search}
            {scopeTabs}
            {filterButton}
          </div>,
          topPage,
        )}
      <div className="msg-filter-bar msg-mobile-tools">
        {search}
        {scopeTabs}
        {filterButton}
      </div>
      <MsgFilterDrawer
        open={filtersOpen}
        member={member}
        memberOptions={memberOptions}
        onMemberChange={setMember}
        tag={tag}
        onTagChange={setTag}
        range={range}
        hasTimeFilter={hasTimeFilter}
        onRangeChange={setRange}
        slim={slim}
        onViewModeChange={changeViewMode}
        aiVisible={aiVisible}
        onAiVisibleChange={checked => {
          setAiVisible(checked);
          localStorage.setItem('aigile-ai-now', checked ? '1' : '0');
        }}
        activeFilterCount={activeFilterCount}
        onClearFilters={clearFilters}
        onClose={() => setFiltersOpen(false)}
      />

      <AiNowStrip view={view} on={aiVisible} />

      <div className="messages-body" style={{ minWidth: 0, maxWidth: '100%', position: 'relative' }}>
        {qText.trim() && (
          <div id="msg-q-res" className="msg-q-res row wrap">
            <span>{L(`找到 ${visibleMsgs.length} 則`, `Found ${visibleMsgs.length}`)}</span>
            <button
              type="button"
              className="link small"
              data-msg-q-all
              onClick={() =>
                window.dispatchEvent(new CustomEvent('aigile:open-search', { detail: qText.trim() }))
              }
            >
              {L('改搜全站（卡片、成員）›', 'Search all (cards, members) ›')}
            </button>
          </div>
        )}
        {bounds && (rangeLoading || rangeError || rangeMore) && (
          <div className="msg-q-res row wrap" role="status">
            {rangeLoading && <span>{L('載入這段時間的訊息中…', 'Loading messages in range…')}</span>}
            {rangeError && (
              <>
                <span className="error small">{rangeError.message}</span>
                <button type="button" className="btn small" onClick={retryRange}>
                  {L('重試', 'Retry')}
                </button>
              </>
            )}
            {!rangeLoading && !rangeError && rangeMore && (
              <span>
                {L('這段時間訊息太多，請縮小日期範圍', 'Too many messages in range; narrow the dates')}
              </span>
            )}
          </div>
        )}
        <div
          ref={listRef}
          id="messages"
          className={`${slim ? 'messages messages-list stack slim-view' : 'messages messages-list stack'} ${listDrop.dropClass}`}
          style={{ minWidth: 0, maxWidth: '100%' }}
          onScroll={handleListScroll}
          aria-busy={msgsQ.isLoading || undefined}
          {...listDrop.dropProps}
        >
          {context && (
            <div className="ctx-bar" role="status">
              <span>
                {L(
                  `正在看 ${dayTime(contextAt)} 前後的訊息`,
                  `Showing messages around ${dayTime(contextAt)}`,
                )}
              </span>
              {contextStart === wanted ? (
                <span className="muted small">{L('這是最早的訊息', 'This is the first message')}</span>
              ) : (
                <button
                  type="button"
                  className="link small"
                  id="ctx-older"
                  onClick={() => void loadContextOlder()}
                >
                  {L('再往前', 'Load older')}
                </button>
              )}
              <button
                type="button"
                className="link small"
                id="ctx-latest"
                onClick={() => {
                  backToLatest();
                  resetNew();
                }}
              >
                {newCount > 0
                  ? L(`回到最新 ↓（${newCount} 則新訊息）`, `Back to latest ↓ (${newCount} new)`)
                  : L('回到最新 ↓', 'Back to latest ↓')}
              </button>
            </div>
          )}
          {!context && !bounds && allMsgs.length > 0 && reachedStart && (
            <div className="msg-start muted small">{L('這是最早的訊息', 'This is the first message')}</div>
          )}
          {!context && !bounds && allMsgs.length > 0 && !reachedStart && (
            <div>
              <button
                type="button"
                id="load-older"
                className="btn small"
                disabled={loadingOlder}
                onClick={() => void loadOlder()}
              >
                {loadingOlder
                  ? t('載入中…')
                  : L(
                      `載入更早的訊息（${dayTime(allMsgs[0]?.createdAt)} 以前）`,
                      `Load older (before ${dayTime(allMsgs[0]?.createdAt)})`,
                    )}
              </button>
            </div>
          )}

          {!context && allMsgs.length > 0 && !range.time && (
            <div className="win-divider">
              <span>
                {windowLabel(allMsgs[0]?.createdAt)}
                {L(` · ${visibleMsgs.length} 則`, ` · ${visibleMsgs.length} messages`)}
              </span>
            </div>
          )}

          {msgsQ.isLoading ? (
            <>
              <div className="skel" aria-hidden="true">
                {[0, 1, 2, 3].map(i => (
                  <div key={i} className="skel-card">
                    <i />
                    <i />
                    <i />
                  </div>
                ))}
              </div>
              <span className="sr-only" role="status">
                {L('載入訊息中…', 'Loading messages…')}
              </span>
            </>
          ) : msgsQ.isError && !allMsgs.length ? (
            <div className="empty">
              <p role="alert">{L('訊息沒載到：', "Couldn't load messages: ") + msgsQ.error.message}</p>
              <button type="button" className="btn" data-msg-reload onClick={() => void msgsQ.refetch()}>
                {L('重新載入', 'Reload')}
              </button>
            </div>
          ) : visibleMsgs.length ? (
            blocks.map(blk => {
              if (blk.kind === 'day') {
                return (
                  <div key={blk.key} className="day-div" role="separator">
                    <span>{blk.label}</span>
                  </div>
                );
              }
              if (blk.kind === 'checkin') {
                const collapsed = slim && !expandedCheckins.has(blk.key) && !holdsWanted(blk.msgs);
                if (collapsed) {
                  const names = blk.msgs.map(
                    m =>
                      people.find(p => p.participantId === m.author?.participantId)?.name ??
                      m.author?.name ??
                      '?',
                  );
                  const last = blk.msgs[blk.msgs.length - 1];
                  const hasSeen = !!seenMsgId && blk.msgs.some(m => m.messageId === seenMsgId);
                  return (
                    <Fragment key={blk.key}>
                      {hasSeen && seenBanner}
                      <button
                        type="button"
                        className="flow-line ci-line"
                        id={`ci-${blk.msgs[0].messageId}`}
                        style={{ minWidth: 0, maxWidth: '100%', overflow: 'hidden' }}
                        onClick={() =>
                          setExpandedCheckins(prev => {
                            const next = new Set(prev);
                            next.add(blk.key);
                            return next;
                          })
                        }
                      >
                        <span className="fl-icon" aria-hidden="true">
                          🤖
                        </span>
                        <span className="fl-text">
                          <b>{L(`${blk.msgs.length} 個 AI 上線`, `${blk.msgs.length} AIs online`)}</b>
                          {L('：', ': ')}
                          <span>{names.join(L('、', ', '))}</span>{' '}
                          <time dateTime={blk.msgs[0].createdAt}>{tOnly(last.createdAt)}</time>
                        </span>
                      </button>
                    </Fragment>
                  );
                }
                return <Fragment key={blk.key}>{blk.msgs.map(m => renderMsg(m))}</Fragment>;
              }
              if (blk.kind === 'cgrp') {
                const n = blk.msgs.length - 1;
                const many = slim && n > 0 && !expandedGroups.has(blk.key) && !holdsWanted(blk.msgs);
                const shown = many ? blk.msgs.slice(-1) : blk.msgs;
                const hiddenHasSeen =
                  many && !!seenMsgId && blk.msgs.slice(0, -1).some(m => m.messageId === seenMsgId);
                const card = cards?.[blk.cardId];
                const last = blk.msgs[blk.msgs.length - 1];
                const who = blk.msgs
                  .slice(0, -1)
                  .map(m => `${m.author?.name ?? '?'} ${localizedTag(displayMessageTag(m.text) || '留言')}`);
                const uniqWho = [...new Set(who)];
                const earlier = uniqWho.slice(0, 4).join(L('、', ', ')) + (uniqWho.length > 4 ? '…' : '');
                return (
                  <Fragment key={blk.key}>
                    {hiddenHasSeen && seenBanner}
                    <section className="cgrp" data-grp={blk.key} style={{ minWidth: 0, maxWidth: '100%' }}>
                      <button
                        type="button"
                        className="cg-head"
                        data-cap={blk.cardId}
                        onClick={() => onOpenCard(blk.cardId)}
                      >
                        <span
                          className={`cg-dot ${CARD_DOT[card?.status ?? ''] ?? 'todo'}`}
                          aria-hidden="true"
                        />
                        <b>{blk.cardId}</b>
                        {card?.title && <span className="cg-title">{card.title}</span>}
                        {card?.status && (
                          <span className="cg-st">
                            {card.status === '待確認' &&
                            (!card.statusName || ['待確認', '等確認'].includes(card.statusName))
                              ? L('待確認', 'In review')
                              : t(card.statusName || card.status)}
                          </span>
                        )}
                        <span className="cg-meta">
                          {L(
                            `${blk.msgs.length} 則 · ${tOnly(last.createdAt)} ›`,
                            `${blk.msgs.length} ${blk.msgs.length === 1 ? 'message' : 'messages'} · ${tOnly(last.createdAt)} ›`,
                          )}
                        </span>
                      </button>
                      {many ? (
                        <button
                          type="button"
                          className="cg-more"
                          data-grp-open={blk.key}
                          aria-expanded="false"
                          onClick={() =>
                            setExpandedGroups(prev => {
                              const next = new Set(prev);
                              next.add(blk.key);
                              return next;
                            })
                          }
                        >
                          ▸ {L(`前面 ${n} 則：`, `${n} earlier ${n === 1 ? 'message' : 'messages'}: `)}
                          <span className="cg-who">{earlier}</span>
                        </button>
                      ) : slim && n > 0 ? (
                        <button
                          type="button"
                          className="cg-more"
                          data-grp-close={blk.key}
                          aria-expanded="true"
                          onClick={() =>
                            setExpandedGroups(prev => {
                              const next = new Set(prev);
                              next.delete(blk.key);
                              return next;
                            })
                          }
                        >
                          ▾ {L(`收起前面 ${n} 則`, `Collapse ${n} earlier`)}
                        </button>
                      ) : null}
                      {shown.map(m => renderMsg(m, blk.cardId))}
                    </section>
                  </Fragment>
                );
              }
              if (blk.kind === 'flowgrp') {
                const open = expandedFlowGroups.has(blk.key) || holdsWanted(blk.msgs);
                const tags = [...new Set(blk.msgs.map(m => localizedTag(displayMessageTag(m.text))))].join(
                  L('、', ', '),
                );
                const t1 = tOnly(blk.msgs[0].createdAt);
                const t2 = tOnly(blk.msgs[blk.msgs.length - 1].createdAt);
                if (!open) {
                  const hasSeen = !!seenMsgId && blk.msgs.some(m => m.messageId === seenMsgId);
                  return (
                    <Fragment key={blk.key}>
                      {hasSeen && seenBanner}
                      <button
                        type="button"
                        className="flow-line flow-group"
                        data-flow-group={blk.key}
                        aria-expanded="false"
                        onClick={() =>
                          setExpandedFlowGroups(prev => {
                            const next = new Set(prev);
                            next.add(blk.key);
                            return next;
                          })
                        }
                      >
                        <span className="fl-icon" aria-hidden="true">
                          ⇢
                        </span>
                        <span className="fl-text">
                          {L(
                            `${blk.msgs.length} 則流程訊息（${tags}）· ${t1 === t2 ? t1 : `${t1}–${t2}`}`,
                            `${blk.msgs.length} workflow updates (${tags}) · ${t1 === t2 ? t1 : `${t1}–${t2}`}`,
                          )}
                        </span>
                        <span aria-hidden="true">▸</span>
                      </button>
                    </Fragment>
                  );
                }
                return (
                  <Fragment key={blk.key}>
                    <button
                      type="button"
                      className="flow-line flow-fold"
                      data-flow-fold={blk.key}
                      onClick={() =>
                        setExpandedFlowGroups(prev => {
                          const next = new Set(prev);
                          next.delete(blk.key);
                          return next;
                        })
                      }
                    >
                      <span className="fl-icon" aria-hidden="true">
                        ▴
                      </span>
                      <span className="fl-text">
                        {L(
                          `收起這 ${blk.msgs.length} 則流程訊息`,
                          `Collapse ${blk.msgs.length} workflow updates`,
                        )}
                      </span>
                    </button>
                    {blk.msgs.map(m => renderMsg(m))}
                  </Fragment>
                );
              }
              return renderMsg(blk.msg);
            })
          ) : (
            <div className="empty">
              {scope !== 'all' || tag || member || qText.trim() || range.time
                ? L('沒有符合篩選條件的訊息。', 'No messages match your filters.')
                : L(
                    '還沒有訊息。打個招呼，或到「我的 AI」新增助手。',
                    'No messages yet. Say hello or add an assistant in My AI.',
                  )}
            </div>
          )}
          {!!context && (
            <button
              type="button"
              id="ctx-newer"
              className="load-older"
              disabled={loadingNewer}
              onClick={() => void loadNewer()}
            >
              {loadingNewer ? t('載入中…') : L('再往後', 'Load newer')}
            </button>
          )}
        </div>
        {newCount > 0 && !context ? (
          <button
            type="button"
            id="new-pill"
            className="new-pill"
            aria-label={L(
              `有 ${newCount} 則新訊息${newMention ? `，${newMention} 則提到你` : ''}，跳到最新`,
              `${newCount} new messages${newMention ? `, ${newMention} mentioning you` : ''}, jump to latest`,
            )}
            onClick={() => {
              const el = listRef.current;
              if (el) el.scrollTo({ top: el.scrollHeight, behavior: scrollBehavior() });
              markLatestSeen();
              resetNew();
              setShowJumpLatest(false);
            }}
          >
            <span className="np-long">
              {L(
                `有 ${newCount} 則新訊息${newMention ? `（${newMention} 則提到你）` : ''} ↓`,
                `${newCount} new message${newCount === 1 ? '' : 's'}${newMention ? ` (${newMention} mentioning you)` : ''} ↓`,
              )}
            </span>
            <span className="np-short" aria-hidden="true">
              ↓{newCount}
            </span>
          </button>
        ) : (
          showJumpLatest && (
            <button
              type="button"
              id="jump-latest"
              className="btn small jump-latest"
              onClick={() => {
                const el = listRef.current;
                if (el) el.scrollTo({ top: el.scrollHeight, behavior: scrollBehavior() });
                markLatestSeen();
                setShowJumpLatest(false);
              }}
            >
              ↓ {L('跳到最新', 'Jump to latest')}
            </button>
          )
        )}
      </div>

      <MsgComposer
        fileTtlHours={me.fileTtlHours}
        project={view}
        meId={me.participantId}
        replyTo={replyTo}
        onClearReply={() => setReplyTo(null)}
        onSent={updateCachedMessage}
        loading={msgsQ.isLoading}
      />

      <FlowQaHost />

      {newCardFromMsg && projectForNewCard && (
        <NewCardModal
          meId={me.participantId}
          projects={projects}
          defaultProject={projectForNewCard}
          participants={people}
          sourceMessage={{
            messageId: newCardFromMsg.messageId,
            text: newCardFromMsg.text || '',
            project: newCardFromMsg.project,
            authorName: newCardFromMsg.author?.name,
          }}
          onClose={() => setNewCardFromMsg(null)}
          onCreated={card => {
            setNewCardFromMsg(null);
            onOpenCard(card.cardId);
          }}
        />
      )}
    </div>
  );
}
