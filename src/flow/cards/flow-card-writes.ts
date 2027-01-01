// 流程寫進資料庫的幾種列：步驟事件、卡片紀錄，和「沒有人搶先才寫」「前一句真的寫了才寫」的條件
import { and, eq, exists, inArray, sql, type SQL } from "drizzle-orm";
import type { Person } from "../../api.ts";
import { viaOf } from "../../cards/card-store.ts";
import { anyOf, insertIf, type Orm } from "../../db/client.ts";
import {
  card_log,
  card_step_events,
  card_steps,
  messages,
  notifications,
} from "../../db/schema.ts";

/** 不是某一步，是整個流程的事件 */
export const FLOW_STEP = "__flow__";
/** 跳步、直接結案的 condition_id */
export const JUMP = "__jump__";
const MAX_LOG = 500;
const MAX_REQUEST_ID = 120;

export interface NewEvent {
  stepId: string;
  conditionId?: string | null;
  ev: string;
  round?: number | null;
  value?: object | string | null;
  reason?: string | null;
  by: string;
  at: string;
}
export function eventRow(seq: number, event: NewEvent) {
  const { stepId, conditionId, ev, round, value, reason, by, at } = event;
  return {
    card_seq: seq,
    step_id: stepId,
    condition_id: conditionId ?? null,
    ev,
    round: round ?? null,
    value:
      value && typeof value === "object"
        ? JSON.stringify(value)
        : (value ?? null),
    reason: reason ?? null,
    by_id: by,
    at,
  };
}
export const addEvent = (orm: Orm, seq: number, event: NewEvent) =>
  orm.insert(card_step_events).values(eventRow(seq, event));
/** 條件成立才寫 */
export const addEventIf = (
  orm: Orm,
  seq: number,
  event: NewEvent,
  condition: SQL | undefined,
) => insertIf(orm, card_step_events, eventRow(seq, event), condition);

const MARK_COLUMNS = [
  "name",
  "status",
  "revision",
  "reason",
  "sha",
  "by_id",
  "at",
] as const;
/** 標一步完成或跳過；標過就蓋掉。condition：成立才寫；replaces：舊的是這樣才蓋 */
export function saveMark(
  orm: Orm,
  mark: typeof card_steps.$inferSelect,
  condition?: SQL,
  replaces?: SQL,
) {
  const insert = condition
    ? insertIf(orm, card_steps, mark, condition)
    : orm.insert(card_steps).values(mark);
  return insert.onConflictDoUpdate({
    target: [card_steps.card_seq, card_steps.flow_id, card_steps.step_id],
    set: Object.fromEntries(
      MARK_COLUMNS.map((name) => [name, sql.raw(`excluded.${name}`)]),
    ),
    setWhere: replaces,
  });
}

/** 平台自己記的 */
export const systemLog = (seq: number, at: string, text: string) => ({
  card_seq: seq,
  at,
  by_id: "system",
  via: "系統",
  text,
});
export const personLog = (
  seq: number,
  at: string,
  me: Pick<Person, "id" | "kind">,
  text: string,
) => ({
  card_seq: seq,
  at,
  by_id: me.id,
  via: viaOf(me),
  text: text.slice(0, MAX_LOG),
});
type LogRow = ReturnType<typeof systemLog>;
export const addLog = (orm: Orm, row: LogRow) =>
  orm.insert(card_log).values(row);
export const addLogIf = (orm: Orm, row: LogRow, condition: SQL | undefined) =>
  insertIf(orm, card_log, row, condition);

/** 這張卡有這樣的事件 */
export const hasEvent = (
  orm: Orm,
  seq: number,
  ...conditions: (SQL | undefined)[]
) =>
  exists(
    orm
      .select({ seq: card_step_events.seq })
      .from(card_step_events)
      .where(and(eq(card_step_events.card_seq, seq), ...conditions)),
  );
/** 同一批前面的事件真的寫了 */
export const isWritten = (
  orm: Orm,
  seq: number,
  { stepId, conditionId, ev, by, at }: NewEvent,
) =>
  hasEvent(
    orm,
    seq,
    eq(card_step_events.step_id, stepId),
    conditionId ? eq(card_step_events.condition_id, conditionId) : undefined,
    eq(card_step_events.ev, ev),
    eq(card_step_events.by_id, by),
    eq(card_step_events.at, at),
  );

// ---------- 流程發的通知 ----------
/** 同一件事只發一則；太長的截短 */
export const requestIdOf = (...parts: (string | number)[]) =>
  parts.join("_").slice(0, MAX_REQUEST_ID);
/** LIKE 用 ! 當跳脫字元 */
export const escapeLike = (text: string | number) =>
  String(text).replace(/[!%_]/g, (mark) => `!${mark}`);
/** 訊息的 request_id 是這幾段開頭；* 是任何字 */
export const isRequest = (...parts: (string | number)[]) =>
  sql`${messages.request_id} ilike ${`${parts.map((part) => (part === "*" ? "%" : escapeLike(part))).join("!_")}!_%`} escape '!'`;
/** 不用再回了：從「要你處理」拿掉 */
export const dismiss = (
  orm: Orm,
  at: string,
  isAsked: SQL | undefined,
  ...conditions: (SQL | undefined)[]
) =>
  orm
    .update(notifications)
    .set({ status: "acked", acked_at: at })
    .where(
      and(
        eq(notifications.status, "pending"),
        ...conditions,
        inArray(
          notifications.message_id,
          orm.select({ id: messages.id }).from(messages).where(isAsked),
        ),
      ),
    );
export const isFor = (ids: string[]) => anyOf(notifications.recipient_id, ids);
