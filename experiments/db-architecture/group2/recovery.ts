// 刪除、復原、清空訊息，和只增不改的管理稽核（audit-log.ts 讀取）。都限在操作者目前的工作區
// Adapted from the governance behaviour in cyljacky02/aigile-oss (MIT).
import { Hono } from "hono";
import { sql, type Compilable, type Expression, type ExpressionBuilder, type SqlBool } from "kysely";
import { workspaceAdminSql } from "../../../src/access-policy.js";
import {
  ApiError,
  invalid,
  queryOf,
  type ApiEnv,
  type Db,
  type ReadJson,
  type RequestScope,
  type Row,
  type Statement,
  type Viewer,
} from "../../../src/api.ts";
import { compile, q, runner, type Database } from "./query.ts";

const DAY = 86_400_000;
const DEFAULT_DAYS = 30;
const PURGE_LIMIT = 50; // 排程每次最多清幾則

type Message = Row<"messages">;
interface Permissions {
  canDelete: boolean;
  canRestore: boolean;
}
/** 稽核的一筆：event 建立，assertEvent 加上條件 */
type AuditEvent = [
  sql: string,
  args: [
    workspace: string,
    project: string | null,
    actor: string | null,
    action: string,
    target: string,
    detail: string,
    at: string,
  ],
];
/** 一段 SQL 條件和它的參數 */
interface Condition {
  sql: string;
  args: unknown[];
}

interface Deps {
  db: Db;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Viewer): void;
  requireAdmin(ctx: RequestScope, me: Viewer, what: string): Promise<void>;
  requireReauth(me: Viewer): Promise<void>;
  isAdmin(ctx: RequestScope, me: Viewer): Promise<boolean>;
  assertWritable(me: Viewer, project: string | null): Promise<void>;
  projectAccess(
    ctx: RequestScope,
    me: Viewer,
    project: string,
  ): Promise<Row<"projects">>;
  canSeeMessage(me: Viewer, message: Message): Promise<boolean>;
  serializeMessage(ctx: RequestScope, message: Message): Promise<object>;
  workspaceOf(me: Viewer): string;
  /** 清掉團隊狀態的快取 */
  refresh(): void;
  notify(
    ctx: RequestScope,
    row: { id: string; project: string | null; workspace_id?: string },
    type: string,
  ): Promise<void>;
  adminRecoveryNotice(
    me: Viewer,
    project: string,
    kind: string,
    at: string,
  ): Promise<Statement>;
  /** 清掉跟著這些訊息的檔案 */
  expireRecoveryFiles(
    workspace: string,
    column: "id" | "clear_id",
    value: string,
  ): Promise<unknown>;
}

/** Text with ? placeholders, as the JavaScript callers write it */
const raw = (text: string, args: unknown[]) => {
  const parts = text.split("?");
  return parts.slice(1).reduce((all, part, i) => sql<SqlBool>`${all}${args[i]}${sql.raw(part)}`, sql.raw<SqlBool>(parts[0]));
};
const missing = () => new ApiError(404, "NOT_FOUND", "找不到這筆資料");
const changed = () =>
  new ApiError(409, "RECOVERY_CHANGED", "資料已變更，請重新讀取後再試");
const expired = () => new ApiError(409, "RECOVERY_EXPIRED", "已超過復原期限");
const denied = () => new ApiError(403, "NOT_ADMIN", "沒有管理這筆資料的權限");
const isHidden = (error: unknown) =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

/** 不是流程、發布或審查的證據，才能刪 */
const notEvidence = (eb: Messages) =>
  eb.and([
    eb.not(eb.exists(eb.selectFrom("approvals as a").select("a.message_id").whereRef("a.message_id", "=", "messages.id"))),
    eb.not(eb.exists(eb.selectFrom("approvals as a").select("a.message_id").whereRef("a.message_id", "=", "messages.reply_to"))),
    eb.not(eb.exists(eb.selectFrom("decision_resolutions as d").select("d.message_id").whereRef("d.message_id", "=", "messages.id"))),
    eb.not(eb.exists(eb.selectFrom("card_reviews as r").select("r.id").whereRef("r.message_id", "=", "messages.id"))),
  ]);
type Messages = ExpressionBuilder<Database, "messages">;
const RESTORED = { deleted_at: null, deleted_by: null, purge_at: null, clear_id: null };
/** EXISTS (...) as text and arguments, for assertEvent */
const exists = (query: Compilable): Condition => {
  const [text, args] = compile(query);
  return { sql: `EXISTS (${text})`, args };
};

export function recovery({
  db,
  readJson,
  randId,
  nowIso,
  requireHuman,
  requireAdmin,
  requireReauth,
  isAdmin,
  assertWritable,
  projectAccess,
  canSeeMessage,
  serializeMessage,
  workspaceOf,
  refresh,
  notify,
  adminRecoveryNotice,
  expireRecoveryFiles,
}: Deps) {
  const { all, first } = runner(db);
  // ---------- 復原政策 ----------
  async function defaultDays() {
    const row = await first(q.selectFrom("app_settings").select("value").where("key", "=", "recovery_days"));
    return row ? Number(row.value) : DEFAULT_DAYS;
  }
  function validDays(value: unknown) {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 365
    )
      throw invalid("復原期需為 0～365 天");
    return value;
  }
  async function policyFor(workspace: string) {
    const row = await first(
      q.selectFrom("workspaces as w").leftJoin("app_settings as s", (join) => join.on("s.key", "=", "recovery_days")).where("w.id", "=", workspace)
        .select((eb) => [
          eb.fn.coalesce("w.recovery_days_override", eb.fn<number | null>("nullif", ["w.recovery_days", eb.lit(30)])).as("override"),
          "w.delete_own_messages as own",
          eb.fn.coalesce("s.value", eb.val("30")).as("platform"),
        ]),
    );
    const defaultRecoveryDays = Number(row?.platform ?? DEFAULT_DAYS);
    const workspaceRecoveryDays = row?.override ?? null;
    return {
      recoveryDays: workspaceRecoveryDays ?? defaultRecoveryDays,
      defaultRecoveryDays,
      workspaceRecoveryDays,
      deleteOwnMessages: row?.own ?? "members",
    };
  }
  async function timing(workspace: string) {
    const { recoveryDays: days } = await policyFor(workspace);
    const at = nowIso();
    const purgeAt = new Date(Date.parse(at) + days * DAY).toISOString();
    return { at, days, purgeAt };
  }

  // ---------- 交易：稽核和資料一起寫，條件不成立就整批取消 ----------
  const event = (
    me: Viewer | null,
    action: string,
    target: string,
    project: string | null = null,
    detail: object = {},
    at = nowIso(),
    workspace = me ? workspaceOf(me) : "default",
  ): AuditEvent => [
    "INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at) VALUES (?,?,?,?,?,?,?)",
    [
      workspace,
      project,
      me?.id ?? null,
      action,
      target,
      JSON.stringify(detail),
      at,
    ],
  ];
  /** 條件不成立時 action 是 NULL，違反 NOT NULL，整批取消 */
  const assertEvent = (
    condition: string,
    args: unknown[],
    [, [workspace, project, actor, action, target, detail, at]]: AuditEvent,
  ): Statement => [
    `INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at)
      VALUES (?, ?, ?, CASE WHEN ${condition} THEN ? ELSE NULL END, ?, ?, ?)`,
    [workspace, project, actor, ...args, action, target, detail, at],
  ];
  /** 先更新工作區的版本，讓同一個工作區的管理寫入排隊。回傳的第一個數字是這一句的 */
  async function together(workspace: string, statements: Statement[]) {
    try {
      return await db.batch([
        compile(q.updateTable("workspaces").set((eb) => ({ revision: eb("revision", "+", 1) })).where("id", "=", workspace)),
        ...statements,
      ]);
    } catch (error) {
      const { code, message }: { code?: string; message?: string } =
        Object(error);
      // Postgres 的 23502 是 NOT NULL、40P01 是互相等待
      if (
        code === "23502" ||
        code === "40P01" ||
        /NOT NULL constraint failed/i.test(message ?? "")
      )
        throw changed();
      throw error;
    }
  }
  /** 這個人現在還是不是管理員 */
  function authorityOf(me: Viewer, platform: boolean): Condition {
    if (platform)
      return {
        sql: "EXISTS (SELECT 1 FROM participants WHERE id = ? AND kind = 'human' AND status = 'active' AND platform_role = 'admin')",
        args: [me.id],
      };
    if (workspaceOf(me) !== "default")
      return workspaceAdminSql(workspaceOf(me), me.id);
    // 沒有人標成管理員時，最早加入的人類算管理員
    return {
      sql: `EXISTS (SELECT 1 FROM participants p WHERE p.id = ? AND p.kind = 'human' AND p.status = 'active'
        AND p.workspace_removed_at IS NULL AND (p.platform_role = 'admin' OR p.is_admin = 1 OR
          (NOT EXISTS (SELECT 1 FROM participants WHERE kind = 'human' AND status = 'active' AND workspace_removed_at IS NULL AND is_admin = 1)
            AND p.id = (SELECT id FROM participants WHERE kind = 'human' AND status = 'active' AND workspace_removed_at IS NULL
              ORDER BY created_at, id LIMIT 1))))`,
      args: [me.id],
    };
  }
  async function adminWrite(
    me: Viewer,
    audit: AuditEvent,
    statements: Statement[],
    {
      platform = false,
      condition = "1 = 1",
      args = [],
    }: { platform?: boolean; condition?: string; args?: unknown[] } = {},
  ) {
    const authority = authorityOf(me, platform);
    try {
      return await together(platform ? "default" : workspaceOf(me), [
        assertEvent(
          `${authority.sql} AND (${condition})`,
          [...authority.args, ...args],
          audit,
        ),
        ...statements,
      ]);
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.code === "RECOVERY_CHANGED" &&
        !(await db.get(`SELECT 1 WHERE ${authority.sql}`, ...authority.args))
      )
        throw denied();
      throw error;
    }
  }

  // ---------- 訊息 ----------
  async function visibleMessage(me: Viewer, id: string) {
    const row = await first(q.selectFrom("messages").selectAll().where("id", "=", id));
    if (!row || !(await canSeeMessage(me, row))) throw missing();
    return row;
  }
  const isEvidence = async (id: string) =>
    !(await first(q.selectFrom("messages").select("id").where("id", "=", id).where(notEvidence)));
  const canRestore = (row: Message) =>
    !!row.deleted_at &&
    !row.purged_at &&
    row.purge_at !== null &&
    row.purge_at > nowIso();
  const acknowledge = (column: "id" | "clear_id", value: string, at: string) =>
    compile(
      q.updateTable("notifications").set({ status: "acked", acked_at: at }).where("status", "=", "pending")
        .where("message_id", "in", q.selectFrom("messages").select("id").where(column, "=", value)),
    );
  /** 清掉到期的內容和檔案，保留列本身（回覆、編號、證據都還指得到） */
  function purgeMessages(workspace: string, at: string, clause: (eb: Messages) => Expression<SqlBool>, auditEach = true): Statement[] {
    const due = (eb: Messages) =>
      eb.and([
        eb("messages.workspace_id", "=", workspace), eb("messages.deleted_at", "is not", null), eb("messages.purge_at", "<=", at),
        eb("messages.purged_at", "is", null), clause(eb),
      ]);
    const audit = q.insertInto("audit_log").columns(["workspace_id", "project", "actor_id", "action", "target_id", "detail", "at"])
      .expression(q.selectFrom("messages").where(due).select((eb) => ["workspace_id", "project", sql<null>`null`.as("actor_id"), eb.val("message.purge").as("action"), "id", eb.val("{}").as("detail"), eb.val(at).as("at")]));
    return [
      ...(auditEach ? [compile(audit)] : []),
      compile(
        q.updateTable("files").set({ expires_at: Date.parse(at) }).where("workspace_id", "=", workspace).where("deleted_at", "is", null).where("expires_at", ">", Date.parse(at))
          .where(({ exists: some, selectFrom }) =>
            some(selectFrom("messages").select("messages.id").where((eb) => due(eb as unknown as Messages)).where((eb) => eb.or([eb("messages.id", "=", eb.ref("files.message_id")), eb("messages.file_id", "=", eb.ref("files.id"))]))))
          .where(({ not, exists: some, selectFrom }) =>
            not(some(selectFrom("messages").select("messages.id").where("messages.workspace_id", "=", workspace).where("messages.deleted_at", "is", null).whereRef("messages.file_id", "=", "files.id")))),
      ),
      compile(q.updateTable("messages").set({ text: "", doc_ids: null, purged_at: at }).where(due)),
    ];
  }
  async function messagePermissions(
    ctx: RequestScope,
    me: Viewer,
    row: Message,
  ): Promise<Permissions> {
    if (me.kind !== "human") return { canDelete: false, canRestore: false };
    try {
      await assertWritable(me, row.project);
    } catch (error) {
      if (isHidden(error)) return { canDelete: false, canRestore: false };
      throw error;
    }
    const admin = await isAdmin(ctx, me);
    const author = row.author_id === me.id;
    const { deleteOwnMessages } = await policyFor(workspaceOf(me));
    return {
      canDelete:
        !row.deleted_at &&
        (admin || (author && deleteOwnMessages === "members")) &&
        !(await isEvidence(row.id)),
      canRestore:
        canRestore(row) && (admin || (author && row.deleted_by === me.id)),
    };
  }
  /** 刪除或復原之後的回應 */
  async function messageResult(ctx: RequestScope, me: Viewer, id: string) {
    const row = await visibleMessage(me, id);
    return {
      ok: true,
      message: {
        ...(await serializeMessage(ctx, row)),
        ...(await messagePermissions(ctx, me, row)),
      },
    };
  }

  async function clearInfo(ctx: RequestScope, me: Viewer, id: string) {
    await requireAdmin(ctx, me, "清空專案訊息");
    const project = await projectAccess(ctx, me, id);
    const workspace = workspaceOf(me);
    const counts = await first(
      q.selectFrom("messages").where("workspace_id", "=", workspace).where("project", "=", id).where("deleted_at", "is", null).where(notEvidence)
        .select((eb) => [eb.fn.countAll<number>().as("messages"), eb.fn.sum<number | null>(eb.case().when("file_id", "is", null).then(0).else(1).end()).as("files")]),
    );
    const { days, purgeAt } = await timing(workspace);
    return {
      projectId: id,
      name: project.name,
      counts: {
        messages: Number(counts?.messages),
        files: Number(counts?.files),
      },
      recoveryDays: days,
      purgeAt,
      canClear: true,
    };
  }

  const POLICY = "/api/workspace/delete-policy";
  const CLEAR = "/api/projects/:id/messages/clear";
  const routes = new Hono<ApiEnv>()
    .get(POLICY, async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "查看復原政策");
      return c.json(await policyFor(workspaceOf(me)));
    })
    .put(POLICY, async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "修改復原政策");
      await requireReauth(me);
      const workspace = workspaceOf(me);
      const { recoveryDays, deleteOwnMessages } = await readJson(c.req.raw);
      if (recoveryDays === undefined && deleteOwnMessages === undefined)
        throw invalid("請指定復原期或訊息刪除權限");
      const statements: Statement[] = [];
      if (recoveryDays !== undefined)
        statements.push(compile(q.updateTable("workspaces").set({ recovery_days: 30, recovery_days_override: recoveryDays === null ? null : validDays(recoveryDays) }).where("id", "=", workspace)));
      if (deleteOwnMessages !== undefined) {
        if (deleteOwnMessages !== "admins" && deleteOwnMessages !== "members")
          throw invalid("刪除權限需為 admins 或 members");
        statements.push(compile(q.updateTable("workspaces").set({ delete_own_messages: deleteOwnMessages }).where("id", "=", workspace)));
      }
      await adminWrite(
        me,
        event(me, "workspace.recovery_policy", workspace, null, {
          recoveryDays,
          deleteOwnMessages,
        }),
        statements,
      );
      return c.json(await policyFor(workspace));
    })

    .delete("/api/messages/:id", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      requireHuman(me);
      const row = await visibleMessage(me, c.req.param("id"));
      const workspace = workspaceOf(me);
      if (row.deleted_at)
        throw new ApiError(410, "MESSAGE_DELETED", "這則訊息已刪除");
      await assertWritable(me, row.project);
      const { deleteOwnMessages } = await policyFor(workspace);
      const own = row.author_id === me.id && deleteOwnMessages !== "admins";
      if (!own && !(await isAdmin(ctx, me))) throw denied();
      if (await isEvidence(row.id))
        throw new ApiError(
          409,
          "PROTECTED_EVIDENCE",
          "流程、發布或審查證據需要保留",
        );
      const { at, days, purgeAt } = await timing(workspace);
      const condition = exists(q.selectFrom("messages").select("id").where("id", "=", row.id).where("deleted_at", "is", null).where(notEvidence));
      await together(workspace, [
        assertEvent(
          condition.sql,
          condition.args,
          event(me, "message.delete", row.id, row.project, { days }, at),
        ),
        compile(q.updateTable("messages").set({ deleted_at: at, deleted_by: me.id, purge_at: purgeAt, clear_id: null }).where("id", "=", row.id).where("deleted_at", "is", null)),
        acknowledge("id", row.id, at),
        ...(days === 0 ? purgeMessages(workspace, at, (eb) => eb("messages.id", "=", row.id)) : []),
      ]);
      refresh();
      if (days === 0) await expireRecoveryFiles(workspace, "id", row.id);
      await notify(ctx, row, "message_deleted");
      return c.json(await messageResult(ctx, me, row.id));
    })
    .post("/api/messages/:id/restore", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      requireHuman(me);
      const row = await visibleMessage(me, c.req.param("id"));
      await assertWritable(me, row.project);
      // 自己刪的才能自己復原
      const own = row.author_id === me.id && row.deleted_by === me.id;
      if (!own && !(await isAdmin(ctx, me))) throw denied();
      if (!canRestore(row)) throw row.deleted_at ? expired() : changed();
      const at = nowIso();
      const deletedAt = row.deleted_at;
      const target = (eb: Messages) => eb.and([eb("id", "=", row.id), eb("deleted_at", "=", deletedAt), eb("purge_at", ">", at), eb("purged_at", "is", null)]);
      const condition = exists(q.selectFrom("messages").select("id").where(target));
      await together(workspaceOf(me), [
        assertEvent(
          condition.sql,
          condition.args,
          event(me, "message.restore", row.id, row.project, {}, at),
        ),
        compile(q.updateTable("messages").set(RESTORED).where(target)),
      ]);
      refresh();
      await notify(ctx, row, "message_restored");
      return c.json(await messageResult(ctx, me, row.id));
    })

    .get(`${CLEAR}-preview`, async (c) =>
      c.json(await clearInfo(c.get("ctx"), c.get("me"), c.req.param("id"))),
    )
    .post(CLEAR, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = c.req.param("id");
      const info = await clearInfo(ctx, me, project);
      await requireReauth(me);
      const { confirmName } = await readJson(c.req.raw);
      if (typeof confirmName !== "string" || confirmName.trim() !== info.name)
        throw invalid("請輸入專案名稱確認");
      const clearId = randId("clear");
      const at = nowIso();
      const workspace = workspaceOf(me);
      const known = exists(q.selectFrom("projects").select("id").where("id", "=", project).where("workspace_id", "=", workspace).where("deleted_at", "is", null));
      const [, , count] = await adminWrite(
        me,
        event(me, "message.clear", clearId, project),
        [
          compile(
            q.updateTable("messages").set({ deleted_at: at, deleted_by: me.id, purge_at: info.purgeAt, clear_id: clearId })
              .where("workspace_id", "=", workspace).where("project", "=", project).where("deleted_at", "is", null).where(notEvidence),
          ),
          acknowledge("clear_id", clearId, at),
          await adminRecoveryNotice(
            me,
            project,
            "project_messages_cleared",
            at,
          ),
          ...(info.recoveryDays === 0
            ? purgeMessages(workspace, at, (eb) => eb("messages.clear_id", "=", clearId))
            : []),
        ],
        { condition: known.sql, args: known.args },
      );
      refresh();
      if (info.recoveryDays === 0)
        await expireRecoveryFiles(workspace, "clear_id", clearId);
      await notify(ctx, { project, id: clearId }, "messages_cleared");
      return c.json({ ok: true, clearId, ...info, messages: Number(count) });
    })
    .get("/api/message-clears", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      await requireAdmin(ctx, me, "查詢清空記錄");
      const { project } = queryOf(c);
      if (project) await projectAccess(ctx, me, project);
      let query = q.selectFrom("messages as m").innerJoin("projects as p", "p.id", "m.project")
        .select((eb) => ["m.clear_id", "m.project", "p.name", eb.fn.min("m.deleted_at").as("cleared_at"), eb.fn.min("m.purge_at").as("purge_at"), eb.fn.countAll<number>().as("n")])
        .where("p.workspace_id", "=", workspaceOf(me)).where("p.deleted_at", "is", null)
        .where("m.clear_id", "is not", null).where("m.purge_at", ">", nowIso()).where("m.purged_at", "is", null);
      if (project) query = query.where("m.project", "=", project);
      const rows = await all(query.groupBy(["m.clear_id", "m.project", "p.name", "p.visibility"]).orderBy("cleared_at", "desc").limit(50));
      const items = [];
      for (const row of rows) {
        if (row.project === null) continue; // the join rules this out, but the type does not know
        try {
          await projectAccess(ctx, me, row.project);
        } catch (error) {
          if (isHidden(error)) continue;
          throw error;
        }
        items.push({
          clearId: row.clear_id,
          projectId: row.project,
          name: row.name,
          canRestore: true,
          clearedAt: row.cleared_at,
          purgeAt: row.purge_at,
          messages: Number(row.n),
        });
      }
      return c.json({ items });
    })
    .post("/api/message-clears/:id/restore", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      await requireAdmin(ctx, me, "復原清空訊息");
      const clearId = c.req.param("id");
      const batch = await first(q.selectFrom("messages").select((eb) => ["project", eb.fn.min("purge_at").as("purge_at")]).where("clear_id", "=", clearId).groupBy("project"));
      if (!batch?.project || !batch.purge_at) throw missing(); // Kysely knows both can be NULL
      const { project } = batch;
      await projectAccess(ctx, me, project);
      const at = nowIso();
      if (batch.purge_at <= at) throw expired();
      const target = (eb: Messages) => eb.and([eb("clear_id", "=", clearId), eb("project", "=", project), eb("purge_at", ">", at), eb("purged_at", "is", null)]);
      const { sql: condition, args } = exists(q.selectFrom("messages").select("id").where(target));
      const [, , restored] = await adminWrite(
        me,
        event(me, "message.clear_restore", clearId, project),
        [compile(q.updateTable("messages").set(RESTORED).where(target))],
        { condition, args },
      );
      refresh();
      await notify(ctx, { project, id: clearId }, "messages_restored");
      return c.json({
        ok: true,
        clearId,
        projectId: project,
        restored: Number(restored),
      });
    });

  /** 排程：清掉到期的訊息，回傳清了幾則 */
  async function expireMessages(
    includeSecondary: boolean,
    withWorkspaceWrite: <Result>(
      workspace: string,
      work: () => Promise<Result>,
    ) => Promise<Result>,
  ) {
    const at = nowIso();
    let query = q.selectFrom("messages").select(["id", "workspace_id"]).where("deleted_at", "is not", null).where("purge_at", "<=", at).where("purged_at", "is", null);
    if (!includeSecondary) query = query.where("workspace_id", "=", "default");
    const rows = await all(query.orderBy("purge_at").orderBy("id").limit(PURGE_LIMIT));
    let count = 0;
    for (const { id, workspace_id: workspace } of rows) {
      const changes = await withWorkspaceWrite(workspace, () =>
        together(workspace, purgeMessages(workspace, at, (eb) => eb("messages.id", "=", id))),
      );
      count += changes.at(-1) ?? 0;
    }
    return count;
  }

  return {
    routes,
    together,
    timing,
    event,
    assertEvent,
    adminWrite,
    expireMessages,
    // core.js, still JavaScript, passes its clause as text
    purgeMessages: (workspace: string, at: string, clause: string, args: unknown[], auditEach?: boolean) =>
      purgeMessages(workspace, at, () => raw(clause, args), auditEach),
    messagePermissions,
    defaultDays,
    validDays,
  };
}
