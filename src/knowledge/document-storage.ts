// 專案文件的本體存在資料庫（file_chunks，跟訊息附件同一張表），所以備份資料庫就包含文件，也能開好幾台伺服器。
// 3.0 以前存在 DATA_DIR/docs 資料夾：沒搬完之前，資料庫裡沒有就讀那裡；排程會在背景搬，原本的檔案留著。
import { and, eq, isNull, like, notExists, or, sql } from "drizzle-orm";
import type { Db } from "../api.ts";
import { asRawStatement, type Orm } from "../db/client.ts";
import { app_settings, docs, file_chunks } from "../db/schema.ts";
import { RESTORED_DOC_PREFIX } from "../backup/restore-doc-storage.ts";
import { afterCommit } from "../request-transaction.ts";
import { chunksOf, type dbStorage } from "../storage-db.ts";

type Database = ReturnType<typeof dbStorage>;
/** DATA_DIR/docs。read、create 只給主密鑰用，它不能放進資料庫 */
export interface Disk {
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<unknown>;
  read(key: string): Promise<Uint8Array | null>;
  create(key: string, bytes: Uint8Array): Promise<unknown>;
}

export function documentStorage(database: Database, disk: Disk | null) {
  return {
    ...(disk ? { read: disk.read, create: disk.create } : {}),
    forDatabase: (db: Parameters<Database["forDatabase"]>[0]) =>
      documentStorage(database.forDatabase(db), disk),
    put: (key: string, bytes: Uint8Array) => database.put(key, bytes),
    get: async (key: string) =>
      (await database.get(key)) ?? (await disk?.get(key)) ?? null,
    async delete(key: string) {
      await database.delete(key);
      // 使用者刪掉的文件，磁碟上的舊檔也不能留；資料庫沒刪成就不刪
      afterCommit(() => void disk?.delete(key));
    },
    onDisk: disk,
  };
}

/** 匯入備份的文件存在別的位置，位置記在 app_settings */
const keyOf = (orm: Orm) =>
  sql<string>`coalesce((${orm
    .select({ value: app_settings.value })
    .from(app_settings)
    .where(
      eq(app_settings.key, sql`${RESTORED_DOC_PREFIX}::text || ${docs.id}`),
    )}), 'docs/' || ${docs.id})`;

interface Deps {
  orm: Orm;
  db: Db;
  /** 沒有舊資料夾是 null */
  disk: Pick<Disk, "get"> | null;
}
export function documentUpkeep({ orm, db, disk }: Deps) {
  /** 磁碟上找不到的，不用每次都再找 */
  const missing = new Set<string>();
  const key = keyOf(orm);
  /** 把還在磁碟上的搬進資料庫。好幾台同時搬也沒關係。回傳搬了幾份 */
  async function move() {
    if (!disk) return 0;
    const isStored = orm
      .select({ id: file_chunks.file_id })
      .from(file_chunks)
      .where(eq(file_chunks.file_id, key));
    const waiting = await orm
      .select({ id: docs.id, key })
      .from(docs)
      .where(and(isNull(docs.deleted_at), notExists(isStored)));
    let moved = 0;
    for (const doc of waiting) {
      if (missing.has(doc.key)) continue;
      const bytes = await disk.get(doc.key);
      if (!bytes) {
        missing.add(doc.key);
        console.error(`文件的檔案不見了，沒辦法搬進資料庫：${doc.key}`);
        continue;
      }
      await copy(doc.id, doc.key, bytes);
      moved++;
    }
    if (moved) console.log(`已把 ${moved} 份專案文件從磁碟搬進資料庫`);
    return moved;
  }
  /** 一份一個交易，不拿全站的寫入鎖。先鎖住那份文件：搬的時候被刪掉的話，不會又把內容放回去 */
  async function copy(id: string, key: string, bytes: Uint8Array) {
    const isLive = and(eq(docs.id, id), isNull(docs.deleted_at));
    await db.batch([
      asRawStatement(orm, sql`SELECT 1 FROM ${docs} WHERE ${isLive} FOR SHARE`),
      ...chunksOf(bytes).map((data, idx) =>
        asRawStatement(
          orm,
          sql`INSERT INTO ${file_chunks} (file_id, idx, data) SELECT ${key}, ${idx}::bigint, ${data}::bytea WHERE EXISTS (SELECT 1 FROM ${docs} WHERE ${isLive}) ON CONFLICT DO NOTHING`,
        ),
      ),
    ]);
  }

  let lost = new Set<string>();
  /**
   * 存好本體、還沒登記文件就當掉的，沒有人會用到。剛存好的可能正要登記，
   * 所以連續兩次都看到才刪。回傳刪了幾份
   */
  async function removeLost() {
    const isUsed = orm
      .select({ id: docs.id })
      .from(docs)
      .where(and(isNull(docs.deleted_at), eq(key, file_chunks.file_id)));
    const rows = await orm
      .select({ key: file_chunks.file_id })
      .from(file_chunks)
      .where(
        and(
          eq(file_chunks.idx, 0),
          or(
            like(file_chunks.file_id, "docs/%"),
            like(file_chunks.file_id, "restore-docs/%"),
          ),
          notExists(isUsed),
        ),
      );
    const found = new Set(rows.map((row) => row.key));
    const again = [...found].filter((one) => lost.has(one));
    for (const one of again)
      await orm.delete(file_chunks).where(eq(file_chunks.file_id, one));
    lost = new Set([...found].filter((one) => !lost.has(one)));
    return again.length;
  }
  return { move, removeLost };
}
