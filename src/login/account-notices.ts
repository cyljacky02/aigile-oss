// 帳號的安全通知，例如「有人用密碼登入」。只給本人看：不發群組訊息，他的 AI 也看不到
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { type ApiEnv, invalid, type Person, type ReadJson } from "../api.ts";
import type { Orm } from "../db/client.ts";
import { account_notices } from "../db/schema.ts";

const SHOWN_MS = 30 * 24 * 60 * 60_000;

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  randId(prefix: string): string;
  requireHuman(me: Person): void;
}

export function accountNotices({ orm, readJson, randId, requireHuman }: Deps) {
  const isUnreadOf = (id: string) =>
    and(
      eq(account_notices.participant_id, id),
      isNull(account_notices.read_at),
    );
  /** id：同一件事只記一次時自己給 */
  async function add(
    person: string,
    kind: string,
    detail: string,
    id = randId("ntc"),
  ) {
    await orm
      .insert(account_notices)
      .values({
        id,
        participant_id: person,
        kind,
        detail: detail.slice(0, 200),
        created_at: Date.now(),
      })
      .onConflictDoNothing();
  }
  const routes = new Hono<ApiEnv>()
    .get("/api/me/notices", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const since = Date.now() - SHOWN_MS;
      const rows = await orm
        .select()
        .from(account_notices)
        .where(and(isUnreadOf(me.id), gt(account_notices.created_at, since)))
        .orderBy(desc(account_notices.created_at))
        .limit(50);
      const items = rows.map(({ id, kind, detail, created_at }) => ({
        id,
        kind,
        detail,
        createdAt: new Date(created_at).toISOString(),
      }));
      return c.json({ items });
    })
    .post("/api/me/notices/read", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const { ids } = await readJson(c.req.raw);
      if (!Array.isArray(ids) || ids.length > 100)
        throw invalid("ids 需為陣列（最多 100 個）");
      for (const id of ids)
        await orm
          .update(account_notices)
          .set({ read_at: Date.now() })
          .where(and(eq(account_notices.id, String(id)), isUnreadOf(me.id)));
      return c.json({ ok: true });
    });
  return { routes, add };
}
export type AccountNotices = ReturnType<typeof accountNotices>;
