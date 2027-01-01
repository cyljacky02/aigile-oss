// 卡片順序（cards.board_order）：全專案共用一把尺，數字大的在欄內上面，同值時 seq 大的在上面。
// 進到一欄就拿當下時間（微秒），所以新來的一定在最上面；手動擺放取上下兩張的中間值。
// 一律用整數：Postgres 轉接層會把小數四捨五入（node/db-pg.ts）。
// 排序不算更新卡片：不動 updated_at、version，也不寫紀錄（docs/adr/0001-card-order-is-not-a-card-update.md）。
import { and, asc, desc, eq, gt, lt, max, ne, or } from "drizzle-orm";
import type { Statement } from "../api.ts";
import type { Card } from "./card-view.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { cards } from "../db/schema.ts";

const UNITS_PER_MS = 1000;
const STEP = 1000 * UNITS_PER_MS;

type Placed = Pick<Card, "seq" | "board_order">;
interface Deps {
  orm: Orm;
  db: { batch(statements: Statement[]): Promise<unknown> };
  nowIso(): string;
}

export const orderAt = (at: string) => (Date.parse(at) || 0) * UNITS_PER_MS;

export function createCardOrder({ orm, db, nowIso }: Deps) {
  /** 同專案看板上的其他卡 */
  const others = ({ project, seq }: Pick<Card, "project" | "seq">) =>
    and(
      eq(cards.project, project as string),
      ne(cards.seq, seq),
      ne(cards.status, "已封存"),
    );
  const move = (seq: number, order: number, at: string) =>
    orm
      .update(cards)
      .set({ board_order: order, board_moved_at: at })
      .where(eq(cards.seq, seq));
  /** 緊鄰 anchor 上面或下面那張的順序值；沒有是 null */
  async function neighbour(card: Card, anchor: Placed, isAbove: boolean) {
    const [beyond, direction] = isAbove ? [gt, asc] : [lt, desc];
    const { board_order: order, seq } = anchor;
    const [row] = await orm
      .select({ order: cards.board_order })
      .from(cards)
      .where(
        and(
          others(card),
          or(
            beyond(cards.board_order, order),
            and(eq(cards.board_order, order), beyond(cards.seq, seq)),
          ),
        ),
      )
      .orderBy(direction(cards.board_order), direction(cards.seq))
      .limit(1);
    return row ? row.order : null;
  }
  async function top(card: Card) {
    const [row] = await orm
      .select({ highest: max(cards.board_order) })
      .from(cards)
      .where(others(card));
    return Math.max(orderAt(nowIso()), (row.highest ?? 0) + UNITS_PER_MS);
  }
  /** 兩張之間塞不下了：整個專案重新拉開間距，彼此順序不變 */
  async function respace(
    card: Card,
    anchor: Placed,
    isAbove: boolean,
    at: string,
  ) {
    const rows = await orm
      .select({ seq: cards.seq })
      .from(cards)
      .where(others(card))
      .orderBy(desc(cards.board_order), desc(cards.seq));
    const seqs = rows.map(({ seq }) => seq);
    seqs.splice(seqs.indexOf(anchor.seq) + (isAbove ? 0 : 1), 0, card.seq);
    const orderOf = (i: number) => orderAt(at) - i * STEP;
    await db.batch(
      seqs.map((seq, i) => asStatement(move(seq, orderOf(i), at))),
    );
    return orderOf(seqs.indexOf(card.seq));
  }

  /** 放到 anchor 的上面或下面；沒有 anchor 就是最上面。respaced：其他卡的順序值也換了 */
  async function place(card: Card, anchor: Placed | null, isAbove: boolean) {
    const at = nowIso();
    let order: number;
    if (!anchor) order = await top(card);
    else {
      const from = anchor.board_order;
      const next = await neighbour(card, anchor, isAbove);
      if (next === null) order = isAbove ? await top(card) : from - STEP;
      else {
        order = Math.floor((from + next) / 2);
        if (order === from || order === next)
          return {
            boardOrder: await respace(card, anchor, isAbove, at),
            boardMovedAt: at,
            respaced: true,
          };
      }
    }
    await move(card.seq, order, at);
    return { boardOrder: order, boardMovedAt: at };
  }

  return { place };
}

/**
 * 看板載入有上限：各欄輪流取，每欄從最上面開始，才不會漏掉特地排在前面的卡。
 * columnOf：那張卡在看板上的欄
 */
export function topOfColumnsFirst<Item extends Placed>(
  list: Item[],
  columnOf: (card: Item) => unknown,
) {
  const seen = new Map<unknown, number>();
  const place = new Map<number, number>();
  const placeOf = ({ seq }: Item) => place.get(seq) ?? 0;
  const sorted = [...list].sort(
    (a, b) => b.board_order - a.board_order || b.seq - a.seq,
  );
  for (const card of sorted) {
    const column = columnOf(card);
    const count = seen.get(column) ?? 0;
    seen.set(column, count + 1);
    place.set(card.seq, count);
  }
  return sorted.sort((a, b) => placeOf(a) - placeOf(b));
}
