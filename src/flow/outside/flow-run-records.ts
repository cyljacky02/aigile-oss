// 自動步驟和通知每跑一次是一筆 flow_runs。這裡放卡片那邊的紀錄：步驟事件、卡片紀錄，和這一筆現在還算不算
import { and, asc, desc, eq } from "drizzle-orm";
import {
  card_flows,
  card_log,
  card_step_events,
  cards,
  flow_runs,
} from "../../db/schema.ts";
import type { FlowConnectionStore } from "./flow-connection-store.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import type { NewStep } from "../flow-types.ts";
import { autoState, resetsOf } from "../state/flow-progress.ts";
import { parseList } from "../../access/permission-lists.ts";

const MAX_LOG = 500;
/** 還沒有結果的 */
export const OPEN_STATES = ["queued", "sending", "waiting"];

export type Card = typeof cards.$inferSelect;
export type Run = typeof flow_runs.$inferSelect;
export interface RunContext {
  card: Card;
  step: NewStep;
}
interface NewEvent {
  condition?: string;
  value?: unknown;
  reason?: string | null;
  by?: string;
}

export function flowRunRecords({
  orm,
  nowIso,
  store,
}: Pick<FlowOutsideDeps, "orm" | "nowIso"> & { store: FlowConnectionStore }) {
  async function addEvent(
    card: Card,
    step: string,
    ev: string,
    { condition, value, reason, by = "system" }: NewEvent = {},
  ) {
    await orm.insert(card_step_events).values({
      card_seq: card.seq,
      step_id: step,
      condition_id: condition ?? null,
      ev,
      value: value === undefined ? null : JSON.stringify(value),
      reason: reason ?? null,
      by_id: by,
      at: nowIso(),
    });
  }
  async function addLog(card: Card, line: string, by = "system", via = "系統") {
    await orm.insert(card_log).values({
      card_seq: card.seq,
      at: nowIso(),
      by_id: by,
      via,
      text: line.slice(0, MAX_LOG),
    });
  }
  /** 這一步「要交」的都算交了 */
  async function giveItems(
    card: Card,
    step: NewStep,
    value: string,
    by?: string,
  ) {
    for (const condition of step.conditions.pass) {
      const { id } = condition;
      const items = ("items" in condition && condition.items) || [];
      let written = 0;
      for (const { key, label } of items) {
        const ref = key === "written" ? `written:${++written}` : key;
        const item = { key, ref, ...(label ? { label } : {}), value };
        await addEvent(card, step.id, "report", {
          condition: id,
          value: item,
          by,
        });
      }
    }
  }
  /** 這一筆的卡片、步驟和專案設定。流程看卡片鎖住的那一版；不見了是 null */
  async function contextOf({ card_seq, step_id }: Run) {
    const [card] = await orm
      .select()
      .from(cards)
      .where(eq(cards.seq, card_seq));
    if (!card) return null;
    const [lock] = await orm
      .select({ snapshot: card_flows.snapshot })
      .from(card_flows)
      .where(eq(card_flows.card_seq, card.seq));
    const { steps } = parseList<{ steps?: NewStep[] }>(lock?.snapshot);
    const step = steps?.find((each) => each.id === step_id);
    if (!step) return null;
    return { card, step, settings: await store.read(card.project) };
  }
  /** 這一步現在跑的是不是這一筆。退回、改選、再跑之後，舊的結果不算 */
  async function isCurrent({ card, step }: RunContext, run: Run) {
    const events = await orm
      .select()
      .from(card_step_events)
      .where(eq(card_step_events.card_seq, card.seq))
      .orderBy(asc(card_step_events.seq));
    const state: { state: string; run: string | null } = autoState(
      step,
      events,
      resetsOf(events),
    );
    return state.state === "running" && state.run === run.id;
  }
  /** 這一步最近一次發生這件事的內容 */
  async function lastValue({ card, step }: RunContext, ev: string) {
    const [last] = await orm
      .select({ value: card_step_events.value })
      .from(card_step_events)
      .where(
        and(
          eq(card_step_events.card_seq, card.seq),
          eq(card_step_events.step_id, step.id),
          eq(card_step_events.ev, ev),
        ),
      )
      .orderBy(desc(card_step_events.seq))
      .limit(1);
    return parseList<{ optionId?: string; to?: string }>(
      last?.value ?? undefined,
    );
  }
  async function findRun(id: string) {
    const [run] = await orm
      .select()
      .from(flow_runs)
      .where(eq(flow_runs.id, id));
    return run as Run | undefined;
  }
  return {
    addEvent,
    addLog,
    giveItems,
    contextOf,
    isCurrent,
    lastValue,
    findRun,
  };
}
export type FlowRunRecords = ReturnType<typeof flowRunRecords>;
