// 專案的事（卡片、審查、訊息）送給訂閱的連線。先排隊，排程再送；送之前重看一次設定，改過的就不送。
// 卡片和審查的由資料庫排進來（src/db/extras.sql），訊息的跟著訊息一起存
import { and, desc, eq, gte, inArray, isNotNull, ne } from "drizzle-orm";
import type { Statement } from "../../api.ts";
import { asStatement } from "../../db/client.ts";
import { cards, flow_deliveries, messages } from "../../db/schema.ts";
import {
  type Connection,
  type FlowConnectionStore,
  isNotifying,
  matchesCard,
  methodOf,
  triesOf,
} from "./flow-connection-store.ts";
import {
  type Delivery,
  type DeliveryStore,
  expiredBefore,
} from "./flow-delivery-store.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { usesField } from "./flow-payload.ts";
import type { FlowRequests, Outcome } from "./flow-request.ts";
import { parseList } from "../../access/permission-lists.ts";

export const RETRY_MS = 10 * 60_000;
/** 連續失敗幾筆就自動暫停 */
const MAX_FAILURES = 3;

/** 排隊時記下的，那時候的卡片和網址 */
interface EventInput {
  messageId?: string;
  title?: string;
  status?: string;
  ownerId?: string | null;
  endpoint?: string;
  at?: string;
}
/** 再送一次時記下的，內容照原本的 */
export interface ReplayInput {
  payload: Record<string, unknown>;
  targetHash: string;
  method: string;
}
const stopped = (error: string): Outcome => ({ ok: false, error, stop: true });
const eventOf = (text: string) => {
  if (text.startsWith("[需確認]")) return "message.ask";
  return text.startsWith("[受阻]") ? "message.blocked" : null;
};
/** 卡片的網址 */
export const cardLink = (base?: string, key?: string | null) =>
  base ? `${base}/#card/${encodeURIComponent(key || "")}` : "";

export function flowDeliveries({
  orm,
  sha256,
  cardKey,
  peopleMap,
  nowIso,
  store,
  deliveries,
  requests,
}: Pick<
  FlowOutsideDeps,
  "orm" | "sha256" | "cardKey" | "peopleMap" | "nowIso"
> & {
  store: FlowConnectionStore;
  deliveries: DeliveryStore;
  requests: FlowRequests;
}) {
  async function cardOf(seq: number | null, project: string) {
    if (!seq) return null;
    const [card] = await orm
      .select()
      .from(cards)
      .where(and(eq(cards.seq, seq), eq(cards.project, project)));
    return card ?? null;
  }
  /** 最近幾筆都失敗。手動打開之前的不算 */
  async function keepsFailing(project: string, connection: Connection) {
    const since = Math.max(connection.resumedAt || 0, expiredBefore());
    const recent = await orm
      .select({ state: flow_deliveries.state })
      .from(flow_deliveries)
      .where(
        and(
          eq(flow_deliveries.project, project),
          eq(flow_deliveries.conn_id, connection.id),
          inArray(flow_deliveries.state, ["ok", "failed"]),
          isNotNull(flow_deliveries.request),
          ne(flow_deliveries.kind, "test"),
          gte(flow_deliveries.created_at, since),
        ),
      )
      .orderBy(desc(flow_deliveries.created_at), desc(flow_deliveries.id))
      .limit(MAX_FAILURES);
    return (
      recent.length === MAX_FAILURES &&
      recent.every(({ state }) => state === "failed")
    );
  }
  /** 這條連線最後的結果；一直失敗又設了自動暫停的，暫停它 */
  async function noteResult(
    project: string,
    connection: Connection,
    outcome: Outcome,
  ) {
    const { id, name, autoPause } = connection;
    await store.recordResult(project, id, outcome.ok, outcome.error);
    if (outcome.ok || !autoPause || !outcome.request) return;
    if (!(await keepsFailing(project, connection))) return;
    if (await store.pauseFailing(project, id))
      await store.record(
        project,
        { id: "system" },
        `連線「${name}」連續 3 筆失敗，已自動暫停`,
      );
  }

  /** 要跟訊息一起存的：每條訂閱的連線一筆 */
  async function messageStatements(
    project: string,
    id: string,
    text: string,
    cardSeq: number | null,
  ): Promise<Statement[]> {
    const event = eventOf(text);
    if (!event || !project) return [];
    const { on, conns } = await store.read(project);
    if (!on) return [];
    const subscribed = conns.filter(
      (each) => isNotifying(each) && each.subscriptions?.includes(event),
    );
    if (!subscribed.length) return [];
    const card = await cardOf(cardSeq, project);
    const statements: Statement[] = [];
    for (const connection of subscribed) {
      if (!matchesCard(connection, card)) continue;
      const input: EventInput = {
        messageId: id,
        title: card?.title,
        status: card?.status,
        ownerId: card?.owner_id,
        endpoint: connection.urlEnc,
        at: nowIso(),
      };
      const insert = deliveries.queue({
        id: `msgdlv_${await sha256(`${id}|${connection.id}`)}`,
        project,
        conn_id: connection.id,
        conn_name: connection.name,
        kind: "event",
        event,
        card_seq: card?.seq ?? null,
        card_key: card && cardKey(card),
        max_tries: triesOf(connection),
        input,
      });
      statements.push(asStatement(insert));
    }
    return statements;
  }

  async function sendEvent(
    delivery: Delivery,
    connection: Connection,
    key: string | null,
    base?: string,
  ) {
    const input = parseList<EventInput>(delivery.input ?? undefined);
    const { ownerId, messageId } = input;
    const people =
      usesField(connection, "owner") && ownerId ? await peopleMap({}) : null;
    let message = "";
    if (usesField(connection, "message") && messageId) {
      const [found] = await orm
        .select({ text: messages.text })
        .from(messages)
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.project, delivery.project),
          ),
        );
      message = found?.text || "";
    }
    return requests.send(connection, base, {
      id: delivery.id,
      type: "event",
      event: delivery.event,
      card: key || "",
      status: input.status || "",
      title: input.title || "",
      owner: people?.get(ownerId as string)?.name || "",
      message,
      at: input.at || new Date(delivery.created_at).toISOString(),
      link: key ? cardLink(base, key) : "",
    });
  }
  function replay(delivery: Delivery, connection: Connection, base?: string) {
    const saved = parseList<ReplayInput>(delivery.input ?? undefined);
    return methodOf(connection) === saved.method
      ? requests.post(
          connection,
          base,
          saved.payload,
          delivery.id,
          saved.targetHash,
        )
      : stopped("連線方法已變更，原紀錄不能重送");
  }
  /** 送一筆。拿不到的是別人在送，或還沒到時間 */
  async function send(id: string, now = Date.now()) {
    const isMine = await deliveries.claim(id, now, RETRY_MS);
    const delivery = await deliveries.find(id);
    if (!delivery) return;
    const { project, card_seq, tries, max_tries } = delivery;
    if (!isMine) {
      const isStuck =
        delivery.state === "sending" &&
        (delivery.next_at ?? 0) <= now &&
        tries >= max_tries;
      if (isStuck)
        await deliveries.finish(
          delivery,
          { ok: false, error: "送到一半中斷" },
          delivery.card_key,
          null,
        );
      return;
    }
    const { on, conns, base } = await store.read(project);
    const connection = conns.find((each) => each.id === delivery.conn_id);
    const card = await cardOf(card_seq, project);
    const key = delivery.card_key || (card && cardKey(card));
    let outcome: Outcome;
    if (!on || !connection || !isNotifying(connection))
      outcome = stopped("連線已暫停或刪除");
    else if (delivery.kind === "replay")
      outcome = await replay(delivery, connection, base);
    else {
      const { endpoint } = parseList<EventInput>(delivery.input ?? undefined);
      const isSame =
        connection.subscriptions?.includes(delivery.event) &&
        matchesCard(connection, card) &&
        (!card_seq || card) &&
        endpoint === connection.urlEnc;
      outcome = isSame
        ? await sendEvent(delivery, connection, key, base)
        : stopped("卡片或事件訂閱已變更");
    }
    const canRetry = !outcome.ok && !outcome.stop && tries < max_tries;
    const nextAt = canRetry ? now + RETRY_MS : null;
    const isSaved = await deliveries.finish(delivery, outcome, key, nextAt);
    if (isSaved && connection && outcome.request && !nextAt)
      await noteResult(project, connection, outcome);
  }
  return { send, noteResult, messageStatements };
}
export type FlowDeliveries = ReturnType<typeof flowDeliveries>;
