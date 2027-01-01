// 匯入：開始（清空這個站）、一批一批收資料列。文件的本體在 backup-docs.ts，收完由 backup-finish.ts 收尾
import { and, eq, getColumns, gte, lt, ne, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type Statement,
} from "./api.ts";
import { saveSetting } from "./app-settings.ts";
import {
  type BackupDb,
  type BackupRounds,
  type CurrentRound,
} from "./backup-round.ts";
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  CARD_POINTERS,
  EXPORT_TABLES,
  fromBase64,
  isBinary,
  isExported,
  isLeftOut,
  isLocalSetting,
  type ExportTable,
} from "./backup-tables.ts";
import * as cardState from "./card-state.js";
import { asRawStatement, asStatement, type Orm } from "./db/client.ts";
import * as schema from "./db/schema.ts";
import { RESTORED_DOC_PREFIX } from "./restore-doc-storage.ts";
import { APP_VERSION, cmpVersion } from "./version.ts";

const { app_settings, participants, workspaces } = schema;
/** 2.x 的備份格式都一樣，少的欄位用預設值（scripts/release-site-check.mjs 用真的 2.1.1 備份驗證） */
const OLDEST_BACKUP = "2.0.0";
const MAX_ROWS = 1000;
/** file_chunks 一列 512 KB，base64 後約 700 KB */
const MAX_BODY = 6 * 1024 * 1024;
/** 每批寫幾句，另外加兩句確認回合 */
const BATCH = 98;
/** 新站不留的登入資料；自己的留著 */
const LOGIN_TABLES = [
  schema.credentials,
  schema.devices,
  schema.directory_identities,
  schema.pair_codes,
  schema.account_notices,
];
const REQUEST_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "withdrawn",
  "cancelled",
];

type Row = Record<string, unknown>;
interface Deps {
  orm: Orm;
  db: Pick<BackupDb, "batch">;
  readJson(req: Request, max?: number): Promise<Row>;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Person): void;
  requireAccess(c: Context<ApiEnv>): Promise<void>;
  rounds: BackupRounds;
  /** 直接存取檔案，不經過「文件 → 檔案」的對照；沒設定文件區是 null */
  rawDocStorage: { delete(key: string): Promise<unknown> } | null;
  afterRestore(): Promise<void>;
}

function assertRequest(row: Row) {
  const isFilled = [
    "id",
    "workspace_id",
    "requester_id",
    "request_id",
    "name",
    "created_at",
  ].every((name) => {
    const value = row[name];
    return typeof value === "string" && value.trim();
  });
  const { status, spec } = row;
  const isKnown =
    status === undefined || REQUEST_STATUSES.includes(status as string);
  let parsed: unknown = null;
  try {
    if (typeof spec === "string") parsed = JSON.parse(spec);
  } catch {
    // 下面一起擋
  }
  const isObject =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  if (!isFilled || !isKnown || !isObject)
    throw new ApiError(400, "BACKUP_ROW_INVALID", "備份中的建案申請格式不正確");
}

export function backupLoad({
  orm,
  db,
  readJson,
  randId,
  nowIso,
  requireHuman,
  requireAccess,
  rounds,
  rawDocStorage,
  afterRestore,
}: Deps) {
  // ---------- 開始 ----------
  /** 要是這個站收得下的版本。回傳備份檔的 SHA-256，網頁續作時用來認出同一份 */
  function readHead(body: Row) {
    if (
      body.format !== BACKUP_FORMAT ||
      Number(body.formatVersion) !== BACKUP_FORMAT_VERSION
    )
      throw invalid("不是這個平台的備份檔（format／formatVersion 不對）");
    const { backupDigest: digest, appVersion } = body;
    if (
      digest !== undefined &&
      (typeof digest !== "string" || !/^[0-9a-f]{64}$/i.test(digest))
    )
      throw invalid("backupDigest 須為備份原始檔的 64 碼 SHA-256");
    if (cmpVersion(appVersion, APP_VERSION) > 0)
      throw new ApiError(
        400,
        "BACKUP_TOO_NEW",
        `備份是 ${appVersion} 版，比這個站（${APP_VERSION}）新；請先把這個站升級到 ${appVersion} 以上再匯入`,
      );
    if (cmpVersion(appVersion, OLDEST_BACKUP) < 0)
      throw new ApiError(
        400,
        "BACKUP_TOO_OLD",
        `備份是 ${appVersion} 版，這個站只收 ${OLDEST_BACKUP} 以上的；請先匯入一個 2.1.1 的站，再從那裡重新匯出`,
      );
    return digest?.toLowerCase();
  }
  /** 清掉新站自動建的資料；自己先留著，暫時改名，才不會跟備份裡的同名成員撞 */
  const clear = (me: Person, name: string) =>
    [
      // 倒著清：後面的表會指向前面的
      ...EXPORT_TABLES.filter((table) => table !== "participants")
        .reverse()
        .map((table) => orm.delete(schema[table])),
      ...LOGIN_TABLES.map((table) =>
        orm.delete(table).where(ne(table.participant_id, me.id)),
      ),
      orm.delete(participants).where(ne(participants.id, me.id)),
      orm
        .update(participants)
        .set({
          name: `${name}#匯入中${me.id.slice(-6)}`,
          code: `R${me.id.slice(-7)}`,
        })
        .where(eq(participants.id, me.id)),
    ].map(asStatement);
  /** 上一個回合已經存好的文件檔案 */
  async function readObjects() {
    const rows = await orm
      .select({ object: app_settings.value })
      .from(app_settings)
      .where(
        and(
          gte(app_settings.key, RESTORED_DOC_PREFIX),
          lt(app_settings.key, `${RESTORED_DOC_PREFIX.slice(0, -1)};`),
        ),
      );
    return rows.map(({ object }) => object);
  }
  const notEmpty = (message: string) => new ApiError(409, "NOT_EMPTY", message);
  /** 只有刪不掉，不影響匯入 */
  const discard = async (object: string) => {
    await rawDocStorage?.delete(object).catch(() => {});
  };
  async function begin(me: Person, previous: CurrentRound | null, body: Row) {
    const backupDigest = readHead(body);
    if (!previous && !(await rounds.isEmpty(me)))
      throw notEmpty(
        "只有空站能匯入：這個站已經有其他成員、訊息、卡片、技能或文件。請在新架的站匯入。",
      );
    if (previous && previous.by !== me.id)
      throw new ApiError(409, "RESTORE_BY_OTHER", "別的管理員正在匯入");
    const objects = previous && rawDocStorage ? await readObjects() : [];
    const { name, code } = previous ?? me; // 重來時不要在改過的名字上再改
    const id = randId("restore");
    try {
      await db.batch(
        [
          asStatement(
            orm
              .update(workspaces)
              .set({ revision: sql`${workspaces.revision} + 1` })
              .where(eq(workspaces.id, "default")),
          ),
          ...rounds.guardStart(me, previous),
          ...clear(me, name),
          rounds.start({
            id,
            by: me.id,
            at: nowIso(),
            name,
            code,
            appVersion: body.appVersion,
            ...(backupDigest === undefined ? {} : { backupDigest }),
          }),
        ],
        { restoreLock: "exclusive" },
      );
    } catch (error) {
      await rounds.assertCurrent(previous);
      if (!previous && !(await rounds.isEmpty(me)))
        throw notEmpty("只有空站能匯入");
      throw error;
    }
    for (const object of objects) await discard(object);
    await afterRestore();
    return id;
  }

  // ---------- 資料列 ----------
  /** 只留這個站有的欄位；舊版備份少的欄位用預設值 */
  function readColumns(name: ExportTable, row: Row): Row {
    const columns = getColumns(schema[name]);
    const kept = Object.entries(row)
      .filter(
        ([column]) =>
          Object.hasOwn(columns, column) && !isLeftOut(name, column),
      )
      .map(([column, value]) => [
        column,
        isBinary(name, column) && value && typeof value === "object"
          ? fromBase64(String((value as { $b64?: unknown }).$b64 || ""))
          : value,
      ]);
    return Object.fromEntries(kept);
  }
  /** 用 SQL 文字：表和欄位看備份裡有什麼，值照備份的原樣存，JSON 欄位不能再編碼一次 */
  function insertRow(name: ExportTable, row: Row): Statement {
    if (name === "cards")
      return cardState.insert(row, {
        tail: " ON CONFLICT DO NOTHING",
      }) as Statement;
    const list = (items: unknown[]) => sql.join(items as never[], sql`, `);
    const columns = Object.keys(row).map((column) => sql.identifier(column));
    const values = Object.values(row).map((value) => sql.param(value));
    const onConflict =
      name === "app_settings"
        ? sql`(key) DO UPDATE SET value = excluded.value`
        : sql`DO NOTHING`;
    return asRawStatement(
      orm,
      sql`INSERT INTO ${schema[name]} (${list(columns)}) VALUES (${list(values)}) ON CONFLICT ${onConflict}`,
    );
  }
  function insertOne(me: Person, name: ExportTable, given: unknown) {
    if (!given || typeof given !== "object")
      throw invalid("rows 每一列要是物件");
    const source = given as Row;
    if (name === "project_creation_requests") assertRequest(source);
    if (name === "participants" && source.id === me.id) return []; // 同一個站匯回自己：保留現在的
    if (
      name === "app_settings" &&
      (typeof source.key !== "string" || isLocalSetting(source.key))
    )
      return [];
    const row = readColumns(name, source);
    // 登入一律重發：AI 顯示「Token 已過期」請主人重發；人類的登入碼是沒人拿得到的亂數
    if (name === "participants")
      Object.assign(row, {
        token: `h:rs_${randId("t")}${randId("t")}`,
        token_expires_at: 1,
      });
    const statements: Statement[] = [];
    // 母卡、發布卡可能排在後面、甚至在下一批，現在接上去會違反外鍵：先記下來，結束時再接
    if (name === "cards")
      for (const [column, kind] of Object.entries(CARD_POINTERS)) {
        if (row[column] == null) continue;
        const key = `${kind}:${row.seq}`;
        statements.push(
          asStatement(saveSetting(orm, key, String(row[column]))),
        );
        row[column] = null;
      }
    if (Object.keys(row).length) statements.push(insertRow(name, row));
    return statements;
  }
  async function addRows(me: Person, round: CurrentRound, body: Row) {
    rounds.assertSame(round, body.restoreId);
    const { table, rows } = body;
    if (!isExported(table)) throw invalid("table 不在可匯入的清單");
    if (!Array.isArray(rows) || rows.length > MAX_ROWS)
      throw invalid("rows 要是陣列，一次最多 1000 列");
    const statements = rows.flatMap((row) => insertOne(me, table, row));
    try {
      for (let i = 0; i < statements.length; i += BATCH)
        await db.batch([
          ...rounds.guard(round),
          ...statements.slice(i, i + BATCH),
        ]);
    } catch (error) {
      await rounds.assertCurrent(round);
      throw error;
    }
    return { table, inserted: statements.length };
  }

  return (
    new Hono<ApiEnv>()
      // 中途失敗可以再按一次：開始匯入的那位不用再看是不是管理員
      .post("/api/admin/restore/begin", async (c) => {
        const me = c.get("me");
        const previous = await rounds.current();
        if (previous?.by === me.id) requireHuman(me);
        else await requireAccess(c);
        const body = await readJson(c.req.raw);
        const restoreId = await begin(me, previous, body);
        return c.json({ ok: true, restoreId });
      })
      .post("/api/admin/restore/rows", async (c) => {
        const me = c.get("me");
        const round = await rounds.mine(me);
        const body = await readJson(c.req.raw, MAX_BODY);
        return c.json(await addRows(me, round, body));
      })
  );
}
