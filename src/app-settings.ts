// app_settings：一個 key 一個值的設定
import type { Orm } from "./db/client.ts";
import { app_settings } from "./db/schema.ts";

/** 沒有就新增，有就蓋掉 */
export const saveSetting = (orm: Orm, key: string, value: string) =>
  orm
    .insert(app_settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: app_settings.key, set: { value } });
