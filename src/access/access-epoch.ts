// 原型：每個請求開始時比一次權限資料的指紋，跟記憶體裡的不同才重讀
import { sql } from "drizzle-orm";
import { anyOf, type Orm } from "../db/client.ts";
import { app_settings } from "../db/schema.ts";

export function accessEpoch(orm: Orm, watched: Record<string, () => void>) {
  const keys = Object.keys(watched);
  const seen = new Map<string, string>();
  return async () => {
    const rows = await orm
      .select({
        key: app_settings.key,
        mark: sql<string>`md5(${app_settings.value})`,
      })
      .from(app_settings)
      .where(anyOf(app_settings.key, keys));
    const marks = new Map(rows.map(({ key, mark }) => [key, mark]));
    for (const key of keys) {
      const mark = marks.get(key) ?? "";
      if (seen.get(key) === mark) continue;
      seen.set(key, mark);
      watched[key]();
    }
  };
}
