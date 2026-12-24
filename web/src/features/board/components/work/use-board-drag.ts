// 看板拖曳（桌面）。靠近看板、欄、頁面邊緣自動捲動，才拖得到畫面外的地方
import { useRef, useState, type DragEvent } from 'react';
import { NOTE_TYPE, isClosedStatus, type Card } from '../../../../shared/cards';
import { L } from '../../../../shared/i18n';
import { toast } from '../../../../shared/ui/toast';
import { useWork } from '../../work/context';
import { columnOfCard, placeFromDrop, type BoardColumn } from '../../work/logic';
import { useBoardWrites } from '../../work/writes';

function autoScroll(e: DragEvent<HTMLElement>) {
  const board = e.currentTarget;
  const r = board.getBoundingClientRect();
  if (e.clientX < r.left + 80) board.scrollLeft -= 24;
  else if (e.clientX > r.right - 80) board.scrollLeft += 24;
  const column = (e.target as Element).closest?.('.bcol'); // 欄內自己捲：捲滑鼠所在的那一欄
  if (column && e.clientY < r.top + 50) column.scrollTop -= 16;
  else if (column && e.clientY > r.bottom - 50) column.scrollTop += 16;
  const page = board.closest('#page-work');
  if (!page) return;
  const w = page.getBoundingClientRect();
  if (e.clientY < w.top + 40) page.scrollTop -= 16;
  else if (e.clientY > w.bottom - 40) page.scrollTop += 16;
}

const columnElement = (target: EventTarget) => (target as Element).closest?.<HTMLElement>('.bcol');

/** 正拖到哪一欄、插入線畫在哪張卡旁邊 */
export interface DropMark {
  key: string;
  before?: string;
  after?: string;
}

/** 欄裡看得到的卡，以及滑鼠下方的第一張（沒有就是欄尾） */
function dropSpot(column: HTMLElement, clientY: number, moving: string) {
  const tiles = [...column.querySelectorAll<HTMLElement>('.ctile[data-card]')];
  const below = tiles.find(tile => {
    const r = tile.getBoundingClientRect();
    return tile.dataset.card !== moving && clientY < r.top + r.height / 2;
  });
  return { ids: tiles.map(tile => tile.dataset.card!), below: below?.dataset.card };
}

interface Options {
  columns: BoardColumn[];
  openCard: (cardId: string) => void;
  openFlow: (cardId: string, close: boolean) => void;
  /** 能不能在欄內上下排 */
  canOrder: (card: Card) => boolean;
  /** 能不能拖到別欄 */
  canMove: (card: Card) => boolean;
}

export function useBoardDrag({ columns, openCard, openFlow, canOrder, canMove }: Options) {
  const { cache, readOnly } = useWork();
  const writes = useBoardWrites();
  const dragging = useRef('');
  const [over, setOver] = useState<DropMark | null>(null);

  /** 放在這裡會怎樣；null＝這一欄不能放 */
  function plan(e: DragEvent<HTMLElement>, card: Card | undefined) {
    const element = columnElement(e.target);
    const column = columns.find(c => c.key === element?.dataset.boardColumn);
    if (!element || !column || !card) return null;
    const same = columnOfCard(columns, card) === column;
    if (!same && !canMove(card)) return null;
    const sortable = canOrder(card) && !isClosedStatus(column.category);
    // 流程卡換欄要先選步驟、備忘不能換欄，都不接受指定位置
    if (!sortable || (!same && (card.flow || card.type === NOTE_TYPE))) return { column, same, place: null };
    const { ids, below } = dropSpot(element, e.clientY, card.cardId);
    return { column, same, place: placeFromDrop(ids, card.cardId, below) };
  }

  const handlers = {
    onDragStart(e: DragEvent<HTMLElement>) {
      const tile = (e.target as Element).closest?.<HTMLElement>('.ctile');
      if (!tile?.dataset.card) return;
      dragging.current = tile.dataset.card;
      e.dataTransfer.setData('text/plain', tile.dataset.card);
      e.dataTransfer.effectAllowed = 'move';
      tile.classList.add('dragging');
    },
    onDragEnd(e: DragEvent<HTMLElement>) {
      (e.target as Element).classList.remove('dragging');
      dragging.current = '';
      setOver(null);
    },
    onDragOver(e: DragEvent<HTMLElement>) {
      if (!dragging.current) return;
      autoScroll(e);
      const target = plan(e, cache.byId[dragging.current]);
      if (!target) return setOver(null);
      e.preventDefault();
      const next = { key: target.column.key, ...target.place };
      setOver(prev =>
        prev?.key === next.key && prev.before === next.before && prev.after === next.after ? prev : next,
      );
    },
    onDrop(e: DragEvent<HTMLElement>) {
      const card = cache.byId[e.dataTransfer.getData('text/plain')];
      const target = plan(e, card);
      setOver(null);
      if (!target) return;
      e.preventDefault();
      const { column, same, place } = target;
      if (card && !readOnly) {
        if (same) {
          if (place) void writes.place(card.cardId, place);
        } else if (card.type === NOTE_TYPE && !isClosedStatus(column.category)) {
          // 備忘固定放在第一個待辦欄，只有結案、封存能搬走
          toast(L('備忘只能拖到「已完成」或「已封存」', 'Notes can only be moved to Done or Archived'));
        } else if (card.flow) openFlow(card.cardId, column.category === '已完成');
        else
          void writes.drop(card, column, openCard).then(moved => {
            if (moved && place) void writes.place(card.cardId, place);
          });
      }
    },
  };
  return { over, handlers };
}
