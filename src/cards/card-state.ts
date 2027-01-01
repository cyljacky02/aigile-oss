// 卡片狀態（cards.status）與看板欄位（cards.status_id）的寫入只在這裡組。
// 這裡不寫資料庫，只回傳語句，呼叫端放進原本那一批一起跑；也不檢查能不能從 A 換到 B，那由呼叫端決定。
// 測試會擋下繞過這個模組的寫入（scripts/card-state-guard.mjs）
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { Statement } from "../api.ts";
import { orderAt } from "./card-order.ts";
import { asRawStatement, asStatement, type Orm } from "../db/client.ts";
import { card_log, cards } from "../db/schema.ts";

type Card = typeof cards.$inferSelect;
type NewCard = Partial<typeof cards.$inferInsert>;
/** 要改的欄位；值也可以是算式 */
type Changes = { [Column in keyof Card]?: Card[Column] | SQL };
type Target = Pick<Card, "seq">;
/** 記在卡片紀錄裡的：誰、從哪裡、做了什麼 */
interface Reason {
  by: string;
  via: string;
  text: string;
}
interface Transition {
  at: string;
  /** 跟狀態一起改的欄位 */
  set?: Changes;
  /** 改哪幾張，沒給就是這一張 */
  where?: SQL;
}

// 這個模組產生過的 SQL，給測試辨認。放在 globalThis：測試的檢查器不必載入同一份模組
const ISSUED = Symbol.for("aigile.cardStateSql");
const shared = globalThis as { [ISSUED]?: Set<string> };
const issued = (shared[ISSUED] ??= new Set());
/** 檢查器比對的是去掉引號的文字 */
function own(statement: Statement): Statement {
  const [query] = statement;
  const text = typeof query === "string" ? query : query.text;
  issued.add(text.replaceAll('"', ""));
  return statement;
}

/** 沒換欄就不動：狀態相同，或待確認改成已完成（還沒驗收，畫面上仍在「等確認」） */
const staysPut = (from: string, to: string | undefined) =>
  from === to || (from === "待確認" && to === "已完成");
const nextVersion = sql`${cards.version} + 1`;

function update(orm: Orm, changes: Changes, at: string, where?: SQL) {
  // Drizzle 會略過 undefined，這裡照樣存成空的
  const filled = Object.fromEntries(
    Object.entries(changes).map(([name, value]) => [name, value ?? null]),
  ) as Changes;
  return own(
    asStatement(
      orm
        .update(cards)
        .set({ ...filled, updated_at: at, version: nextVersion })
        .where(where),
    ),
  );
}

/** 換狀態。看板欄位清掉（回到該狀態的預設欄），放到最上面。reason 是 null 時由呼叫端自己記 */
export function transition(
  orm: Orm,
  card: Target,
  to: string,
  reason: Reason,
  options: Transition,
): { update: Statement; log: Statement };
export function transition(
  orm: Orm,
  card: Target | null,
  to: string,
  reason: null,
  options: Transition & { where: SQL | undefined },
): { update: Statement; log: null };
export function transition(
  orm: Orm,
  card: Target | null,
  to: string,
  reason: Reason | null,
  { at, set = {}, where }: Transition,
) {
  const isSame = sql`(${cards.status} = ${to} and ${cards.status_id} is null)`;
  const stays = staysPut("待確認", to)
    ? sql`${isSame} or ${cards.status} = '待確認'`
    : isSame;
  const changes: Changes = {
    status: to,
    status_id: null,
    board_order: sql`case when ${stays} then ${cards.board_order} else ${orderAt(at)} end`,
    ...set,
  };
  const target = where ?? eq(cards.seq, card?.seq ?? 0);
  return {
    update: update(orm, changes, at, target),
    log:
      reason && card
        ? asStatement(
            orm.insert(card_log).values({
              card_seq: card.seq,
              at,
              by_id: reason.by,
              via: reason.via,
              text: reason.text,
            }),
          )
        : null,
  };
}

/** 改一張卡的任意欄位，版本相符才寫。狀態或專案換了，看板欄位跟著清掉 */
export function edit(
  orm: Orm,
  card: Pick<Card, "seq" | "version" | "status" | "project">,
  set: Partial<Card>,
  at: string,
) {
  const isNewProject = !!set.project && set.project !== card.project;
  const isNewStatus = !!set.status && set.status !== card.status;
  const isMoved = isNewProject || !staysPut(card.status, set.status);
  const changes: Changes =
    isNewProject || isNewStatus
      ? {
          ...set,
          status_id: null,
          ...(isMoved ? { board_order: orderAt(at) } : {}),
        }
      : set;
  const isCurrent = and(
    eq(cards.seq, card.seq),
    eq(cards.version, card.version),
  );
  return update(orm, changes, at, isCurrent);
}

/** 只搬看板欄位，狀態不變。keepOrder：整欄併過去或本來就在這一欄，順序照舊；不然放最上面 */
export const moveColumn = (
  orm: Orm,
  column: number,
  at: string,
  where: SQL | undefined,
  { keepOrder = false } = {},
) =>
  update(
    orm,
    { status_id: column, ...(keepOrder ? {} : { board_order: orderAt(at) }) },
    at,
    where,
  );

/**
 * 新增卡片，含初始狀態。沒給順序（新卡、舊備份）就用更新時間。skipExisting：已經有就不寫。
 * 用 sql：備份裡有哪些欄位要看檔案，值也要照原樣存
 */
export function insert(
  orm: Orm,
  row: NewCard | Record<string, unknown>,
  { skipExisting = false } = {},
) {
  const { board_order, updated_at } = row;
  const full = {
    ...row,
    board_order: board_order ?? orderAt(updated_at as string),
  };
  const columns = Object.keys(full).map((name) => sql.identifier(name));
  const values = Object.values(full).map(
    (value) => sql`${sql.param(value ?? null)}`,
  );
  const ending = skipExisting ? sql` on conflict do nothing` : sql``;
  return own(
    asRawStatement(
      orm,
      sql`insert into ${cards} (${sql.join(columns, sql`, `)}) values (${sql.join(values, sql`, `)})${ending}`,
    ),
  );
}
