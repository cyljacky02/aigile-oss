import { NOTE_TYPE, cardColumn, isClosedStatus, type Card } from '../../../../shared/cards';
import { L, t } from '../../../../shared/i18n';
import { useWork } from '../../work/context';
import type { BoardColumn } from '../../work/logic';
import { useArchived, useReviewMore } from '../../work/queries';
import { useWide } from '../../work/use-wide';
import { BoardTile } from './board-tile';
import type { DropMark } from './use-board-drag';
import { DoneBar } from './done-bar';
import { columnLabel } from './column-label';

interface Props {
  column: BoardColumn;
  cards: Card[];
  /** 上限內沒載進來的張數 */
  hidden: number;
  onOpen: (cardId: string) => void;
  onShowArchived: () => void;
  /** 能不能在欄內上下排 */
  canOrder: (card: Card) => boolean;
  /** 能不能拖到別欄 */
  canMove: (card: Card) => boolean;
  /** 寬版才能拖 */
  wide: boolean;
  /** 正拖到這一欄上面；帶著插入線的位置 */
  over?: DropMark;
}

export function BoardColumnView({ column, ...rest }: Props) {
  const { cards, hidden, over } = rest;
  const { cache } = useWork();
  const category = column.category;
  const count = category === '已封存' ? cache.archived.count : cards.length + hidden;
  const label = columnLabel(column);
  return (
    <section
      className={over ? 'bcol over' : 'bcol'}
      data-col={category}
      data-board-column={column.key}
      data-status-id={column.id}
      aria-label={label}
    >
      <div className="bcol-head">
        <span className="wdot" data-st={category} data-column-color={column.color || undefined} />
        <b>{label}</b>
        {category === '已完成' && <span className="small ok-text">{t('最近 7 天')}</span>}
        <span className={category === '受阻' && cards.length ? 'wcount bad' : 'wcount'}>{count}</span>
      </div>
      <div className="bcol-list">
        <ColumnBody category={category} {...rest} />
      </div>
    </section>
  );
}

type BodyProps = Omit<Props, 'column'> & { category: string };

function ColumnBody(props: BodyProps) {
  if (props.category === '已完成') return <DoneBody {...props} />;
  if (props.category === '已封存') return <ArchivedBody {...props} />;
  return <OpenBody {...props} />;
}

function tiles({ category, cards, onOpen, canOrder, canMove, wide, over }: BodyProps) {
  const ids = cards.map(c => c.cardId);
  const mark = (id: string) => (over?.before === id ? 'before' : over?.after === id ? 'after' : undefined);
  return cards.map(c => {
    const sortable = canOrder(c) && !isClosedStatus(category);
    return (
      <BoardTile
        key={c.cardId}
        card={c}
        onOpen={onOpen}
        draggable={wide && (sortable || canMove(c))}
        movable={canMove(c)}
        siblings={sortable ? ids : undefined}
        mark={mark(c.cardId)}
      />
    );
  });
}
const Empty = ({ text }: { text: string }) => <p className="muted small bempty">{text}</p>;

function DoneBody(props: BodyProps) {
  const { cards, hidden, onShowArchived } = props;
  const { cache } = useWork();
  const archived = cache.archived.count;
  const emptyText =
    cache.doneSkipped && hidden
      ? t('因為上限沒有載入已完成的卡')
      : L('驗收過才算完成', 'Cards land here once they are verified');
  return (
    <>
      {tiles(props)}
      {!cards.length && <Empty text={emptyText} />}
      {!!hidden && !!cards.length && <Empty text={t(`還有 ${hidden} 張沒載入`)} />}
      {!!archived && (
        <button type="button" className="bfoot" data-show-archived onClick={onShowArchived}>
          {t(`更早完成的 ${archived} 張已收進「已封存」· 查看`)}
        </button>
      )}
    </>
  );
}

function ArchivedBody(props: BodyProps) {
  const { cards } = props;
  const { cache } = useWork();
  const archived = useArchived();
  return (
    <>
      {tiles(props)}
      {!cards.length && <Empty text={archived.loading ? t('載入中…') : t('沒有已封存的卡片')} />}
      {cache.archived.hasMore && (
        <button
          type="button"
          className="bfoot"
          data-arch-more
          disabled={archived.loading}
          onClick={() => archived.load(true)}
        >
          {t('再載入 50 張')}
        </button>
      )}
    </>
  );
}

function OpenBody(props: BodyProps) {
  const { category, cards, hidden } = props;
  const { project, all } = useWork();
  const review = useReviewMore(project);
  const wide = useWide();
  const more = category === '待確認' ? hidden : 0;
  const next = Math.min(200, more);
  const loadMore = () => {
    const loaded = all.filter(
      c => c.project === project && c.type !== NOTE_TYPE && cardColumn(c) === '待確認',
    );
    review.load(loaded.length + 200);
  };
  return (
    <>
      {category === '待確認' && <DoneBar listed={cards} />}
      {tiles(props)}
      {more ? (
        <button type="button" className="bfoot" data-review-more disabled={review.loading} onClick={loadMore}>
          {review.loading ? L('載入中…', 'Loading…') : L(`再載入 ${next} 張`, `Load ${next} more`)}
        </button>
      ) : (
        !cards.length && <Empty text={wide ? t('拖曳卡片到這裡') : t('這個狀態沒有卡片')} />
      )}
    </>
  );
}
