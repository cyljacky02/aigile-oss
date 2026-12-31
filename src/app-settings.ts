// app_settings：一個 key 一個值的設定
import { and, gte, lt } from "drizzle-orm";
import type { Orm } from "./db/client.ts";
import { app_settings } from "./db/schema.ts";

/** 沒有就新增，有就蓋掉 */
export const saveSetting = (orm: Orm, key: string, value: string) =>
  orm
    .insert(app_settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: app_settings.key, set: { value } });

/** 每個東西一筆的設定，例如 repo:<專案>。回傳 id → 值 */
export async function readSettingsOf(orm: Orm, kind: string) {
  const rows = await orm
    .select()
    .from(app_settings)
    // 「;」是「:」的下一個字，這樣用得到索引
    .where(
      and(gte(app_settings.key, `${kind}:`), lt(app_settings.key, `${kind};`)),
    );
  return new Map(
    rows.map(({ key, value }) => [key.slice(kind.length + 1), value]),
  );
}
/** 同上，值是 JSON；壞掉的略過 */
export async function readJsonOf<Value>(orm: Orm, kind: string) {
  const found = new Map<string, Value>();
  for (const [id, text] of await readSettingsOf(orm, kind))
    try {
      const value = JSON.parse(text) as Value | null;
      if (value && typeof value === "object") found.set(id, value);
    } catch {
      // 壞掉的當沒設定
    }
  return found;
}
