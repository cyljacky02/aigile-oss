// app_settings：一個 key 一個值的設定
import { and, eq, exists, gte, lt, or } from "drizzle-orm";
import type { Orm } from "./db/client.ts";
import { app_settings } from "./db/schema.ts";

/** 沒有就新增，有就蓋掉 */
export const saveSetting = (orm: Orm, key: string, value: string) =>
  orm
    .insert(app_settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: app_settings.key, set: { value } });

/** 這筆設定現在就是這個值。改之前確認沒被別人先改，或同一批裡確認前一句存成了 */
export const isSetting = (key: string, value: string) =>
  and(eq(app_settings.key, key), eq(app_settings.value, value));

/** 同上，給別張表的寫入當條件 */
export const hasSetting = (orm: Orm, key: string, value: string) =>
  exists(
    orm
      .select({ key: app_settings.key })
      .from(app_settings)
      .where(isSetting(key, value)),
  );

/** 每個東西一筆的設定，例如 repo:<專案>。一次讀好幾種，每種是 id → 值 */
export async function readKindsOf<Kind extends string>(
  orm: Orm,
  kinds: Kind[],
) {
  // 「;」是「:」的下一個字，這樣用得到索引
  const rows = await orm
    .select()
    .from(app_settings)
    .where(
      or(
        ...kinds.map((kind) =>
          and(
            gte(app_settings.key, `${kind}:`),
            lt(app_settings.key, `${kind};`),
          ),
        ),
      ),
    );
  const idsOf = (kind: Kind) =>
    new Map(
      rows
        .filter(({ key }) => key.startsWith(`${kind}:`))
        .map(({ key, value }) => [key.slice(kind.length + 1), value]),
    );
  return Object.fromEntries(kinds.map((kind) => [kind, idsOf(kind)])) as Record<
    Kind,
    Map<string, string>
  >;
}
export const readSettingsOf = async (orm: Orm, kind: string) =>
  (await readKindsOf(orm, [kind]))[kind];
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
