// 管理操作的寫入：資料和稽核（audit-log.ts 讀取）一起存，條件不成立就整批取消
import {
  and,
  asc,
  eq,
  exists,
  isNull,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { HOME, type AdminConditions } from "./admin-conditions.ts";
import { ApiError, type Db, type Person, type Statement } from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { audit_log, participants, workspaces } from "../db/schema.ts";

export type AuditEntry = typeof audit_log.$inferInsert;
interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  workspaceOf(me: Pick<Person, "id"> & { workspace_id?: string }): string;
  conditions: AdminConditions;
}
interface AdminWriteOptions {
  /** 要平台管理員；沒有就是工作區管理員 */
  platform?: boolean;
  /** 寫入當下還要成立的條件 */
  condition?: SQL;
}

export const changed = () =>
  new ApiError(409, "RECOVERY_CHANGED", "資料已變更，請重新讀取後再試");
export const denied = () =>
  new ApiError(403, "NOT_ADMIN", "沒有管理這筆資料的權限");
export const isChanged = (error: unknown) =>
  error instanceof ApiError && error.code === "RECOVERY_CHANGED";

export function adminWrites({
  orm,
  db,
  nowIso,
  workspaceOf,
  conditions,
}: Deps) {
  /** 稽核的一筆。me 是 null：系統做的 */
  const event = (
    me: Pick<Person, "id"> | null,
    action: string,
    target: string,
    project: string | null = null,
    detail: object = {},
    at = nowIso(),
    workspace = me ? workspaceOf(me) : "default",
  ): AuditEntry => ({
    workspace_id: workspace,
    project,
    actor_id: me?.id ?? null,
    action,
    target_id: target,
    detail,
    at,
  });
  const record = (entry: AuditEntry) =>
    asStatement(orm.insert(audit_log).values(entry));
  /** 條件不成立時 action 是 NULL，違反 NOT NULL，整批取消 */
  const assertEvent = (condition: SQL, entry: AuditEntry) =>
    asStatement(
      orm.insert(audit_log).values({
        ...entry,
        action: sql`CASE WHEN ${condition} THEN ${entry.action} ELSE NULL END`,
      }),
    );
  /** 先更新工作區的版本，讓同一個工作區的管理寫入排隊。回傳的第一個數字是這一句的 */
  async function together(workspace: string, statements: Statement[]) {
    const queue = orm
      .update(workspaces)
      .set({ revision: sql`${workspaces.revision} + 1` })
      .where(eq(workspaces.id, workspace));
    try {
      return await db.batch([asStatement(queue), ...statements]);
    } catch (error) {
      const { code }: { code?: string } = Object(error);
      // 23502 是 NOT NULL（上面的條件不成立）、40P01 是互相等待
      if (code === "23502" || code === "40P01") throw changed();
      throw error;
    }
  }

  /** 這個人現在還是不是管理員 */
  function authorityOf(me: Pick<Person, "id">, isPlatform: boolean): SQL {
    const isMe = and(
      eq(participants.id, me.id),
      eq(participants.kind, "human"),
      eq(participants.status, "active"),
    );
    const mine = (condition: SQL | undefined) =>
      exists(
        orm
          .select({ id: participants.id })
          .from(participants)
          .where(and(isMe, condition)),
      );
    const isPlatformAdmin = eq(participants.platform_role, "admin");
    if (isPlatform) return conditions.platformAdmin(me.id);
    const workspace = workspaceOf(me);
    if (workspace !== HOME) return conditions.workspaceAdmin(workspace, me.id);
    // 沒有人標成管理員時，最早加入的人類算管理員
    const other = alias(participants, "other");
    const isMember = and(
      eq(other.kind, "human"),
      eq(other.status, "active"),
      isNull(other.workspace_removed_at),
    );
    const marked = orm
      .select({ id: other.id })
      .from(other)
      .where(and(isMember, eq(other.is_admin, 1)));
    const first = orm
      .select({ id: other.id })
      .from(other)
      .where(isMember)
      .orderBy(asc(other.created_at), asc(other.id))
      .limit(1);
    return mine(
      and(
        isNull(participants.workspace_removed_at),
        or(
          isPlatformAdmin,
          eq(participants.is_admin, 1),
          and(notExists(marked), eq(participants.id, sql`(${first})`)),
        ),
      ),
    );
  }
  /** 寫入當下還是管理員、條件也成立，才存。回傳每一句改了幾筆；前兩個是排隊和稽核 */
  async function adminWrite(
    me: Pick<Person, "id">,
    entry: AuditEntry,
    statements: Statement[],
    { platform = false, condition }: AdminWriteOptions = {},
  ) {
    const authority = authorityOf(me, platform);
    const isAllowed = condition
      ? sql`${authority} AND ${condition}`
      : authority;
    try {
      return await together(platform ? "default" : workspaceOf(me), [
        assertEvent(isAllowed, entry),
        ...statements,
      ]);
    } catch (error) {
      if (!isChanged(error)) throw error;
      const {
        rows: [now],
      } = await orm.execute<{ is_admin: boolean }>(
        sql`SELECT ${authority} AS is_admin`,
      );
      throw now.is_admin ? error : denied();
    }
  }
  return { event, record, assertEvent, together, adminWrite };
}
export type AdminWrites = ReturnType<typeof adminWrites>;
