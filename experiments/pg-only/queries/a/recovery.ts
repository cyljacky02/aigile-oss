// 刪除、復原、清空訊息，和只增不改的管理稽核（audit-log.ts 讀取）。都限在操作者目前的工作區
// Adapted from the governance behaviour in cyljacky02/aigile-oss (MIT).
import { Hono } from "hono";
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
} from "../../../../src/api.ts";
import { params, type Bind } from "./sql.ts";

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
/** 一段 SQL 條件，參數由 $ 編號 */
export type Condition = ($: Bind) => string;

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

/** access-policy.js 的 workspaceAdminSql，工作區不是 default 的那一半 */
const workspaceAdmin =
  (workspace: string, id: string): Condition =>
  ($) =>
    `(EXISTS (SELECT 1 FROM participants WHERE id = ${$(id)} AND kind = 'human' AND status = 'active' AND platform_role = 'admin')
      OR EXISTS (SELECT 1 FROM workspace_members m JOIN participants p ON p.id = m.participant_id
        WHERE m.workspace_id = ${$(workspace)} AND p.id = ${$(id)} AND p.kind = 'human' AND p.status = 'active' AND m.role = 'admin'))`;
const missing = () => new ApiError(404, "NOT_FOUND", "找不到這筆資料");
const changed = () =>
  new ApiError(409, "RECOVERY_CHANGED", "資料已變更，請重新讀取後再試");
const expired = () => new ApiError(409, "RECOVERY_EXPIRED", "已超過復原期限");
const denied = () => new ApiError(403, "NOT_ADMIN", "沒有管理這筆資料的權限");
const isHidden = (error: unknown) =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

/** 不是流程、發布或審查的證據，才能刪 */
const NOT_EVIDENCE = `NOT EXISTS (SELECT 1 FROM approvals a WHERE a.message_id = messages.id)
  AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.message_id = messages.reply_to)
  AND NOT EXISTS (SELECT 1 FROM decision_resolutions d WHERE d.message_id = messages.id)
  AND NOT EXISTS (SELECT 1 FROM card_reviews r WHERE r.message_id = messages.id)`;
const RESTORE =
  "UPDATE messages SET deleted_at = NULL, deleted_by = NULL, purge_at = NULL, clear_id = NULL";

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
  // ---------- 復原政策 ----------
  async function defaultDays() {
    const row = await db.get<Row<"app_settings", "value">>(
      "SELECT value FROM app_settings WHERE key = 'recovery_days'",
    );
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
    const row = await db.get<{
      override: number | null;
      own: string;
      platform: string;
    }>(
      `SELECT COALESCE(w.recovery_days_override, NULLIF(w.recovery_days, 30)) AS override,
      w.delete_own_messages AS own, COALESCE(s.value, '30') AS platform
      FROM workspaces w LEFT JOIN app_settings s ON s.key = 'recovery_days' WHERE w.id = $1`,
      workspace,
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
    "INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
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
    condition: Condition,
    [, [workspace, project, actor, action, target, detail, at]]: AuditEvent,
  ): Statement => {
    const { $, values } = params();
    return [
      `INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at)
      VALUES (${$(workspace)}, ${$(project)}, ${$(actor)}, CASE WHEN ${condition($)} THEN ${$(action)} ELSE NULL END,
        ${$(target)}, ${$(detail)}, ${$(at)})`,
      values,
    ];
  };
  /** 先更新工作區的版本，讓同一個工作區的管理寫入排隊。回傳的第一個數字是這一句的 */
  async function together(workspace: string, statements: Statement[]) {
    try {
      return await db.batch([
        [
          "UPDATE workspaces SET revision = revision + 1 WHERE id = $1",
          [workspace],
        ],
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
      return ($) =>
        `EXISTS (SELECT 1 FROM participants WHERE id = ${$(me.id)} AND kind = 'human' AND status = 'active' AND platform_role = 'admin')`;
    if (workspaceOf(me) !== "default")
      return workspaceAdmin(workspaceOf(me), me.id);
    // 沒有人標成管理員時，最早加入的人類算管理員
    return ($) =>
      `EXISTS (SELECT 1 FROM participants p WHERE p.id = ${$(me.id)} AND p.kind = 'human' AND p.status = 'active'
        AND p.workspace_removed_at IS NULL AND (p.platform_role = 'admin' OR p.is_admin = 1 OR
          (NOT EXISTS (SELECT 1 FROM participants WHERE kind = 'human' AND status = 'active' AND workspace_removed_at IS NULL AND is_admin = 1)
            AND p.id = (SELECT id FROM participants WHERE kind = 'human' AND status = 'active' AND workspace_removed_at IS NULL
              ORDER BY created_at, id LIMIT 1))))`;
  }
  async function adminWrite(
    me: Viewer,
    audit: AuditEvent,
    statements: Statement[],
    {
      platform = false,
      condition = () => "TRUE",
    }: { platform?: boolean; condition?: Condition } = {},
  ) {
    const authority = authorityOf(me, platform);
    try {
      return await together(platform ? "default" : workspaceOf(me), [
        assertEvent(($) => `${authority($)} AND (${condition($)})`, audit),
        ...statements,
      ]);
    } catch (error) {
      const { $, values } = params();
      if (
        error instanceof ApiError &&
        error.code === "RECOVERY_CHANGED" &&
        !(await db.get(`SELECT 1 WHERE ${authority($)}`, ...values))
      )
        throw denied();
      throw error;
    }
  }

  // ---------- 訊息 ----------
  async function visibleMessage(me: Viewer, id: string) {
    const row = await db.get<Message>(
      "SELECT * FROM messages WHERE id = $1",
      id,
    );
    if (!row || !(await canSeeMessage(me, row))) throw missing();
    return row;
  }
  const isEvidence = async (id: string) =>
    !(await db.get(
      `SELECT 1 FROM messages WHERE id = $1 AND ${NOT_EVIDENCE}`,
      id,
    ));
  const canRestore = (row: Message) =>
    !!row.deleted_at &&
    !row.purged_at &&
    row.purge_at !== null &&
    row.purge_at > nowIso();
  const acknowledge = (
    column: "id" | "clear_id",
    value: string,
    at: string,
  ): Statement => [
    `UPDATE notifications SET status = 'acked', acked_at = $1 WHERE status = 'pending'
      AND message_id IN (SELECT id FROM messages WHERE ${column} = $2)`,
    [at, value],
  ];
  /** 清掉到期的內容，保留列本身（回覆、編號、證據都還指得到）；跟著的檔案標成到期，由 expireRecoveryFiles 或排程刪除 */
  function purgeMessages(
    workspace: string,
    at: string,
    column: "id" | "clear_id" | "project",
    value: string,
    auditEach = true,
  ): Statement[] {
    const due =
      `workspace_id = $1 AND deleted_at IS NOT NULL AND purge_at <= $2 AND purged_at IS NULL AND ${column} = $3` as const;
    const values = [workspace, at, value];
    const audit: Statement = [
      `INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at)
        SELECT workspace_id, project, NULL, 'message.purge', id, '{}', $2 FROM messages WHERE ${due}`,
      values,
    ];
    return [
      ...(auditEach ? [audit] : []),
      [
        `UPDATE files SET expires_at = $4 WHERE workspace_id = $1 AND deleted_at IS NULL AND expires_at > $4
        AND EXISTS (SELECT 1 FROM messages WHERE ${due} AND (messages.id = files.message_id OR messages.file_id = files.id))
        AND NOT EXISTS (SELECT 1 FROM messages WHERE workspace_id = $1 AND deleted_at IS NULL AND file_id = files.id)`,
        [...values, Date.parse(at)],
      ],
      [
        `UPDATE messages SET text = '', doc_ids = NULL, purged_at = $2 WHERE ${due}`,
        values,
      ],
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
    const counts = await db.get<{ messages: number; files: number }>(
      `SELECT COUNT(*) AS messages, COUNT(file_id) AS files
      FROM messages WHERE workspace_id = $1 AND project = $2 AND deleted_at IS NULL AND ${NOT_EVIDENCE}`,
      workspace,
      id,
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
        statements.push([
          "UPDATE workspaces SET recovery_days = 30, recovery_days_override = $1 WHERE id = $2",
          // null＝跟著平台預設
          [recoveryDays === null ? null : validDays(recoveryDays), workspace],
        ]);
      if (deleteOwnMessages !== undefined) {
        if (deleteOwnMessages !== "admins" && deleteOwnMessages !== "members")
          throw invalid("刪除權限需為 admins 或 members");
        statements.push([
          "UPDATE workspaces SET delete_own_messages = $1 WHERE id = $2",
          [deleteOwnMessages, workspace],
        ]);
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
      await together(workspace, [
        assertEvent(
          ($) =>
            `EXISTS (SELECT 1 FROM messages WHERE id = ${$(row.id)} AND deleted_at IS NULL AND ${NOT_EVIDENCE})`,
          event(me, "message.delete", row.id, row.project, { days }, at),
        ),
        [
          "UPDATE messages SET deleted_at = $1, deleted_by = $2, purge_at = $3, clear_id = NULL WHERE id = $4 AND deleted_at IS NULL",
          [at, me.id, purgeAt, row.id],
        ],
        acknowledge("id", row.id, at),
        ...(days === 0 ? purgeMessages(workspace, at, "id", row.id) : []),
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
      const target: Condition = ($) =>
        `id = ${$(row.id)} AND deleted_at = ${$(row.deleted_at)} AND purge_at > ${$(at)} AND purged_at IS NULL`;
      const { $, values } = params();
      await together(workspaceOf(me), [
        assertEvent(
          ($) => `EXISTS (SELECT 1 FROM messages WHERE ${target($)})`,
          event(me, "message.restore", row.id, row.project, {}, at),
        ),
        [`${RESTORE} WHERE ${target($)}`, values],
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
      const [, , count] = await adminWrite(
        me,
        event(me, "message.clear", clearId, project),
        [
          [
            `UPDATE messages SET deleted_at = $1, deleted_by = $2, purge_at = $3, clear_id = $4
            WHERE workspace_id = $5 AND project = $6 AND deleted_at IS NULL AND ${NOT_EVIDENCE}`,
            [at, me.id, info.purgeAt, clearId, workspace, project],
          ],
          acknowledge("clear_id", clearId, at),
          await adminRecoveryNotice(
            me,
            project,
            "project_messages_cleared",
            at,
          ),
          ...(info.recoveryDays === 0
            ? purgeMessages(workspace, at, "clear_id", clearId)
            : []),
        ],
        {
          condition: ($) =>
            `EXISTS (SELECT 1 FROM projects WHERE id = ${$(project)} AND workspace_id = ${$(workspace)} AND deleted_at IS NULL)`,
        },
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
      const rows = await db.all<
        Row<"messages", "clear_id" | "project" | "purge_at"> &
          Row<"projects", "name"> & { cleared_at: string; n: number }
      >(
        `SELECT m.clear_id, m.project, p.name, MIN(m.deleted_at) AS cleared_at, MIN(m.purge_at) AS purge_at, COUNT(*) AS n
        FROM messages m JOIN projects p ON p.id = m.project WHERE p.workspace_id = $1 AND p.deleted_at IS NULL
        AND m.clear_id IS NOT NULL AND m.purge_at > $2 AND m.purged_at IS NULL
        AND ($3::text IS NULL OR m.project = $3) GROUP BY m.clear_id, m.project, p.name, p.visibility
        ORDER BY cleared_at DESC LIMIT 50`,
        workspaceOf(me),
        nowIso(),
        project || null,
      );
      const items = [];
      for (const row of rows) {
        if (!row.project) continue; // 已經 JOIN projects，不會是空的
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
      const batch = await db.get<Row<"messages", "project" | "purge_at">>(
        "SELECT project, MIN(purge_at) AS purge_at FROM messages WHERE clear_id = $1 GROUP BY project",
        clearId,
      );
      if (!batch?.project || !batch.purge_at) throw missing();
      const { project } = batch;
      await projectAccess(ctx, me, project);
      const at = nowIso();
      if (batch.purge_at <= at) throw expired();
      const target: Condition = ($) =>
        `clear_id = ${$(clearId)} AND project = ${$(project)} AND purge_at > ${$(at)} AND purged_at IS NULL`;
      const { $, values } = params();
      const [, , restored] = await adminWrite(
        me,
        event(me, "message.clear_restore", clearId, project),
        [[`${RESTORE} WHERE ${target($)}`, values]],
        {
          condition: ($) =>
            `EXISTS (SELECT 1 FROM messages WHERE ${target($)})`,
        },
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
    const rows = await db.all<Row<"messages", "id" | "workspace_id">>(
      `SELECT id, workspace_id FROM messages WHERE deleted_at IS NOT NULL AND purge_at <= $1
      AND purged_at IS NULL ${includeSecondary ? "" : "AND workspace_id = 'default'"} ORDER BY purge_at, id LIMIT ${PURGE_LIMIT}`,
      at,
    );
    let count = 0;
    for (const { id, workspace_id: workspace } of rows) {
      const changes = await withWorkspaceWrite(workspace, () =>
        together(workspace, purgeMessages(workspace, at, "id", id)),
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
    purgeMessages,
    messagePermissions,
    defaultDays,
    validDays,
  };
}
