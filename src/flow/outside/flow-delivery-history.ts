// 投遞紀錄的畫面：負責人看得到內容、可以再送一次；一般成員只看得到沒暫停的連線有沒有送到
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  invalid,
  type Person,
  type RequestScope,
} from "../../api.ts";
import { anyOf } from "../../db/client.ts";
import { flow_deliveries as deliveries } from "../../db/schema.ts";
import type { ConnectionAccess } from "./flow-connection-access.ts";
import {
  findConnection,
  type FlowConnectionStore,
  type FlowSettings,
  isNotifying,
  isPaused,
  methodOf,
} from "./flow-connection-store.ts";
import type { FlowDeliveries, ReplayInput } from "./flow-deliveries.ts";
import type { SavedRequest } from "./flow-delivery-mask.ts";
import {
  type Delivery,
  type DeliveryStore,
  expiredBefore,
} from "./flow-delivery-store.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { parseList } from "../../access/permission-lists.ts";

const PAGE = 20;
/** 時間:代號，上一頁最後一筆 */
const CURSOR = /^(\d{13}):([\w-]{6,80})$/;
const cannotReplay = (message: string) =>
  new ApiError(409, "CANNOT_REPLAY", message);

type Listed = Pick<
  Delivery,
  | "id"
  | "conn_id"
  | "conn_name"
  | "kind"
  | "event"
  | "state"
  | "card_key"
  | "tries"
  | "replayable"
  | "updated_at"
>;
/** 送完了、內容沒被遮過、連線還在用 */
const canReplay = (delivery: Listed, { on, conns }: FlowSettings) =>
  ["notify", "event", "replay"].includes(delivery.kind) &&
  delivery.replayable === 1 &&
  ["ok", "failed"].includes(delivery.state) &&
  on &&
  conns.some((each) => each.id === delivery.conn_id && isNotifying(each));

function viewOf(delivery: Listed, settings: FlowSettings, isFull: boolean) {
  const { id, state, card_key, updated_at } = delivery;
  const at = new Date(updated_at).toISOString();
  const summary = { id, state, card: card_key, at };
  if (!isFull) return summary;
  const { kind, event, conn_name, tries } = delivery;
  return {
    ...summary,
    kind,
    event,
    name: conn_name,
    tries,
    canReplay: canReplay(delivery, settings),
  };
}

export function deliveryHistory({
  orm,
  ready,
  decrypt,
  sha256,
  randId,
  background,
  store,
  access,
  deliveries: saved,
  send,
}: Pick<
  FlowOutsideDeps,
  "orm" | "ready" | "decrypt" | "sha256" | "randId" | "background"
> & {
  store: FlowConnectionStore;
  access: ConnectionAccess;
  deliveries: DeliveryStore;
  send: FlowDeliveries["send"];
}) {
  async function list(
    ctx: RequestScope,
    me: Person,
    project: string,
    { searchParams }: URL,
  ) {
    access.assertIn(me, project);
    await ready();
    const isFull = await access.canManage(ctx, me, project);
    const settings = await store.read(project);
    const visible = settings.conns
      .filter((each) => !isPaused(each))
      .map(({ id }) => id);
    const connection = searchParams.get("connection");
    const before = searchParams.get("before");
    const isHidden = !!connection && !visible.includes(connection);
    if (!isFull && (!visible.length || isHidden))
      return { items: [], next: null };
    const cursor = before ? CURSOR.exec(before) : null;
    if (before && !cursor) throw invalid("紀錄游標格式不對");
    const rows = await orm
      .select({
        id: deliveries.id,
        conn_id: deliveries.conn_id,
        conn_name: deliveries.conn_name,
        kind: deliveries.kind,
        event: deliveries.event,
        state: deliveries.state,
        card_key: deliveries.card_key,
        tries: deliveries.tries,
        replayable: deliveries.replayable,
        updated_at: deliveries.updated_at,
        created_at: deliveries.created_at,
      })
      .from(deliveries)
      .where(
        and(
          eq(deliveries.project, project),
          gte(deliveries.created_at, expiredBefore()),
          connection ? eq(deliveries.conn_id, connection) : undefined,
          isFull ? undefined : anyOf(deliveries.conn_id, visible),
          cursor
            ? sql`(${deliveries.created_at}, ${deliveries.id}) < (${Number(cursor[1])}, ${cursor[2]})`
            : undefined,
        ),
      )
      .orderBy(desc(deliveries.created_at), desc(deliveries.id))
      .limit(PAGE + 1);
    const last = rows.length > PAGE ? rows[PAGE - 1] : null;
    return {
      items: rows.slice(0, PAGE).map((row) => viewOf(row, settings, isFull)),
      next: last ? `${last.created_at}:${last.id}` : null,
    };
  }
  async function findIn(project: string, id: string) {
    const delivery = await saved.find(id);
    if (
      !delivery ||
      delivery.project !== project ||
      delivery.created_at < expiredBefore()
    )
      throw new ApiError(404, "NOT_FOUND", "找不到這筆紀錄");
    return delivery;
  }
  /** 排一筆新的，內容跟原本一樣；網址、方法換過的不行 */
  async function replay(project: string, delivery: Delivery) {
    const settings = await store.read(project);
    const request = parseList<Partial<SavedRequest>>(
      delivery.request ?? undefined,
    );
    const { target_hash } = delivery;
    if (!canReplay(delivery, settings) || !request.body || !target_hash)
      throw cannotReplay("這筆紀錄不能再送一次");
    const connection = findConnection(settings, delivery.conn_id);
    const target = await sha256(await decrypt(connection.urlEnc));
    if (target !== target_hash || methodOf(connection) !== request.method)
      throw cannotReplay("連線網址或方法已變更，原紀錄不能重送");
    const id = randId("dlv");
    const input: ReplayInput = {
      payload: request.body as ReplayInput["payload"],
      targetHash: target_hash,
      method: request.method,
    };
    await saved.queue({
      id,
      project,
      conn_id: connection.id,
      conn_name: connection.name,
      kind: "replay",
      event: delivery.event,
      card_seq: delivery.card_seq,
      card_key: delivery.card_key,
      max_tries: 1,
      input,
    });
    background(() => send(id));
    return { id, state: "queued" };
  }

  const path = "/api/projects/:id/flow-ext/deliveries";
  const routes = new Hono<ApiEnv>()
    .get(path, async (c) => {
      const project = access.projectOf(c);
      const url = new URL(c.req.url);
      return c.json(await list(c.get("ctx"), c.get("me"), project, url));
    })
    .get(`${path}/:deliveryId`, async (c) => {
      const project = await access.openToManage(c);
      const delivery = await findIn(project, c.req.param("deliveryId"));
      const { request, response, status, ms, error } = delivery;
      return c.json({
        ...viewOf(delivery, await store.read(project), true),
        request: request ? parseList(request) : null,
        response,
        status,
        ms,
        error,
      });
    })
    .post(`${path}/:deliveryId/replay`, async (c) => {
      const project = await access.openToManage(c);
      const delivery = await findIn(project, c.req.param("deliveryId"));
      return c.json(await replay(project, delivery));
    });
  return { routes };
}
