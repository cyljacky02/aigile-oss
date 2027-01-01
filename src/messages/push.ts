// 推播通知：每台裝置自己開。只推三種：要你回覆、要你同意、輪到你；一般 @ 只留在平台上
import { and, asc, desc, eq, gt, isNull, or } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type ReadJson,
  type Viewer,
} from "../api.ts";
import { anyOf, type Orm } from "../db/client.ts";
import { devices, push_subscriptions as subs } from "../db/schema.ts";
import {
  allowedEndpoint,
  importVapid,
  sendPush,
  validKeys,
} from "./web-push.ts";
import { outsideTransaction } from "../request-transaction.ts";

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

const KEYS = {
  id: subs.id,
  endpoint: subs.endpoint,
  p256dh: subs.p256dh,
  auth: subs.auth,
};
type Subscription = Pick<typeof subs.$inferSelect, keyof typeof KEYS>;
interface VapidKeys {
  publicKey: string;
  key: CryptoKey;
  subject: string;
}

export interface PushConfig {
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  vapidSubject?: string;
  pushFetch?: typeof fetch; // 測試換成假的推播服務
}
interface Deps {
  orm: Orm;
  config: PushConfig;
  readJson: ReadJson;
  requireHuman(me: Viewer): void;
  randId(prefix: string): string;
  nowIso(): string;
}

export function push({
  orm,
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
  const deviceOfSub = and(
    eq(devices.id, subs.device_id),
    eq(devices.participant_id, subs.participant_id),
  );
  const signedIn = () =>
    and(isNull(devices.revoked_at), gt(devices.expires_at, Date.now()));
  const liveSubs = (ids: string[]) =>
    orm
      .select(KEYS)
      .from(subs)
      .innerJoin(devices, deviceOfSub)
      .where(and(anyOf(subs.participant_id, ids), signedIn()));
  const remove = (id: string) => orm.delete(subs).where(eq(subs.id, id));

  async function deliver(
    sub: Subscription,
    payload: PushContent,
    keys: VapidKeys,
  ) {
    const status = await outsideTransaction(() =>
      sendPush(sub, payload, keys, config.pushFetch || fetch),
    );
    if (status === 404 || status === 410) await remove(sub.id);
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
      const rows = await orm
        .select({
          id: subs.id,
          device_id: subs.device_id,
          label: subs.label,
          created_at: subs.created_at,
          endpoint: subs.endpoint,
        })
        .from(subs)
        .innerJoin(devices, eq(devices.id, subs.device_id))
        .where(and(eq(subs.participant_id, me.id), signedIn()))
        .orderBy(asc(subs.created_at));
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
      if (
        typeof p256dh !== "string" ||
        typeof auth !== "string" ||
        !validKeys(p256dh, auth)
      )
        throw invalid("推播訂閱資料不完整");
      const id = randId("push");
      await orm
        .delete(subs)
        .where(
          or(
            eq(subs.endpoint, endpoint),
            and(eq(subs.participant_id, me.id), eq(subs.device_id, deviceId)),
          ),
        );
      await orm.insert(subs).values({
        id,
        participant_id: me.id,
        device_id: deviceId,
        endpoint,
        p256dh,
        auth,
        label: clip(String(label || "").trim(), 60),
        created_at: nowIso(),
      });
      const extra = await orm
        .select({ id: subs.id })
        .from(subs)
        .where(eq(subs.participant_id, me.id))
        .orderBy(desc(subs.created_at), asc(subs.id))
        .offset(MAX_PER_PERSON);
      for (const old of extra) await remove(old.id);
      return c.json({ id });
    })
    .delete("/api/push/:id", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const { rowCount } = await orm
        .delete(subs)
        .where(
          and(eq(subs.id, c.req.param("id")), eq(subs.participant_id, me.id)),
        );
      if (!rowCount) throw new ApiError(404, "NOT_FOUND", "找不到這台裝置");
      return c.json({ ok: true });
    })
    .post("/api/push/test", async (c) => {
      const me = c.get("me");
      const deviceId = deviceOf(me);
      const keys = await requireVapid();
      // 只要這個人還有任何一台登入中的裝置，就試送這一台
      const [sub] = (await liveSubs([me.id])).length
        ? await orm
            .select(KEYS)
            .from(subs)
            .where(
              and(eq(subs.participant_id, me.id), eq(subs.device_id, deviceId)),
            )
        : [];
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
    const receivers = await liveSubs(participantIds);
    const results = await Promise.allSettled(
      receivers.map((sub) => deliver(sub, content, keys)),
    );
    for (const r of results)
      if (r.status === "rejected")
        console.error("push failed:", r.reason?.message);
  }
  return { routes, notify };
}

interface AskedDeps {
  /** push() 做好之後才有 */
  notify: ReturnType<typeof push>["notify"];
  background(work: () => Promise<unknown>): void;
  find(project: string): { name: string } | undefined;
}
type Asked = Omit<
  Parameters<typeof pushContent>[0],
  "projectName" | "projectPath"
> & { ids: string[]; project: string | null };
/** 要人回覆的訊息，推播到他開了通知的裝置。背景送，不擋回應 */
export const pushAsked =
  ({ notify, background, find }: AskedDeps) =>
  ({ ids, project, ...message }: Asked) => {
    if (!ids.length) return;
    const content = pushContent({
      ...message,
      projectName: (project && find(project)?.name) || "",
      projectPath: project ? `/p/${encodeURIComponent(project)}` : "/cross",
    });
    background(() => outsideTransaction(() => notify(ids, content)));
  };
