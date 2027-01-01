// 把排好的一筆送出去：通知人、通知外面的系統、呼叫 API。至少送一次，帶同一個編號讓對方去重
import { and, eq, ne, sql } from "drizzle-orm";
import { failureOf } from "../../db/client.ts";
import { flow_runs as runs } from "../../db/schema.ts";
import { callbackPath } from "./flow-callbacks.ts";
import {
  type Connection,
  type FlowSettings,
  isPaused,
  type Target,
} from "./flow-connection-store.ts";
import { cardLink, type FlowDeliveries, RETRY_MS } from "./flow-deliveries.ts";
import type { DeliveryStore } from "./flow-delivery-store.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { EVENT_NAMES, readText, usesField } from "./flow-payload.ts";
import type { FlowRequests, Outcome } from "./flow-request.ts";
import type { FlowRunNotices } from "./flow-run-notices.ts";
import type { FlowRunRecords, Run, RunContext } from "./flow-run-records.ts";
import type { FlowRunResults } from "./flow-run-results.ts";
import { parseList } from "../../access/permission-lists.ts";

const MINUTE = 60_000;
const MAX_ERROR = 100;

/** 通知對象；skip 是「輪到你」已經叫醒的那位，不用再通知 */
export type Recipient = Target & { skip?: string };
type Context = RunContext & { settings: FlowSettings };
const stopped = (error: string): Outcome => ({ ok: false, error, stop: true });
/** 這條連線現在為什麼不能用；可以用是 null */
export function whyUnusable(
  { on }: FlowSettings,
  connection: Connection | null | undefined,
) {
  if (!on) return "專案沒有打開對外連線與腳本";
  if (!connection) return "連線被刪掉了";
  return isPaused(connection) ? `連線「${connection.name}」暫停中` : null;
}

export function flowRunSender({
  orm,
  sign,
  nowIso,
  peopleMap,
  cardKey,
  records,
  notices,
  results,
  requests,
  deliveries,
  noteResult,
}: Pick<
  FlowOutsideDeps,
  "orm" | "sign" | "nowIso" | "peopleMap" | "cardKey"
> & {
  records: FlowRunRecords;
  notices: FlowRunNotices;
  results: FlowRunResults;
  requests: FlowRequests;
  deliveries: DeliveryStore;
  noteResult: FlowDeliveries["noteResult"];
}) {
  /** 決策點做完了，寫選了什麼；其他的是 null */
  async function decidedLabel(run: Run, context: Context) {
    const { step } = context;
    if (run.kind !== "notify" || step.kind !== "decision" || run.ev !== "done")
      return null;
    const { optionId } = await records.lastValue(context, "choose");
    const options = step.decision?.options ?? [];
    const label = options.find(({ id }) => id === (optionId ?? ""))?.label;
    return label ? `決定後（選了「${label}」）` : "決定後";
  }
  /** 沒有人要通知是 null */
  async function notifyPeople(
    run: Run,
    { card, step }: Context,
    to: Recipient,
    eventName: string | undefined,
  ): Promise<Outcome | null> {
    const isGroup = to.kind === "group";
    try {
      const everyone = isGroup ? [] : await notices.resolve(card, to);
      const people = everyone.filter(({ id }) => id !== to.skip);
      if (everyone.length && !people.length) return null;
      if (!isGroup && !people.length) return stopped("找不到要通知的人");
      const isSent = await notices.send(card, people, {
        text: `[通知] ${cardKey(card)}「${step.name}」${eventName}（流程設定的通知）`,
        requestId: `flowhook_${run.id}`,
      });
      return isSent ? { ok: true } : stopped("沒有合適的人可以代發");
    } catch (error) {
      const why = readText((error as Error).message, MAX_ERROR);
      return { ok: false, error: why || "發不出去" };
    }
  }
  async function callConnection(
    run: Run,
    context: Context,
    connection: Connection,
    eventLabel: string | null,
  ) {
    const { card, step, settings } = context;
    const { base, sendTitle } = settings;
    const usesDoer = usesField(connection, "doer");
    const people =
      usesDoer || usesField(connection, "owner") ? await peopleMap({}) : null;
    const doer = usesDoer ? await records.lastValue(context, "assign") : null;
    const nameOf = (id?: string | null) =>
      people?.get(id as string)?.name || "";
    const key = cardKey(card);
    const { auto } = step;
    const needsReply =
      run.kind === "api" && auto?.type === "api" && auto.reply === "callback";
    const extra =
      needsReply && base
        ? { callback: `${base}${await callbackPath(sign, run.id)}` }
        : undefined;
    const outcome = await requests.send(
      connection,
      base,
      {
        id: run.id,
        type: run.kind,
        event: run.ev,
        card: key,
        step: step.name,
        status: card.status,
        link: cardLink(base, key),
        at: nowIso(),
        title: card.title,
        sendTitle,
        owner: nameOf(card.owner_id),
        doer: nameOf(doer?.to),
        ...(eventLabel ? { eventLabel } : {}),
      },
      extra,
    );
    await keepRecord(run, context, connection, outcome);
    return outcome;
  }
  /** 紀錄寫不進去不影響流程 */
  async function keepRecord(
    run: Run,
    { card }: Context,
    connection: Connection,
    outcome: Outcome,
  ) {
    const isLast = outcome.ok || outcome.stop || run.tries >= run.max_tries;
    const failed = isLast ? "failed" : "queued";
    try {
      const delivery = {
        id: run.id,
        project: card.project,
        conn_id: connection.id,
        conn_name: connection.name,
        kind: run.kind,
        event: run.ev,
        card_seq: card.seq,
        card_key: cardKey(card),
        state: outcome.ok ? "ok" : failed,
        tries: run.tries,
        created_at: run.created_at,
      };
      await deliveries.record(delivery, outcome);
      if (isLast) await noteResult(card.project, connection, outcome);
    } catch (error) {
      console.error("flow delivery history failed:", failureOf(error));
    }
  }
  /** 拿來送，算一次；被別人拿走、已經結束的是 null */
  async function claim(id: string) {
    const now = Date.now();
    const [run] = await orm
      .update(runs)
      .set({
        state: "sending",
        tries: sql`${runs.tries} + 1`,
        next_at: now + RETRY_MS,
        updated_at: now,
      })
      .where(
        and(eq(runs.id, id), eq(runs.state, "queued"), ne(runs.kind, "script")),
      )
      .returning();
    return (run as Run | undefined) ?? null;
  }

  async function send(id: string) {
    const run = await claim(id);
    if (!run) return;
    const context = await records.contextOf(run);
    if (!context) {
      await results.finish(run, "failed", "卡片或步驟不見了");
      return;
    }
    const { step, settings } = context;
    if (run.kind === "api" && !(await records.isCurrent(context, run))) {
      await results.finish(run, "failed", "這一步已經作廢");
      return;
    }
    const to = run.kind === "notify" ? parseList<Recipient>(run.ref) : null;
    const label = await decidedLabel(run, context);
    let outcome: Outcome | null;
    if (to && to.kind !== "conn") {
      const eventName = label ?? EVENT_NAMES[run.ev];
      outcome = await notifyPeople(run, context, to, eventName);
    } else {
      const target = to ? to.id : run.ref;
      const connection = settings.conns.find((each) => each.id === target);
      const why = whyUnusable(settings, connection);
      outcome =
        why || !connection
          ? stopped(why ?? "")
          : await callConnection(run, context, connection, label);
    }
    if (!outcome) {
      await results.finish(run, "ok", "");
      return;
    }
    if (!outcome.ok) {
      await results.fail(run, outcome.error ?? "", outcome.stop);
      return;
    }
    const { auto } = step;
    if (
      run.kind === "api" &&
      auto?.type === "api" &&
      auto.reply === "callback"
    ) {
      // 回報可能比回應先到：還在送的才改成等
      const now = Date.now();
      await orm
        .update(runs)
        .set({
          state: "waiting",
          next_at: now + auto.timeoutMin * MINUTE,
          result: null,
          updated_at: now,
        })
        .where(and(eq(runs.id, run.id), eq(runs.state, "sending")));
      return;
    }
    const note = run.kind === "api" ? `對方回 ${outcome.status}` : "";
    await results.finish(run, "ok", note);
  }
  return { send };
}
export type FlowRunSender = ReturnType<typeof flowRunSender>;
