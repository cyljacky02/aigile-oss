// 完成又驗收滿 7 天的卡自動封存。流程走完的卡不另外驗收，照一樣的天數
import {
  and,
  eq,
  gte,
  ilike,
  isNotNull,
  isNull,
  lt,
  lte,
  sql,
} from "drizzle-orm";
import type { Db, RequestScope, Statement } from "./api.ts";
import * as cardState from "./card-state.js";
import { anyOf, type Orm } from "./db/client.ts";
import { app_settings, card_flows, cards } from "./db/schema.ts";

const DAYS = 7;
const LAST_RUN = "archive_at"; // app_settings

interface Deps {
  orm: Orm;
  /** 只給 card-state.js 組好的 SQL 用：卡片狀態的寫入都從那裡來 */
  db: Db;
  /** 讀卡片時順便封存，全站最多多久一次 */
  everyMs: number;
  /** 補送沒送成的「前置卡都完成」通知 */
  retryNotices(ctx: Partial<RequestScope>): Promise<unknown>;
}

function isOn(value: string) {
  try {
    return !!(JSON.parse(value) as { on?: unknown }).on;
  } catch {
    return false;
  }
}

export function cardArchive({ orm, db, everyMs, retryNotices }: Deps) {
  /** 封存到期的卡，回傳幾張 */
  async function run() {
    const now = Date.now();
    const cutoff = new Date(now - DAYS * 86400_000).toISOString();
    const done = eq(cards.status, "已完成");
    const verified = await orm
      .select({ seq: cards.seq })
      .from(cards)
      .where(
        and(
          done,
          isNotNull(cards.verified_by),
          lte(sql`coalesce(${cards.verified_at}, ${cards.done_at})`, cutoff),
        ),
      );
    const settings = await orm
      .select()
      .from(app_settings)
      .where(
        and(gte(app_settings.key, "flowV2:"), lt(app_settings.key, "flowV2;")),
      );
    const flowProjects = settings
      .filter(({ value }) => isOn(value))
      .map(({ key }) => key.slice("flowV2:".length));
    const finished = flowProjects.length
      ? await orm
          .select({ seq: cards.seq })
          .from(cards)
          .innerJoin(card_flows, eq(card_flows.card_seq, cards.seq))
          .where(
            and(
              ilike(card_flows.state, '{"column":"已完成"%'),
              done,
              isNull(cards.verified_by),
              lte(cards.done_at, cutoff),
              anyOf(cards.project, flowProjects),
            ),
          )
      : [];
    const due = [...verified, ...finished];
    if (!due.length) return 0;
    const reason = {
      by: "system",
      via: "系統",
      text: `系統自動封存（完成滿 ${DAYS} 天）`,
    };
    const at = new Date(now).toISOString();
    await db.batch(
      due.flatMap((card) => {
        const { update, log } = cardState.transition(card, "已封存", reason, {
          at,
          where: ["seq = ? AND status = '已完成'", [card.seq]],
        });
        return [update, log] as Statement[];
      }),
    );
    return due.length;
  }

  /** 上次執行時間放在資料庫：同時跑幾份程式也只有一份會做 */
  async function isDue() {
    const [last] = await orm
      .select()
      .from(app_settings)
      .where(eq(app_settings.key, LAST_RUN));
    const now = Date.now();
    if (now - Number(last?.value ?? 0) < everyMs) return false;
    await orm
      .insert(app_settings)
      .values({ key: LAST_RUN, value: `${now}` })
      .onConflictDoUpdate({
        target: app_settings.key,
        set: { value: sql`excluded.value` },
      });
    return true;
  }
  let checkedAt = 0;
  /** 每次讀卡片都會叫；失敗只記錄，不影響讀取 */
  async function runIfDue(ctx: Partial<RequestScope>) {
    if (Date.now() - checkedAt < everyMs) return;
    checkedAt = Date.now();
    const quietly = async (name: string, work: () => Promise<unknown>) => {
      try {
        return await work();
      } catch (error) {
        console.error(name, error instanceof Error ? error.message : error);
        return false;
      }
    };
    if (!(await quietly("archive due", isDue))) return;
    await quietly("autoArchive", run);
    await quietly("retryUnblocks", () => retryNotices(ctx));
  }
  return { run, runIfDue };
}
