import { useRef } from 'react';
import { NOTE_TYPE, cardColumn, type Card } from '../../../../shared/cards';
import { L, t } from '../../../../shared/i18n';
import { useWork } from '../../work/context';
import { setWorkState } from '../../work/store';
import { toast } from '../../../../shared/ui/toast';
import { CardId, FamilyBadge, TypeTag, WhoLine } from './card-bits';
import { OrderMenu } from './order-menu';
import { DoneCheck, useVerifyRules } from './done-bar';
import { useBoardWrites } from '../../work/writes';

const MAX_SELECTED = 50;

/** 能勾起來批次改的卡：我在這個專案、不是唯讀、不是決策；備忘只有人能勾 */
export function useSelectable() {
  const { me, people, readOnly } = useWork();
  const projects = people.find(p => p.participantId === me.participantId)?.projects ?? me.projects;
  return (c: Card) =>
    !!projects?.includes(c.project) &&
    !readOnly &&
    c.type !== '決策' &&
    (c.type !== NOTE_TYPE || me.memberType === 'human');
}

function BatchCheck({ card }: { card: Card }) {
  const { state } = useWork();
  return (
    <input
      type="checkbox"
      className="ctile-status-check"
      data-board-status-check={card.cardId}
      aria-label={L('選取 ', 'Select ') + card.cardId}
      checked={state.batchSel.includes(card.cardId)}
      onClick={e => e.stopPropagation()}
      onChange={e => {
        if (e.target.checked && state.batchSel.length >= MAX_SELECTED) {
          toast(L('一次最多選 50 張卡', 'Select up to 50 cards at a time'));
          return;
        }
        const rest = state.batchSel.filter(id => id !== card.cardId);
        setWorkState({ batchSel: e.target.checked ? [...rest, card.cardId] : rest });
      }}
    />
  );
}

/** 「等確認」欄：能驗的卡直接勾選或驗收通過，不打開卡片 */
function VerifyFoot({ card }: { card: Card }) {
  const rules = useVerifyRules();
  const writes = useBoardWrites();
  if (cardColumn(card) !== '待確認') return null;
  if (rules.can(card))
    return (
      <div className="ctile-verify" onClick={e => e.stopPropagation()}>
        <DoneCheck card={card} label={t(`選取 ${card.cardId}`)} />
        <button
          type="button"
          className="btn small"
          data-done-ok={card.cardId}
          onClick={() => void writes.verify([card.cardId])}
        >
          {t('驗收通過')}
        </button>
      </div>
    );
  if (!rules.selfDone(card)) return null;
  return (
    <div className="ctile-verify" onClick={e => e.stopPropagation()}>
      <span className="muted small done-self">{t('你完成的，要別人驗')}</span>
    </div>
  );
}

interface Props {
  card: Card;
  onOpen: (cardId: string) => void;
  draggable: boolean;
  /** 能拖到別欄（流程卡要有流程管理權限） */
  movable: boolean;
  /** 這一欄看得到的卡，由上到下；不能排順序就不給 */
  siblings?: string[];
  /** 插入線畫在這張的上面或下面 */
  mark?: 'before' | 'after';
}

export function BoardTile({ card, onOpen, draggable, movable, siblings, mark }: Props) {
  const { title } = useWork();
  const selectable = useSelectable();
  const titleButton = useRef<HTMLButtonElement>(null);
  const cardTitle = title(card);
  const flow = card.flow;
  const flowHint = L(
    movable
      ? '拖曳後可選擇流程步驟並填寫原因。'
      : siblings
        ? '可以上下調整順序；沒有流程管理權限，不能換欄。'
        : '唯讀或沒有流程管理權限，無法拖曳此卡。',
    movable
      ? 'Drag to choose a workflow step and enter a reason.'
      : siblings
        ? 'You can reorder this card, but only workflow managers can move it to another column.'
        : 'Read-only users and non-managers cannot drag this workflow card.',
  );
  const open = () => {
    titleButton.current?.focus({ preventScroll: true });
    onOpen(card.cardId);
  };
  return (
    <div
      className={['ctile', flow?.urgent && 'ctile-urgent', mark && `drop-${mark}`].filter(Boolean).join(' ')}
      data-card={card.cardId}
      draggable={draggable}
      onClick={open}
    >
      <div className="ctile-top">
        {selectable(card) && <BatchCheck card={card} />}
        <CardId card={card} />
        <TypeTag card={card} />
        <FamilyBadge card={card} />
        {siblings && <OrderMenu card={card} siblings={siblings} />}
      </div>
      <button
        ref={titleButton}
        type="button"
        className="ctile-title"
        aria-label={L(`開啟 ${card.cardId}：${cardTitle}`, `Open ${card.cardId}: ${cardTitle}`)}
        aria-describedby={flow ? `flow-hint-${card.cardId}` : undefined}
        onClick={event => {
          event.stopPropagation();
          open();
        }}
      >
        {cardTitle}
      </button>
      {flow?.urgent && (
        <div className="small urgency-summary">
          <b>{flow.stepName || flow.urgent.flowName}</b>
          <span>
            {flow.urgent.by} · {flow.urgent.reason}
          </span>
        </div>
      )}
      <WhoLine card={card} />
      <VerifyFoot card={card} />
      {flow && (
        <span id={`flow-hint-${card.cardId}`} className="ctile-flow-hint" role="tooltip">
          {flowHint}
        </span>
      )}
    </div>
  );
}
