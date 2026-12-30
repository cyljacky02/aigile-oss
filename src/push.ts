// 推播通知：每台裝置自己開。只推三種：要你回覆、要你同意、輪到你；一般 @ 只留在平台上
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type ReadJson,
  type Row,
  type Viewer,
} from "./api.ts";
import {
  allowedEndpoint,
  importVapid,
  sendPush,
  validKeys,
} from "./web-push.js";
import { outsideTransaction } from "./request-transaction.js";

const MAX_PER_PERSON = 10;
const CARD_RE = /\b([A-Z][A-Z0-9]{1,9}-\d{1,7})\b/;
const FLOW_RE = /^(flowdoer_|flowv2_|flow_parent_)/; // 平台自動發的流程通知
const clip = (text: string, max: number) =>
  text.length > max ? text.slice(0, max - 1) + "…" : text;

export interface PushContent {
  title: string;
  body: string;
  url: string;
  tag: string;
}

/** 一則訊息要推出去的內容 */
export function pushContent(message: {
  messageId: string;
  text: string;
  requestId?: string | null;
  authorName: string;
  projectName: string;
  projectPath: string;
}): PushContent {
  const { messageId, text, requestId, authorName, projectName, projectPath } =
    message;
  const plain = String(text || "")
    .replace(/^\s*\[[^\]]{1,10}\]\s*/, "")
    .replace(/【[^】]*】/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const flow = FLOW_RE.test(requestId || "");
  const card = flow ? CARD_RE.exec(text)?.[1] : null;
  const kind = !flow
    ? "要你回覆"
    : /同意|點頭/.test(plain)
      ? "要你同意"
      : "輪到你";
  const where = card || projectName;
  return {
    title: where ? `${kind}：${where}` : kind,
    body: clip(`${authorName}：${plain}`, 160),
    url: `${projectPath}/messages${card ? `#card/${card}` : `#msg-${messageId}`}`,
    tag: messageId,
  };
}

type Subscription = Row<
  "push_subscriptions",
  "id" | "endpoint" | "p256dh" | "auth"
>;
type DeviceRow = Row<
  "push_subscriptions",
  "id" | "device_id" | "label" | "created_at" | "endpoint"
>;
interface VapidKeys {
  publicKey: string;
  key: CryptoKey;
  subject: string;
}

interface Deps {
  db: Db;
  config: {
    vapidPublicKey?: string;
    vapidPrivateKey?: string;
    vapidSubject?: string;
    pushFetch?: typeof fetch; // 測試換成假的推播服務
  };
  readJson: ReadJson;
  requireHuman(me: Viewer): void;
  randId(prefix: string): string;
  nowIso(): string;
}

export function push({
  db,
  config,
  readJson,
  requireHuman,
  randId,
  nowIso,
}: Deps) {
  const publicKey = String(config.vapidPublicKey || "").trim();
  const privateKey = String(config.vapidPrivateKey || "").trim();
  const subject =
    String(config.vapidSubject || "").trim() ||
    "https://github.com/alansid/aigile-oss";
  async function loadVapid(): Promise<VapidKeys | null> {
    if (!publicKey || !privateKey) return null;
    try {
      return {
        publicKey,
        key: await importVapid(publicKey, privateKey),
        subject,
      };
    } catch (e) {
      console.error("push disabled:", e instanceof Error ? e.message : e);
      return null;
    }
  }
  let vapidPromise: Promise<VapidKeys | null> | null = null;
  const vapid = () => (vapidPromise ??= loadVapid());

  // 推播跟著登入的裝置：那台登出或登入過期就不再送
  const liveSubs = (ids: string[]) =>
    db.all<Subscription>(
      `SELECT s.id, s.participant_id, s.endpoint, s.p256dh, s.auth FROM push_subscriptions s
    JOIN devices d ON d.id = s.device_id AND d.participant_id = s.participant_id
    WHERE s.participant_id IN (${ids.map(() => "?").join(",")}) AND d.revoked_at IS NULL AND d.expires_at > ?`,
      ...ids,
      Date.now(),
    );

  async function deliver(
    sub: Subscription,
    payload: PushContent,
    keys: VapidKeys,
  ) {
    const status = await outsideTransaction(() =>
      sendPush(sub, payload, keys, config.pushFetch || fetch),
    );
    if (status === 404 || status === 410)
      await db.run("DELETE FROM push_subscriptions WHERE id = ?", sub.id);
    return status;
  }

  function deviceOf(me: Viewer) {
    requireHuman(me);
    if (!me.deviceId)
      throw new ApiError(
        400,
        "PUSH_NEEDS_DEVICE",
        "請重新登入這台裝置後再開通知",
      );
    return me.deviceId;
  }
  async function requireVapid() {
    const keys = await vapid();
    if (!keys)
      throw new ApiError(503, "PUSH_DISABLED", "管理員還沒設定推播金鑰");
    return keys;
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/push", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const rows = await db.all<DeviceRow>(
        `SELECT s.id, s.device_id, s.label, s.created_at, s.endpoint FROM push_subscriptions s
      JOIN devices d ON d.id = s.device_id WHERE s.participant_id = ? AND d.revoked_at IS NULL AND d.expires_at > ? ORDER BY s.created_at`,
        me.id,
        Date.now(),
      );
      return c.json({
        publicKey: (await vapid()) ? publicKey : null,
        items: rows.map((row) => {
          const current = row.device_id === me.deviceId;
          return {
            id: row.id,
            label: row.label,
            createdAt: row.created_at,
            current,
            endpoint: current ? row.endpoint : undefined,
          };
        }),
      });
    })
    .post("/api/push", async (c) => {
      const me = c.get("me");
      const deviceId = deviceOf(me);
      await requireVapid();
      const { endpoint, keys, label } = await readJson(c.req.raw);
      if (
        typeof endpoint !== "string" ||
        endpoint.length > 1000 ||
        !allowedEndpoint(endpoint)
      )
        throw invalid("這個瀏覽器的推播服務不支援");
      const { p256dh, auth }: Record<string, unknown> = Object(keys);
      if (!validKeys(p256dh, auth)) throw invalid("推播訂閱資料不完整");
      const id = randId("push");
      await db.batch([
        [
          "DELETE FROM push_subscriptions WHERE endpoint = ? OR (participant_id = ? AND device_id = ?)",
          [endpoint, me.id, deviceId],
        ],
        [
          "INSERT INTO push_subscriptions (id, participant_id, device_id, endpoint, p256dh, auth, label, created_at) VALUES (?,?,?,?,?,?,?,?)",
          [
            id,
            me.id,
            deviceId,
            endpoint,
            p256dh,
            auth,
            clip(String(label || "").trim(), 60),
            nowIso(),
          ],
        ],
      ]);
      const all = await db.all<Row<"push_subscriptions", "id">>(
        "SELECT id FROM push_subscriptions WHERE participant_id = ? ORDER BY created_at DESC, id",
        me.id,
      );
      for (const old of all.slice(MAX_PER_PERSON))
        await db.run("DELETE FROM push_subscriptions WHERE id = ?", old.id);
      return c.json({ id });
    })
    .delete("/api/push/:id", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const { changes } = await db.run(
        "DELETE FROM push_subscriptions WHERE id = ? AND participant_id = ?",
        c.req.param("id"),
        me.id,
      );
      if (!changes) throw new ApiError(404, "NOT_FOUND", "找不到這台裝置");
      return c.json({ ok: true });
    })
    .post("/api/push/test", async (c) => {
      const me = c.get("me");
      const deviceId = deviceOf(me);
      const keys = await requireVapid();
      const sub =
        (await liveSubs([me.id])).length > 0 &&
        (await db.get<Subscription>(
          "SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE participant_id = ? AND device_id = ?",
          me.id,
          deviceId,
        ));
      if (!sub) throw new ApiError(404, "NOT_FOUND", "這台裝置還沒開通知");
      const status = await deliver(
        sub,
        {
          title: "通知已開好",
          body: "之後輪到你、要你回覆或同意時，會在這裡通知你。",
          url: "/",
          tag: "push-test",
        },
        keys,
      ).catch(() => 0);
      if (status < 200 || status >= 300)
        throw new ApiError(
          502,
          "PUSH_FAILED",
          "推播服務沒有收下，請關掉通知再開一次",
        );
      return c.json({ ok: true });
    });

  /** 送給這些人所有開了通知的裝置；失敗只記錄，不影響發訊息 */
  async function notify(participantIds: string[], content: PushContent) {
    if (!participantIds.length) return;
    const keys = await vapid();
    if (!keys) return;
    const subs = await liveSubs(participantIds);
    const results = await Promise.allSettled(
      subs.map((sub) => deliver(sub, content, keys)),
    );
    for (const r of results)
      if (r.status === "rejected")
        console.error("push failed:", r.reason?.message);
  }
  return { routes, notify };
}
