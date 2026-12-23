// 刪除、復原、清空訊息，和只增不改的管理稽核（audit-log.ts 讀取）。都限在操作者目前的工作區
// Adapted from the governance behaviour in cyljacky02/aigile-oss (MIT).
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  min,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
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
import {
  app_settings,
  approvals,
  audit_log,
  card_reviews,
  decision_resolutions,
  files,
  messages,
  notifications,
  participants,
  projects,
  workspace_members,
  workspaces,
} from "../schema.ts";
import { columnsOf, statement, type Orm } from "./orm.ts";

const DAY = 86_400_000;
const DEFAULT_DAYS = 30;
const PURGE_LIMIT = 50; // 排程每次最多清幾則

type Message = Omit<typeof messages.$inferSelect, "rowid">;
interface Permissions {
  canDelete: boolean;
  canRestore: boolean;
}
/** 稽核的一筆：event 建立，assertEvent 加上條件 */
type AuditEvent = typeof audit_log.$inferInsert;

interface Deps {
  db: Db;
  orm: Orm;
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

const missing = () => new ApiError(404, "NOT_FOUND", "找不到這筆資料");
const changed = () =>
  new ApiError(409, "RECOVERY_CHANGED", "資料已變更，請重新讀取後再試");
const expired = () => new ApiError(409, "RECOVERY_EXPIRED", "已超過復原期限");
const denied = () => new ApiError(403, "NOT_ADMIN", "沒有管理這筆資料的權限");
const isHidden = (error: unknown) =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

/** 不是流程、發布或審查的證據，才能刪 */
const notEvidence = (orm: Orm) =>
  and(
    notExists(
      orm
        .select({ id: approvals.message_id })
        .from(approvals)
        .where(eq(approvals.message_id, messages.id)),
    ),
    notExists(
      orm
        .select({ id: approvals.message_id })
        .from(approvals)
        .where(eq(approvals.message_id, messages.reply_to)),
    ),
    notExists(
      orm
        .select({ id: decision_resolutions.message_id })
        .from(decision_resolutions)
        .where(eq(decision_resolutions.message_id, messages.id)),
    ),
    notExists(
      orm
        .select({ id: card_reviews.id })
        .from(card_reviews)
        .where(eq(card_reviews.message_id, messages.id)),
    ),
  );
const RESTORED = {
  deleted_at: null,
  deleted_by: null,
  purge_at: null,
  clear_id: null,
} satisfies Partial<typeof messages.$inferInsert>; // 少了這個，拼錯的欄位會被 .set() 默默忽略

export function recovery({
  db,
  orm,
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
    const [row] = await orm
      .select({ value: app_settings.value })
      .from(app_settings)
      .where(eq(app_settings.key, "recovery_days"));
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
    const [row] = await orm
      .select({
        override: workspaces.recovery_days_override,
        days: workspaces.recovery_days,
        own: workspaces.delete_own_messages,
        platform: app_settings.value,
      })
      .from(workspaces)
      .leftJoin(app_settings, eq(app_settings.key, "recovery_days"))
      .where(eq(workspaces.id, workspace));
    const defaultRecoveryDays = Number(row?.platform ?? DEFAULT_DAYS);
    const workspaceRecoveryDays =
      row?.override ?? (row && row.days !== DEFAULT_DAYS ? row.days : null);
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
  ): AuditEvent => ({
    workspace_id: workspace,
    project,
    actor_id: me?.id ?? null,
    action,
    target_id: target,
    detail: JSON.stringify(detail),
    at,
  });
  /** 條件不成立時 action 是 NULL，違反 NOT NULL，整批取消 */
  const assertEvent = (
    condition: SQL | undefined,
    audit: AuditEvent,
  ): Statement =>
    statement(
      orm.insert(audit_log).values({
        ...audit,
        action: sql`case when ${condition} then ${audit.action} else null end`,
      }),
    );
  /** 先更新工作區的版本，讓同一個工作區的管理寫入排隊。回傳的第一個數字是這一句的 */
  async function together(workspace: string, statements: Statement[]) {
    try {
      return await db.batch([
        statement(
          orm
            .update(workspaces)
            .set({ revision: sql`${workspaces.revision} + 1` })
            .where(eq(workspaces.id, workspace)),
        ),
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
  function authorityOf(me: Viewer, platform: boolean) {
    const human = and(
      eq(participants.kind, "human"),
      eq(participants.status, "active"),
    );
    const self = (condition: SQL | undefined) =>
      exists(
        orm
          .select({ id: participants.id })
          .from(participants)
          .where(and(eq(participants.id, me.id), human, condition)),
      );
    const platformAdmin = eq(participants.platform_role, "admin");
    if (platform) return self(platformAdmin);
    const workspace = workspaceOf(me);
    if (workspace !== "default")
      return or(
        self(platformAdmin),
        exists(
          orm
            .select({ id: participants.id })
            .from(workspace_members)
            .innerJoin(
              participants,
              eq(participants.id, workspace_members.participant_id),
            )
            .where(
              and(
                eq(workspace_members.workspace_id, workspace),
                eq(workspace_members.role, "admin"),
                eq(participants.id, me.id),
                human,
              ),
            ),
        ),
      );
    // 沒有人標成管理員時，最早加入的人類算管理員
    const other = alias(participants, "other");
    const members = and(
      eq(other.kind, "human"),
      eq(other.status, "active"),
      isNull(other.workspace_removed_at),
    );
    const first = orm
      .select({ id: other.id })
      .from(other)
      .where(members)
      .orderBy(asc(other.created_at), asc(other.id))
      .limit(1);
    return self(
      and(
        isNull(participants.workspace_removed_at),
        or(
          platformAdmin,
          eq(participants.is_admin, 1),
          and(
            notExists(
              orm
                .select({ id: other.id })
                .from(other)
                .where(and(members, eq(other.is_admin, 1))),
            ),
            eq(participants.id, first),
          ),
        ),
      ),
    );
  }
  const holds = async (condition: SQL | undefined) =>
    (
      await orm
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(and(eq(workspaces.id, "default"), condition))
    ).length > 0;
  async function adminWrite(
    me: Viewer,
    audit: AuditEvent,
    statements: Statement[],
    {
      platform = false,
      condition,
    }: { platform?: boolean; condition?: SQL } = {},
  ) {
    const authority = authorityOf(me, platform);
    try {
      return await together(platform ? "default" : workspaceOf(me), [
        assertEvent(and(authority, condition), audit),
        ...statements,
      ]);
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.code === "RECOVERY_CHANGED" &&
        !(await holds(authority))
      )
        throw denied();
      throw error;
    }
  }

  // ---------- 訊息 ----------
  const messageExists = (condition: SQL | undefined) =>
    exists(orm.select({ id: messages.id }).from(messages).where(condition));
  async function visibleMessage(me: Viewer, id: string) {
    const [row] = await orm
      .select(columnsOf(messages))
      .from(messages)
      .where(eq(messages.id, id));
    if (!row || !(await canSeeMessage(me, row))) throw missing();
    return row;
  }
  const isEvidence = async (id: string) =>
    !(
      await orm
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.id, id), notEvidence(orm)))
    ).length;
  const canRestore = (row: Message) =>
    !!row.deleted_at &&
    !row.purged_at &&
    row.purge_at !== null &&
    row.purge_at > nowIso();
  const acknowledge = (
    column: "id" | "clear_id",
    value: string,
    at: string,
  ): Statement =>
    statement(
      orm
        .update(notifications)
        .set({ status: "acked", acked_at: at })
        .where(
          and(
            eq(notifications.status, "pending"),
            inArray(
              notifications.message_id,
              orm
                .select({ id: messages.id })
                .from(messages)
                .where(eq(messages[column], value)),
            ),
          ),
        ),
    );
  /** 清掉到期的內容，保留列本身（回覆、編號、證據都還指得到）；跟著的檔案標成到期，由 expireRecoveryFiles 或排程刪除 */
  function purgeMessages(
    workspace: string,
    at: string,
    column: "id" | "clear_id" | "project",
    value: string,
    auditEach = true,
  ): Statement[] {
    const due = and(
      eq(messages.workspace_id, workspace),
      isNotNull(messages.deleted_at),
      lte(messages.purge_at, at),
      isNull(messages.purged_at),
      eq(messages[column], value),
    );
    const now = Date.parse(at);
    const audit = statement(
      orm.insert(audit_log).select(
        orm
          .select({
            workspace_id: messages.workspace_id,
            project: messages.project,
            action: sql<string>`'message.purge'`.as("action"),
            target_id: messages.id,
            detail: sql<string>`'{}'`.as("detail"),
            at: sql<string>`${at}`.as("at"),
          })
          .from(messages)
          .where(due),
      ),
    );
    return [
      ...(auditEach ? [audit] : []),
      statement(
        orm
          .update(files)
          .set({ expires_at: now })
          .where(
            and(
              eq(files.workspace_id, workspace),
              isNull(files.deleted_at),
              gt(files.expires_at, now),
              exists(
                orm
                  .select({ id: messages.id })
                  .from(messages)
                  .where(
                    and(
                      due,
                      or(
                        eq(messages.id, files.message_id),
                        eq(messages.file_id, files.id),
                      ),
                    ),
                  ),
              ),
              notExists(
                orm
                  .select({ id: messages.id })
                  .from(messages)
                  .where(
                    and(
                      eq(messages.workspace_id, workspace),
                      isNull(messages.deleted_at),
                      eq(messages.file_id, files.id),
                    ),
                  ),
              ),
            ),
          ),
      ),
      statement(
        orm
          .update(messages)
          .set({ text: "", doc_ids: null, purged_at: at })
          .where(due),
      ),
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
    const [counts] = await orm
      .select({ messages: count(), files: count(messages.file_id) })
      .from(messages)
      .where(
        and(
          eq(messages.workspace_id, workspace),
          eq(messages.project, id),
          isNull(messages.deleted_at),
          notEvidence(orm),
        ),
      );
    const { days, purgeAt } = await timing(workspace);
    return {
      projectId: id,
      name: project.name,
      counts,
      recoveryDays: days,
      purgeAt,
      canClear: true,
    };
  }

  const setWorkspace = (
    id: string,
    set: Partial<typeof workspaces.$inferInsert>,
  ) => statement(orm.update(workspaces).set(set).where(eq(workspaces.id, id)));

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
        statements.push(
          setWorkspace(workspace, {
            recovery_days: 30,
            // null＝跟著平台預設
            recovery_days_override:
              recoveryDays === null ? null : validDays(recoveryDays),
          }),
        );
      if (deleteOwnMessages !== undefined) {
        if (deleteOwnMessages !== "admins" && deleteOwnMessages !== "members")
          throw invalid("刪除權限需為 admins 或 members");
        statements.push(
          setWorkspace(workspace, { delete_own_messages: deleteOwnMessages }),
        );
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
      const target = and(eq(messages.id, row.id), isNull(messages.deleted_at));
      await together(workspace, [
        assertEvent(
          messageExists(and(target, notEvidence(orm))),
          event(me, "message.delete", row.id, row.project, { days }, at),
        ),
        statement(
          orm
            .update(messages)
            .set({
              deleted_at: at,
              deleted_by: me.id,
              purge_at: purgeAt,
              clear_id: null,
            })
            .where(target),
        ),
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
      const target = and(
        eq(messages.id, row.id),
        eq(messages.deleted_at, row.deleted_at!),
        gt(messages.purge_at, at),
        isNull(messages.purged_at),
      );
      await together(workspaceOf(me), [
        assertEvent(
          messageExists(target),
          event(me, "message.restore", row.id, row.project, {}, at),
        ),
        statement(orm.update(messages).set(RESTORED).where(target)),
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
      const [, , cleared] = await adminWrite(
        me,
        event(me, "message.clear", clearId, project),
        [
          statement(
            orm
              .update(messages)
              .set({
                deleted_at: at,
                deleted_by: me.id,
                purge_at: info.purgeAt,
                clear_id: clearId,
              })
              .where(
                and(
                  eq(messages.workspace_id, workspace),
                  eq(messages.project, project),
                  isNull(messages.deleted_at),
                  notEvidence(orm),
                ),
              ),
          ),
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
          condition: exists(
            orm
              .select({ id: projects.id })
              .from(projects)
              .where(
                and(
                  eq(projects.id, project),
                  eq(projects.workspace_id, workspace),
                  isNull(projects.deleted_at),
                ),
              ),
          ),
        },
      );
      refresh();
      if (info.recoveryDays === 0)
        await expireRecoveryFiles(workspace, "clear_id", clearId);
      await notify(ctx, { project, id: clearId }, "messages_cleared");
      return c.json({ ok: true, clearId, ...info, messages: Number(cleared) });
    })
    .get("/api/message-clears", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      await requireAdmin(ctx, me, "查詢清空記錄");
      const { project } = queryOf(c);
      if (project) await projectAccess(ctx, me, project);
      const rows = await orm
        .select({
          clear_id: messages.clear_id,
          project: messages.project,
          name: projects.name,
          cleared_at: min(messages.deleted_at),
          purge_at: min(messages.purge_at),
          n: count(),
        })
        .from(messages)
        .innerJoin(projects, eq(projects.id, messages.project))
        .where(
          and(
            eq(projects.workspace_id, workspaceOf(me)),
            isNull(projects.deleted_at),
            isNotNull(messages.clear_id),
            gt(messages.purge_at, nowIso()),
            isNull(messages.purged_at),
            project ? eq(messages.project, project) : undefined,
          ),
        )
        .groupBy(
          messages.clear_id,
          messages.project,
          projects.name,
          projects.visibility,
        )
        .orderBy(desc(min(messages.deleted_at)))
        .limit(50);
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
      const [batch] = await orm
        .select({
          project: messages.project,
          purge_at: min(messages.purge_at),
        })
        .from(messages)
        .where(eq(messages.clear_id, clearId))
        .groupBy(messages.project);
      if (!batch?.project || !batch.purge_at) throw missing();
      const { project } = batch;
      await projectAccess(ctx, me, project);
      const at = nowIso();
      if (batch.purge_at <= at) throw expired();
      const target = and(
        eq(messages.clear_id, clearId),
        eq(messages.project, project),
        gt(messages.purge_at, at),
        isNull(messages.purged_at),
      );
      const [, , restored] = await adminWrite(
        me,
        event(me, "message.clear_restore", clearId, project),
        [statement(orm.update(messages).set(RESTORED).where(target))],
        { condition: messageExists(target) },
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
    const rows = await orm
      .select({ id: messages.id, workspace_id: messages.workspace_id })
      .from(messages)
      .where(
        and(
          isNotNull(messages.deleted_at),
          lte(messages.purge_at, at),
          isNull(messages.purged_at),
          includeSecondary ? undefined : eq(messages.workspace_id, "default"),
        ),
      )
      .orderBy(asc(messages.purge_at), asc(messages.id))
      .limit(PURGE_LIMIT);
    let purged = 0;
    for (const { id, workspace_id: workspace } of rows) {
      const changes = await withWorkspaceWrite(workspace, () =>
        together(workspace, purgeMessages(workspace, at, "id", id)),
      );
      purged += changes.at(-1) ?? 0;
    }
    return purged;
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
