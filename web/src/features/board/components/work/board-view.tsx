// 看板（舊版 boardHtml）：寬版五欄並排、窄版一次一欄
import { useRef, useState } from 'react';
import { useProjects } from '../../../../shared/api/queries';
import { isAdminOf } from '../../../../shared/permissions/members';
import { FlowStatusModal } from '../../../card/components/flow-status-modal';
import { NOTE_TYPE, isClosedStatus, type Card } from '../../../../shared/cards';
import { L, t } from '../../../../shared/i18n';
import { statusName, useWork } from '../../work/context';
import {
  boardColumns,
  byCardOrder,
  columnOfCard,
  COLUMNS,
  hiddenIn,
  type BoardColumn,
} from '../../work/logic';
import { useArchived, useBoardColumns } from '../../work/queries';
import { setFilters, setWorkState } from '../../work/store';
import { useWide } from '../../work/use-wide';
import { BatchBar } from './batch-bar';
import { BoardColumnView } from './board-column';
import { useBoardEdges, type Edges } from './board-scroll';
import { columnLabel } from './column-label';
import { useBoardDrag } from './use-board-drag';
import { scrollBehavior } from '../../../../shared/ui/motion';

function useBoard() {
  const work = useWork();
  const wide = useWide();
  const info = work.projects.find(p => p.id === work.project);
  const configured = useBoardColumns(work.project, !!info?.visibility);
  const columns = boardColumns(configured);
  const cards = work.shown.filter(
    c => c.type !== NOTE_TYPE || (work.me.memberType === 'human' && !isClosedStatus(c.status)),
  );
  const first = (category: string) => columns.find(c => c.category === category);
  const { mCol, showArchived } = work.state;
  const active = columns.find(c => c.key === mCol) || first(mCol) || columns[0]!;
  const visible = wide ? columns.filter(c => c.category !== '已封存' || showArchived) : [active];
  return {
    wide,
    configured,
    columns,
    cards,
    active,
    visible,
    cardsOf: (column: BoardColumn) => {
      const list = cards.filter(c => columnOfCard(columns, c) === column);
      return isClosedStatus(column.category) ? list : list.sort(byCardOrder); // 已完成、已封存照時間排
    },
    hiddenFor: (column: BoardColumn) =>
      column === first(column.category) ? hiddenIn(work.cache, work.project, column.category, work.state) : 0,
  };
}
type Board = ReturnType<typeof useBoard>;

export function BoardView({ onOpen }: { onOpen: (cardId: string) => void }) {
  const { cache, state } = useWork();
  const board = useBoard();
  const archived = useArchived();
  const ref = useRef<HTMLDivElement>(null);
  const edges = useBoardEdges(ref, board.wide);
  const [flowTarget, setFlowTarget] = useState<{ cardId: string; close: boolean } | null>(null);
  const { me, readOnly } = useWork();
  const projects = useProjects().data;
  const picked = board.cards.filter(c => state.batchSel.includes(c.cardId));
  const human = me.memberType === 'human';
  const canOrder = () => human && !readOnly;
  const canMove = (c: Card) =>
    !readOnly &&
    (c.type !== NOTE_TYPE || human) &&
    (!c.flow ||
      (human &&
        (isAdminOf(projects, me.participantId) ||
          !!projects?.leaders?.[c.project]?.includes(me.participantId))));
  const drag = useBoardDrag({
    columns: board.columns,
    openCard: onOpen,
    openFlow: (cardId, close) => setFlowTarget({ cardId, close }),
    canOrder,
    canMove,
  });

  function loadArchivedOnce() {
    if (!cache.archived.fetched && !archived.loading) archived.load(false);
  }
  function showArchived() {
    setWorkState(board.wide ? { showArchived: true } : { mCol: '已封存' });
    loadArchivedOnce();
    // 畫出來之後捲到那一欄
    requestAnimationFrame(() =>
      ref.current?.querySelector('[data-col="已封存"]')?.scrollIntoView({ inline: 'end', block: 'nearest' }),
    );
  }
  const more = [edges.right && 'has-more', edges.left && 'has-less'].filter(Boolean).join(' ');
  const cap = cache.boardCap;
  return (
    <>
      {cache.openHidden > 0 && (
        <div className="board-cap">
          {t(
            `⚠ 卡片太多，看板只放 ${cap} 張。還有 ${cache.openHidden} 張未結案的卡沒顯示，可以用搜尋或篩選找。`,
          )}
        </div>
      )}
      {board.wide ? (
        <BoardTools
          cards={board.cards}
          edges={edges}
          scrollTo={start =>
            ref.current?.scrollTo({ left: start ? 0 : ref.current.scrollWidth, behavior: scrollBehavior() })
          }
          onToggleArchived={() => {
            setWorkState({ showArchived: !state.showArchived });
            if (!state.showArchived) loadArchivedOnce();
          }}
        />
      ) : (
        <ColumnChips board={board} onArchived={loadArchivedOnce} />
      )}
      {human && <BatchBar cards={picked} human={human} />}
      <div className={more ? `board ${more}` : 'board'} ref={ref} {...drag.handlers}>
        {board.visible.map(column => {
          const s = column.category;
          if (board.wide && state.sts.length && COLUMNS.includes(s) && !state.sts.includes(s))
            return <ColumnStrip key={column.key} status={s} />;
          return (
            <BoardColumnView
              key={column.key}
              column={column}
              cards={board.cardsOf(column)}
              hidden={board.hiddenFor(column)}
              onOpen={onOpen}
              onShowArchived={showArchived}
              canOrder={canOrder}
              canMove={canMove}
              wide={board.wide}
              over={drag.over?.key === column.key ? drag.over : undefined}
            />
          );
        })}
      </div>
      {flowTarget && (
        <FlowStatusModal
          cardId={flowTarget.cardId}
          close={flowTarget.close}
          onClose={() => setFlowTarget(null)}
        />
      )}
    </>
  );
}

/** 狀態篩選沒選到的欄收成一條，點了加回來 */
function ColumnStrip({ status }: { status: string }) {
  const { state } = useWork();
  return (
    <button
      type="button"
      className="bcol-strip"
      data-wf-add={status}
      title={L('點一下加回這個狀態', 'Click to add this status back')}
      onClick={() => setFilters({ sts: [...state.sts, status] })}
    >
      <b>{statusName(status)}</b>
      <small>{L('沒選', 'Not selected')}</small>
    </button>
  );
}

function BoardTools(props: {
  cards: Card[];
  edges: Edges;
  scrollTo: (start: boolean) => void;
  onToggleArchived: () => void;
}) {
  const { cards, edges, scrollTo, onToggleArchived } = props;
  const { cache, state } = useWork();
  const dragHint = cards.length > 0;
  return (
    <div className="board-tools">
      <span className="muted small">
        {dragHint ? t('上下拖曳卡片可以調整順序，拖到其他欄可以改狀態') : ''}
      </span>
      <span className="grow" />
      <span className="muted small">{t(`已封存 ${cache.archived.count} 張（完成滿 7 天自動收起）`)}</span>
      <button type="button" className="link small" id="toggle-archived" onClick={onToggleArchived}>
        {state.showArchived ? t('隱藏已封存') : t('顯示已封存')}
      </button>
      <button
        type="button"
        className="board-more left"
        hidden={!edges.left}
        aria-label={t('看板往左捲，看其他欄位')}
        onClick={() => scrollTo(true)}
      >
        {edges.hiddenLeft ? L(`← 還有 ${edges.hiddenLeft} 欄`, `← ${edges.hiddenLeft} more columns`) : '←'}
      </button>
      <button
        type="button"
        className="board-more"
        hidden={!edges.right}
        aria-label={t('看板往右捲，看其他欄位')}
        onClick={() => scrollTo(false)}
      >
        {edges.hiddenRight ? t(`還有 ${edges.hiddenRight} 欄 →`) : '→'}
      </button>
    </div>
  );
}

function ColumnChips({ board, onArchived }: { board: Board; onArchived: () => void }) {
  const { cache } = useWork();
  const name = (c: BoardColumn) => {
    if (c.id != null) return columnLabel(c);
    return c.category === '已完成' ? L('已完成（7 天）', 'Done (7 days)') : statusName(c.category);
  };
  const count = (c: BoardColumn) =>
    c.category === '已封存' ? cache.archived.count : board.cardsOf(c).length + board.hiddenFor(c);
  return (
    <div className="wchips" role="group" aria-label={t('狀態')}>
      {board.columns.map(column => (
        <button
          key={column.key}
          type="button"
          data-mcol={column.key}
          aria-pressed={board.active === column}
          className={column.category === '已封存' ? 'dashed' : undefined}
          onClick={() => {
            setWorkState({ mCol: column.key });
            if (column.key === '已封存') onArchived();
          }}
        >
          {name(column)}
          <span>{count(column)}</span>
        </button>
      ))}
    </div>
  );
}
