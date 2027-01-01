// 刪除、復原、清空訊息，和到期清除。都限在操作者目前的工作區
// Adapted from the governance behaviour in cyljacky02/aigile-oss (MIT).
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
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
import type { adminNotices } from "../access/admin-notices.ts";
import { changed, denied, type AdminWrites } from "../access/admin-writes.ts";
import {
  ApiError,
  invalid,
  queryOf,
  type ApiEnv,
  type ReadJson,
  type RequestScope,
  type Statement,
  type Viewer,
} from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import {
  approvals,
  audit_log,
  card_reviews,
  decision_resolutions,
  files,
  messages,
  notifications,
  projects,
} from "../db/schema.ts";
import type { RecoveryPolicy } from "../access/recovery-policy.ts";

const PURGE_LIMIT = 50; // 排程每次最多清幾則
const CLEARS_LIMIT = 50;

type Message = typeof messages.$inferSelect;
interface Permissions {
  canDelete: boolean;
  canRestore: boolean;
}
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Viewer): void;
  requireAdmin(ctx: RequestScope, me: Viewer, what: string): Promise<void>;
  requireReauth(me: Viewer): Promise<unknown>;
  isAdmin(ctx: RequestScope, me: Viewer): Promise<boolean>;
  assertWritable(me: Viewer, project: string | null): Promise<void>;
  projectAccess(
    ctx: RequestScope,
    me: Viewer,
    project: string,
  ): Promise<typeof projects.$inferSelect>;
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
  noticesFor: ReturnType<typeof adminNotices>;
  /** 清掉跟著這些訊息的檔案 */
  removeFiles(
    workspace: string,
    column: "id" | "clear_id",
    value: string,
  ): Promise<unknown>;
  writes: Pick<
    AdminWrites,
    "adminWrite" | "assertEvent" | "event" | "together"
  >;
  policy: Pick<RecoveryPolicy, "policyFor" | "timing">;
}

const missing = () => new ApiError(404, "NOT_FOUND", "找不到這筆資料");
const expired = () => new ApiError(409, "RECOVERY_EXPIRED", "已超過復原期限");
const isHidden = (error: unknown) =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

/**
 * 清掉到期的內容，保留列本身（回覆、編號、證據都還指得到）。
 * 跟著的檔案標成到期，由 removeFiles 或排程刪除。最後一句改了幾筆，就是清了幾則
 */
export function purgeMessages(
  orm: Orm,
  workspace: string,
  at: string,
  which: SQL,
  { auditEach = true } = {},
): Statement[] {
  const isDue = and(
    eq(messages.workspace_id, workspace),
    isNotNull(messages.deleted_at),
    lte(messages.purge_at, at),
    isNull(messages.purged_at),
    which,
  );
  const audit = orm.insert(audit_log).select(
    orm
      .select({
        workspace_id: messages.workspace_id,
        project: messages.project,
        action: sql<string>`'message.purge'`.as("action"),
        target_id: messages.id,
        detail: sql`'{}'`.as("detail"),
        at: sql<string>`${at}::text`.as("at"),
      })
      .from(messages)
      .where(isDue),
  );
  const now = Date.parse(at);
  const live = alias(messages, "live");
  const attached = orm
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        isDue,
        or(eq(messages.id, files.message_id), eq(messages.file_id, files.id)),
      ),
    );
  const stillUsed = orm
    .select({ id: live.id })
    .from(live)
    .where(
      and(
        eq(live.workspace_id, workspace),
        isNull(live.deleted_at),
        eq(live.file_id, files.id),
      ),
    );
  const expireFiles = orm
    .update(files)
    .set({ expires_at: now })
    .where(
      and(
        eq(files.workspace_id, workspace),
        isNull(files.deleted_at),
        gt(files.expires_at, now),
        exists(attached),
        notExists(stillUsed),
      ),
    );
  const erase = orm
    .update(messages)
    .set({ text: "", doc_ids: null, purged_at: at })
    .where(isDue);
  return [
    ...(auditEach ? [asStatement(audit)] : []),
    asStatement(expireFiles),
    asStatement(erase),
  ];
}

export function messageRecovery({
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
  noticesFor,
  removeFiles,
  writes,
  policy,
}: Deps) {
  // ---------- 共用 ----------
  /** 不是流程、發布或審查的證據，才能刪 */
  function isNotEvidence() {
    const found = { found: sql`1` };
    return and(
      notExists(
        orm
          .select(found)
          .from(approvals)
          .where(
            or(
              eq(approvals.message_id, messages.id),
              eq(approvals.message_id, messages.reply_to),
            ),
          ),
      ),
      notExists(
        orm
          .select(found)
          .from(decision_resolutions)
          .where(eq(decision_resolutions.message_id, messages.id)),
      ),
      notExists(
        orm
          .select(found)
          .from(card_reviews)
          .where(eq(card_reviews.message_id, messages.id)),
      ),
    );
  }
  const anyMessage = (condition: SQL | undefined) =>
    exists(orm.select({ id: messages.id }).from(messages).where(condition));
  const isEvidence = async (id: string) =>
    !(await orm.$count(messages, and(eq(messages.id, id), isNotEvidence())));
  async function visibleMessage(me: Viewer, id: string) {
    const [row] = await orm.select().from(messages).where(eq(messages.id, id));
    if (!row || !(await canSeeMessage(me, row))) throw missing();
    return row;
  }
  const canRestore = (row: Message) =>
    !!row.deleted_at &&
    !row.purged_at &&
    row.purge_at !== null &&
    row.purge_at > nowIso();
  /** 這些訊息的通知一起結束 */
  const acknowledge = (which: SQL, at: string) =>
    asStatement(
      orm
        .update(notifications)
        .set({ status: "acked", acked_at: at })
        .where(
          and(
            eq(notifications.status, "pending"),
            sql`${notifications.message_id} IN ${orm.select({ id: messages.id }).from(messages).where(which)}`,
          ),
        ),
    );
  const bringBack = (which: SQL | undefined) =>
    asStatement(
      orm
        .update(messages)
        .set({
          deleted_at: null,
          deleted_by: null,
          purge_at: null,
          clear_id: null,
        })
        .where(which),
    );

  // ---------- 誰能刪、能復原 ----------
  async function permissions(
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
    const { deleteOwnMessages } = await policy.policyFor(workspaceOf(me));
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
        ...(await permissions(ctx, me, row)),
      },
    };
  }

  // ---------- 清空專案 ----------
  const clearable = (workspace: string, project: string) =>
    and(
      eq(messages.workspace_id, workspace),
      eq(messages.project, project),
      isNull(messages.deleted_at),
      isNotEvidence(),
    );
  async function clearInfo(ctx: RequestScope, me: Viewer, id: string) {
    await requireAdmin(ctx, me, "清空專案訊息");
    const project = await projectAccess(ctx, me, id);
    const workspace = workspaceOf(me);
    const [counts] = await orm
      .select({ messages: count(), files: count(messages.file_id) })
      .from(messages)
      .where(clearable(workspace, id));
    const { days, purgeAt } = await policy.timing(workspace);
    return {
      projectId: id,
      name: project.name,
      counts,
      recoveryDays: days,
      purgeAt,
      canClear: true,
    };
  }
  /** 還能復原的清空，最近的在前 */
  async function readClears(workspace: string, project: string | undefined) {
    const clearedAt = min(messages.deleted_at);
    return orm
      .select({
        clearId: messages.clear_id,
        projectId: projects.id,
        name: projects.name,
        clearedAt,
        purgeAt: min(messages.purge_at),
        messages: count(),
      })
      .from(messages)
      .innerJoin(projects, eq(projects.id, messages.project))
      .where(
        and(
          eq(projects.workspace_id, workspace),
          isNull(projects.deleted_at),
          isNotNull(messages.clear_id),
          gt(messages.purge_at, nowIso()),
          isNull(messages.purged_at),
          project ? eq(messages.project, project) : undefined,
        ),
      )
      .groupBy(messages.clear_id, projects.id, projects.name)
      .orderBy(desc(clearedAt))
      .limit(CLEARS_LIMIT);
  }

  const CLEAR = "/api/projects/:id/messages/clear";
  const routes = new Hono<ApiEnv>()
    .delete("/api/messages/:id", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      requireHuman(me);
      const row = await visibleMessage(me, c.req.param("id"));
      const { id, project } = row;
      const workspace = workspaceOf(me);
      if (row.deleted_at)
        throw new ApiError(410, "MESSAGE_DELETED", "這則訊息已刪除");
      await assertWritable(me, project);
      const { deleteOwnMessages } = await policy.policyFor(workspace);
      const own = row.author_id === me.id && deleteOwnMessages !== "admins";
      if (!own && !(await isAdmin(ctx, me))) throw denied();
      if (await isEvidence(id))
        throw new ApiError(
          409,
          "PROTECTED_EVIDENCE",
          "流程、發布或審查證據需要保留",
        );
      const { at, days, purgeAt } = await policy.timing(workspace);
      const isThis = eq(messages.id, id);
      const target = and(isThis, isNull(messages.deleted_at));
      await writes.together(workspace, [
        writes.assertEvent(
          anyMessage(and(target, isNotEvidence())),
          writes.event(me, "message.delete", id, project, { days }, at),
        ),
        asStatement(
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
        acknowledge(isThis, at),
        ...(days === 0 ? purgeMessages(orm, workspace, at, isThis) : []),
      ]);
      refresh();
      if (days === 0) await removeFiles(workspace, "id", id);
      await notify(ctx, row, "message_deleted");
      return c.json(await messageResult(ctx, me, id));
    })
    .post("/api/messages/:id/restore", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      requireHuman(me);
      const row = await visibleMessage(me, c.req.param("id"));
      const { id, project, deleted_at } = row;
      await assertWritable(me, project);
      // 自己刪的才能自己復原
      const own = row.author_id === me.id && row.deleted_by === me.id;
      if (!own && !(await isAdmin(ctx, me))) throw denied();
      if (!deleted_at) throw changed();
      if (!canRestore(row)) throw expired();
      const at = nowIso();
      const target = and(
        eq(messages.id, id),
        eq(messages.deleted_at, deleted_at),
        gt(messages.purge_at, at),
        isNull(messages.purged_at),
      );
      await writes.together(workspaceOf(me), [
        writes.assertEvent(
          anyMessage(target),
          writes.event(me, "message.restore", id, project, {}, at),
        ),
        bringBack(target),
      ]);
      refresh();
      await notify(ctx, row, "message_restored");
      return c.json(await messageResult(ctx, me, id));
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
      const isCleared = eq(messages.clear_id, clearId);
      const isNow = info.recoveryDays === 0;
      const [, , cleared] = await writes.adminWrite(
        me,
        writes.event(me, "message.clear", clearId, project),
        [
          asStatement(
            orm
              .update(messages)
              .set({
                deleted_at: at,
                deleted_by: me.id,
                purge_at: info.purgeAt,
                clear_id: clearId,
              })
              .where(clearable(workspace, project)),
          ),
          acknowledge(isCleared, at),
          ...(await noticesFor(me, project, "project_messages_cleared", at)),
          ...(isNow ? purgeMessages(orm, workspace, at, isCleared) : []),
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
      if (isNow) await removeFiles(workspace, "clear_id", clearId);
      await notify(ctx, { project, id: clearId }, "messages_cleared");
      return c.json({ ok: true, clearId, ...info, messages: cleared });
    })
    .get("/api/message-clears", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      await requireAdmin(ctx, me, "查詢清空記錄");
      const { project } = queryOf(c);
      if (project) await projectAccess(ctx, me, project);
      const items = [];
      for (const clear of await readClears(workspaceOf(me), project)) {
        try {
          await projectAccess(ctx, me, clear.projectId);
        } catch (error) {
          if (isHidden(error)) continue;
          throw error;
        }
        items.push({ ...clear, canRestore: true });
      }
      return c.json({ items });
    })
    .post("/api/message-clears/:id/restore", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      await requireAdmin(ctx, me, "復原清空訊息");
      const clearId = c.req.param("id");
      const [clear] = await orm
        .select({ project: messages.project, purgeAt: min(messages.purge_at) })
        .from(messages)
        .where(eq(messages.clear_id, clearId))
        .groupBy(messages.project);
      if (!clear?.project || !clear.purgeAt) throw missing();
      const { project } = clear;
      await projectAccess(ctx, me, project);
      const at = nowIso();
      if (clear.purgeAt <= at) throw expired();
      const target = and(
        eq(messages.clear_id, clearId),
        eq(messages.project, project),
        gt(messages.purge_at, at),
        isNull(messages.purged_at),
      );
      const [, , restored] = await writes.adminWrite(
        me,
        writes.event(me, "message.clear_restore", clearId, project),
        [bringBack(target)],
        { condition: anyMessage(target) },
      );
      refresh();
      await notify(ctx, { project, id: clearId }, "messages_restored");
      return c.json({ ok: true, clearId, projectId: project, restored });
    });

  /** 排程：清掉到期的訊息，回傳清了幾則 */
  async function purgeExpired(
    includeSecondary: boolean,
    withWorkspaceWrite: <Result>(
      workspace: string,
      work: () => Promise<Result>,
    ) => Promise<Result>,
  ) {
    const at = nowIso();
    const due = await orm
      .select({ id: messages.id, workspace: messages.workspace_id })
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
    for (const { id, workspace } of due) {
      const changes = await withWorkspaceWrite(workspace, () =>
        writes.together(
          workspace,
          purgeMessages(orm, workspace, at, eq(messages.id, id)),
        ),
      );
      purged += changes.at(-1) ?? 0;
    }
    return purged;
  }
  return { routes, permissions, purgeExpired };
}
