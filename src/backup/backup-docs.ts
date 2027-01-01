// 匯入專案文件的本體：資料表的 docs 列先匯入，才收它的檔案
import { and, eq, isNull, notExists, or, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { ApiError, invalid, queryOf, type ApiEnv } from "../api.ts";
import { saveSetting } from "../app-settings.ts";
import {
  roundChanged,
  type BackupDb,
  type BackupRounds,
} from "./backup-round.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { app_settings, docs } from "../db/schema.ts";
import { readSetting } from "../access/permission-lists.ts";
import { RESTORED_DOC_PREFIX } from "./restore-doc-storage.ts";

const MAX_BYTES = 25 * 1024 * 1024;

interface Deps {
  orm: Orm;
  db: Pick<BackupDb, "batch">;
  readBody(
    req: Request,
    max: number,
    message: string,
    code: string,
  ): Promise<Uint8Array>;
  randId(prefix: string): string;
  rounds: BackupRounds;
  /** 直接存取檔案，不經過「文件 → 檔案」的對照；沒設定文件區是 null */
  rawDocStorage: {
    put(key: string, bytes: Uint8Array): Promise<unknown>;
    delete(key: string): Promise<unknown>;
  } | null;
}

export function backupDocs({
  orm,
  db,
  readBody,
  randId,
  rounds,
  rawDocStorage,
}: Deps) {
  /** 刪不掉不影響匯入 */
  const discard = async (object: string) => {
    await rawDocStorage?.delete(object).catch(() => {});
  };
  async function hasDoc(id: string) {
    return (await orm.$count(docs, eq(docs.id, id))) > 0;
  }
  async function save(c: Context<ApiEnv>) {
    const { restoreId, id = "" } = queryOf(c);
    const round = await rounds.mine(c.get("me"));
    rounds.assertSame(round, restoreId);
    if (!rawDocStorage)
      throw new ApiError(
        503,
        "DOCS_DISABLED",
        "此環境沒有專案文件區，文件檔案沒辦法匯入",
      );
    if (!/^[A-Za-z0-9_-]+$/.test(id) || !(await hasDoc(id)))
      throw invalid("沒有這份文件的資料列");
    const bytes = await readBody(
      c.req.raw,
      MAX_BYTES,
      "單一文件超過 25 MB",
      "FILE_TOO_LARGE",
    );
    // 每次都存成新的檔案，資料庫記好之後才算數；同一份重送時刪掉舊的
    const key = RESTORED_DOC_PREFIX + id;
    const object = `restore-docs/${randId("blob")}`;
    const previous = await readSetting(orm, key);
    await rawDocStorage.put(object, bytes);
    const itsDoc = orm
      .select({ id: docs.id })
      .from(docs)
      .where(and(eq(docs.id, id), isNull(docs.deleted_at)));
    const saved = orm
      .select({ object: app_settings.value })
      .from(app_settings)
      .where(eq(app_settings.key, key));
    const isOutdated = or(
      notExists(itsDoc),
      sql`COALESCE((${saved}), '') <> ${previous ?? ""}`,
    );
    try {
      await db.batch([
        ...rounds.guard(round),
        rounds.refuseIf(isOutdated),
        asStatement(saveSetting(orm, key, object)),
      ]);
    } catch (error) {
      await discard(object);
      await rounds.assertCurrent(round);
      if ((await readSetting(orm, key)) !== previous) throw roundChanged();
      throw error;
    }
    if (previous) await discard(previous);
  }

  return new Hono<ApiEnv>().post("/api/admin/restore/doc", async (c) => {
    await save(c);
    return c.json({ ok: true });
  });
}
