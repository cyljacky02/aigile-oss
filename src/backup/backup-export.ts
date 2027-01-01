// 匯出：先拿清單（每張表幾列、要不要帶附件），網頁再一張一張分頁拿，組成一個檔
import { isNull, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { ApiError, invalid, queryOf, type ApiEnv } from "../api.ts";
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  EXPORT_TABLES,
  isBinary,
  isExported,
  isIncluded,
  isLeftOut,
  isLocalSetting,
  pageOf,
  rowsIncluded,
  toBase64,
  type ExportTable,
} from "./backup-tables.ts";
import type { BackupRounds } from "./backup-round.ts";
import type { Orm } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { APP_VERSION } from "../version.ts";

interface Deps {
  orm: Orm;
  nowIso(): string;
  rounds: Pick<BackupRounds, "current" | "isEmpty">;
  requireAccess(c: Context<ApiEnv>): Promise<void>;
  /** 沒設定文件區是 null */
  docStorage: { get(key: string): Promise<Uint8Array | null> } | null;
}
type Row = Record<string, unknown> & { rowid: number };

export function backupExport({
  orm,
  nowIso,
  rounds,
  requireAccess,
  docStorage,
}: Deps) {
  /** 用 SQL 文字：要資料庫裡的原樣，JSON 欄位不能重新排版；rowid 也不在 schema 裡 */
  async function readPage(
    name: ExportTable,
    withFiles: boolean,
    after: number,
  ): Promise<Row[]> {
    const included = rowsIncluded(name, withFiles) ?? sql`TRUE`;
    const { rows } = await orm.execute<Row>(
      sql`SELECT * FROM ${schema[name]} WHERE ${included} AND rowid > ${after} ORDER BY rowid LIMIT ${pageOf(name) + 1}`,
    );
    return rows;
  }
  const rowView = (name: ExportTable, row: Row) =>
    Object.fromEntries(
      Object.entries(row)
        .filter(([column]) => column !== "rowid" && !isLeftOut(name, column))
        .map(([column, value]) => [
          column,
          isBinary(name, column) && value
            ? { $b64: toBase64(value as Uint8Array) }
            : value,
        ]),
    );
  async function listDocs() {
    const rows = await orm
      .select({ id: schema.docs.id })
      .from(schema.docs)
      .where(isNull(schema.docs.deleted_at));
    return rows.map(({ id }) => id);
  }

  return (
    new Hono<ApiEnv>()
      // 管理頁打開「系統」時看的：能不能匯入（空站）、是不是匯入到一半
      .get("/api/admin/backup/status", async (c) => {
        const me = c.get("me");
        const round = await rounds.current();
        if (round?.by === me.id)
          return c.json({
            empty: true,
            restoring: true,
            restoreId: round.id ?? null,
            backupDigest: round.backupDigest ?? null,
          });
        await requireAccess(c);
        return c.json({
          empty: await rounds.isEmpty(me),
          restoring: !!round,
        });
      })
      .get("/api/admin/backup", async (c) => {
        await requireAccess(c);
        const withFiles = queryOf(c).files === "1";
        const tables: { name: ExportTable; count: number }[] = [];
        for (const name of EXPORT_TABLES)
          if (isIncluded(name, withFiles))
            tables.push({
              name,
              count: await orm.$count(
                schema[name],
                rowsIncluded(name, withFiles),
              ),
            });
        return c.json({
          format: BACKUP_FORMAT,
          formatVersion: BACKUP_FORMAT_VERSION,
          appVersion: APP_VERSION,
          exportedAt: nowIso(),
          includeFiles: withFiles,
          tables,
          docs: withFiles && docStorage ? await listDocs() : [],
          empty: await rounds.isEmpty(c.get("me")),
          restoring: !!(await rounds.current()),
        });
      })
      .get("/api/admin/backup/rows", async (c) => {
        await requireAccess(c);
        const { table, files, after: from } = queryOf(c);
        const withFiles = files === "1";
        if (!isExported(table) || !isIncluded(table, withFiles))
          throw invalid("table 不在可匯出的清單");
        const after = Math.max(0, Number.parseInt(from || "0", 10) || 0);
        const found = await readPage(table, withFiles, after);
        const page = found.slice(0, pageOf(table));
        const rows = page
          .filter(
            ({ key }) =>
              table !== "app_settings" || !isLocalSetting(key as string),
          )
          .map((row) => rowView(table, row));
        const next =
          found.length > page.length ? page[page.length - 1].rowid : null;
        return c.json({ table, rows, next });
      })
      // 專案文件本體（檔案在 DATA_DIR/docs，不在資料庫）：一次一個，回原始位元組
      .get("/api/admin/backup/doc", async (c) => {
        await requireAccess(c);
        if (!docStorage)
          throw new ApiError(503, "DOCS_DISABLED", "此環境沒有專案文件區");
        const { id = "" } = queryOf(c);
        if (!/^[A-Za-z0-9_-]+$/.test(id)) throw invalid("id 不對");
        const bytes = await docStorage.get(`docs/${id}`);
        if (!bytes)
          throw new ApiError(404, "NOT_FOUND", "這份文件的檔案不見了");
        return new Response(bytes as Uint8Array<ArrayBuffer>, {
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "no-store",
          },
        });
      })
  );
}
