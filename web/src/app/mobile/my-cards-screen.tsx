// 手機「卡片」分頁：預設只看跟我有關的，輪到我的在最上面
import { useCallback, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../shared/api/api';
import { keys } from '../../shared/api/keys';
import { useParticipants } from '../../shared/api/queries';
import type { Me } from '../../shared/api/types';
import type { Card, CardListResponse } from '../../shared/cards';
import { L, t } from '../../shared/i18n';
import { Avatar } from '../../shared/ui/avatar';
import { groupMine, idleFor, isMyTurn } from './logic';
import './mobile.css';
import { scrollBehavior } from '../../shared/ui/motion';

const tone = (c: Card) =>
  c.status === '受阻' ? 'bad' : c.status === '待確認' ? 'wait' : c.status === '已完成' ? 'done' : '';

export function MyCardsScreen({
  me,
  openCard,
  board = false,
  project,
}: {
  me: Me;
  openCard: (cardId: string) => void;
  board?: boolean;
  /** 只列這個專案的（聊天室的「卡片」分頁），不分「跟我有關」 */
  project?: string;
}) {
  const people = useParticipants().data ?? [];
  const [all, setAll] = useState(!!project);
  // 掛在 cards 的查詢鍵底下：即時更新讓卡片失效時這份也會重抓
  const query = useQuery({
    queryKey: [...keys.cards(), 'mine'],
    queryFn: () => api<CardListResponse>('/api/cards?status=open&limit=200'),
    refetchInterval: 60_000,
  });
  const items = (query.data?.items ?? []).filter(
    c => c.type !== '人類紀錄' && (!project || c.project === project),
  );
  const myAis = new Set(
    people.filter(p => p.ownerParticipantId === me.participantId).map(p => p.participantId),
  );
  const mine = groupMine(items, me.participantId, myAis);
  const count = mine.turn.length + mine.owned.length + mine.waiting.length;
  const now = query.dataUpdatedAt;

  const row = (c: Card) => {
    const turn = isMyTurn(c, me.participantId);
    const idle = idleFor(c, now);
    const waits = c.flow?.waits?.[0] ?? c.waitFor;
    const who = turn ? L('輪到你', 'Your turn') : (waits ?? c.owner)?.name;
    const owner = people.find(p => p.participantId === c.owner?.participantId);
    return (
      <li key={c.cardId}>
        <button
          type="button"
          className={`m-card ${tone(c)}${turn ? ' turn' : ''}`}
          onClick={() => openCard(c.cardId)}
        >
          <span className="m-card-main">
            <span className="m-card-title">
              <code>{c.key ?? c.cardId}</code> {c.title}
            </span>
            <span className="m-card-sub">
              {turn && <span className="m-chip">{L('要你處理', 'Needs you')}</span>}
              {who && <span>{who} · </span>}
              <span>{c.flow?.stepName || t(c.statusName || c.status)} · </span>
              <span className={idle.minutes >= 1440 ? 'm-idle' : undefined}>{L(idle.zh, idle.en)}</span>
            </span>
          </span>
          {owner && <Avatar of={owner} />}
        </button>
      </li>
    );
  };

  const group = (title: string, list: Card[]) =>
    !!list.length && (
      <section>
        <h2 className="m-group">
          {title} · {list.length}
        </h2>
        <ul className="m-list">{list.map(row)}</ul>
      </section>
    );

  return (
    <div className="m-screen" data-testid="my-cards">
      <div className="m-seg" role="group" aria-label={L('範圍', 'Scope')}>
        <button type="button" aria-pressed={!all} onClick={() => setAll(false)}>
          {L('跟我有關', 'Mine')} {query.data ? count : ''}
        </button>
        <button type="button" aria-pressed={all} onClick={() => setAll(true)}>
          {L('全部', 'All')} {query.data ? items.length : ''}
        </button>
      </div>
      {query.isLoading && <p className="muted">{t('載入中…')}</p>}
      {query.error && (
        <p className="error">
          {query.error.message}{' '}
          <button type="button" className="btn small" onClick={() => void query.refetch()}>
            {L('重試', 'Retry')}
          </button>
        </p>
      )}
      {board ? (
        <Columns cards={all ? items : [...mine.turn, ...mine.owned, ...mine.waiting]} row={row} />
      ) : all ? (
        <ul className="m-list">{items.map(row)}</ul>
      ) : (
        <>
          {group(L('輪到我', 'My turn'), mine.turn)}
          {group(L('我負責的', 'Owned by me'), mine.owned)}
          {group(L('在等別人', 'Waiting on others'), mine.waiting)}
          {query.data && !count && (
            <p className="muted">{L('目前沒有跟你有關的卡', 'No cards involve you right now')}</p>
          )}
        </>
      )}
      {query.data?.hasMore && (
        <p className="muted small">
          {L(
            '只列出前 200 張，其他請到各專案的看板找。',
            'Showing the first 200. Find the rest on each project board.',
          )}
        </p>
      )}
    </div>
  );
}

const COLUMNS = [
  { status: '待處理', zh: '待處理', en: 'To do' },
  { status: '進行中', zh: '進行中', en: 'In progress' },
  { status: '受阻', zh: '卡住', en: 'Blocked' },
  { status: '待確認', zh: '等確認', en: 'Waiting' },
];

/** 看板：一欄一畫面，左右滑換欄 */
function Columns({ cards, row }: { cards: Card[]; row: (c: Card) => ReactNode }) {
  const go = (index: number) =>
    document.getElementById(`m-col-${index}`)?.scrollIntoView({
      behavior: scrollBehavior(),
      inline: 'start',
      block: 'nearest',
    });
  const name = (i: number) => (COLUMNS[i] ? L(COLUMNS[i].zh, COLUMNS[i].en) : '');
  // 一打開停在「進行中」
  const start = useCallback((el: HTMLDivElement | null) => {
    if (el) el.scrollLeft = el.clientWidth;
  }, []);
  return (
    <div className="m-board" ref={start} data-testid="board-columns">
      {COLUMNS.map((col, i) => {
        const list = cards.filter(c => c.status === col.status);
        return (
          <section className="m-col" id={`m-col-${i}`} key={col.status} data-status={col.status}>
            <div className="m-col-head">
              <button type="button" disabled={!i} onClick={() => go(i - 1)}>
                {i ? `‹ ${name(i - 1)}` : ''}
              </button>
              <h2>
                {name(i)} <span className="muted">{list.length}</span>
              </h2>
              <button type="button" disabled={i === COLUMNS.length - 1} onClick={() => go(i + 1)}>
                {i < COLUMNS.length - 1 ? `${name(i + 1)} ›` : ''}
              </button>
            </div>
            <ul className="m-list">{list.map(row)}</ul>
          </section>
        );
      })}
    </div>
  );
}
