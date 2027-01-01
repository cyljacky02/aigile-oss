// 權限、成員、專案放在記憶體，別台伺服器隨時可能改。每個請求開始時看一次這幾筆設定是不是同一個版本，
// 換過才重讀，所以收回權限在每一台都馬上生效。
// 版本用 PostgreSQL 自己記的（xmin 是哪個交易寫的，ctid 是存在哪裡），寫入的地方不用做任何事，名單多大都一樣快
import { sql } from "drizzle-orm";
import { anyOf, type Orm } from "../db/client.ts";
import { app_settings } from "../db/schema.ts";

/**
 * watched：設定的 key → 它換過時要做的事。
 * alsoRead：每個請求開始時都要看內容的設定，順便一起讀，少等資料庫一次
 */
export function sharedChanges(
  orm: Orm,
  watched: Record<string, () => void>,
  alsoRead: string[],
) {
  const keys = Object.keys(watched);
  const seen = new Map<string, string>();
  /** 回傳 alsoRead 的內容 */
  return async function sync() {
    const rows = await orm
      .select({
        key: app_settings.key,
        version: sql<string>`${app_settings}.xmin || '/' || ${app_settings}.ctid`,
        value: sql<
          string | null
        >`case when ${anyOf(app_settings.key, alsoRead)} then ${app_settings.value} end`,
      })
      .from(app_settings)
      .where(anyOf(app_settings.key, [...keys, ...alsoRead]));
    const versions = new Map(rows.map(({ key, version }) => [key, version]));
    for (const key of keys) {
      const version = versions.get(key) ?? "";
      if (seen.get(key) === version) continue;
      seen.set(key, version);
      watched[key]();
    }
    return new Map(rows.map(({ key, value }) => [key, value]));
  };
}
