// 離開工作區：自己離開，或被管理員移出。帳號、卡片、訊息都留著，專案資格清掉
import {
  and,
  eq,
  inArray,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { Hono } from "hono";
import { HOME, type AdminConditions } from "../access/admin-conditions.ts";
import type { AdminWrites } from "../access/admin-writes.ts";
import {
  ApiError,
  type ApiEnv,
  type Person,
  type RequestScope,
  type Statement,
} from "../api.ts";
import { anyOf, asStatement, type Orm } from "../db/client.ts";
import {
  app_settings,
  devices,
  dms,
  join_requests,
  messages,
  notifications,
  participants,
  project_creation_requests,
  projects,
  workspace_members,
} from "../db/schema.ts";

interface Deps {
  orm: Orm;
  nowIso(): string;
  requireHuman(me: Person): void;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  requireReauth(me: Person): Promise<unknown>;
  isPlatformAdmin(person: Person): boolean;
  workspaceOf(me: Person): string;
  joinedList(person: Pick<Person, "projects">): string[];
  /** 這個人在這個工作區是跨專案角色的設定 */
  crossKey(workspace: string, id: string): string;
  conditions: AdminConditions;
  writes: Pick<AdminWrites, "assertEvent" | "event" | "together">;
  forgetPeople(ctx: RequestScope): void;
  /** 切斷即時連線 */
  dropPerson(id: string, workspace: string): void;
  notifyRequests(ctx: RequestScope, me: Person): Promise<void>;
}
/** 他在這個工作區的資格；兩種工作區記在不同的地方 */
interface Membership {
  isAdmin: boolean;
  isRemoved: boolean;
  /** 寫入當下還是一樣 */
  unchanged: SQL;
  /** 本人還是成員（自己離開時用） */
  isPresent: SQL;
  end(at: string): Statement[];
}

export function workspaceLeave({
  orm,
  nowIso,
  requireHuman,
  requireAdmin,
  requireReauth,
  isPlatformAdmin,
  workspaceOf,
  joinedList,
  crossKey,
  conditions,
  writes,
  forgetPeople,
  dropPerson,
  notifyRequests,
}: Deps) {
  const { somePerson, someMember } = conditions;
  function homeMembership(person: Person): Membership {
    const isHere = and(
      eq(participants.id, person.id),
      isNull(participants.workspace_removed_at),
    );
    return {
      isAdmin: !!person.is_admin,
      isRemoved: !!person.workspace_removed_at,
      unchanged: somePerson(isHere, eq(participants.is_admin, person.is_admin)),
      isPresent: somePerson(isHere),
      end: (at) => [
        asStatement(
          orm
            .update(participants)
            .set({ workspace_removed_at: at, is_admin: 0 })
            .where(isHimOrHisAi(person.id, HOME)),
        ),
      ],
    };
  }
  async function memberMembership(
    { id }: Person,
    workspace: string,
  ): Promise<Membership | null> {
    const isHis = and(
      eq(workspace_members.workspace_id, workspace),
      eq(workspace_members.participant_id, id),
    );
    const [row] = await orm.select().from(workspace_members).where(isHis);
    if (!row) return null;
    const isHim = eq(participants.id, id);
    return {
      isAdmin: row.role === "admin",
      isRemoved: row.role === "removed",
      unchanged: sql`EXISTS ${orm
        .select({ role: workspace_members.role })
        .from(workspace_members)
        .where(and(isHis, eq(workspace_members.role, row.role)))}`,
      isPresent: someMember(
        workspace,
        isHim,
        ne(workspace_members.role, "removed"),
      ),
      end: () => [
        asStatement(
          orm
            .delete(app_settings)
            .where(eq(app_settings.key, crossKey(workspace, id))),
        ),
        asStatement(
          orm.update(workspace_members).set({ role: "removed" }).where(isHis),
        ),
      ],
    };
  }
  /** 他和他在這個工作區的 AI */
  const isHimOrHisAi = (id: string, workspace: string) =>
    or(
      eq(participants.id, id),
      and(
        eq(participants.kind, "ai"),
        eq(participants.owner_id, id),
        eq(participants.workspace_id, workspace),
      ),
    );

  /** 還沒決定的申請一起結束 */
  function closeRequests(
    id: string,
    workspace: string,
    decision: { decided_by: string; decided_at: string },
    reason: string,
  ) {
    const itsProjects = orm
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.workspace_id, workspace));
    return [
      asStatement(
        orm
          .update(project_creation_requests)
          .set({ ...decision, status: "cancelled", decided_reason: reason })
          .where(
            and(
              eq(project_creation_requests.workspace_id, workspace),
              eq(project_creation_requests.requester_id, id),
              eq(project_creation_requests.status, "pending"),
            ),
          ),
      ),
      asStatement(
        orm
          .update(join_requests)
          .set({ ...decision, status: "rejected", reason })
          .where(
            and(
              eq(join_requests.participant_id, id),
              eq(join_requests.status, "pending"),
              inArray(join_requests.project, itsProjects),
            ),
          ),
      ),
    ];
  }
  /** 這個工作區的通知都結束。離開預設工作區時，只留其他工作區專案的 */
  function closeNotifications(ids: string[], workspace: string, at: string) {
    const isIts =
      workspace === HOME
        ? ne(projects.workspace_id, workspace)
        : eq(projects.workspace_id, workspace);
    const about = orm
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(projects, eq(projects.id, messages.project))
      .where(isIts)
      .union(
        orm
          .select({ id: dms.id })
          .from(dms)
          .innerJoin(projects, eq(projects.id, dms.project))
          .where(isIts),
      );
    const matches = workspace === HOME ? notInArray : inArray;
    return asStatement(
      orm
        .update(notifications)
        .set({ status: "acked", acked_at: at })
        .where(
          and(
            eq(notifications.status, "pending"),
            anyOf(notifications.recipient_id, ids),
            matches(notifications.message_id, about),
          ),
        ),
    );
  }
  /** 不屬於任何別的工作區時，這個站已經沒有他能做的事：登出所有裝置 */
  function signOut(id: string) {
    const elsewhere = orm
      .select({ id: workspace_members.workspace_id })
      .from(workspace_members)
      .where(
        and(
          eq(workspace_members.participant_id, id),
          ne(workspace_members.workspace_id, HOME),
          ne(workspace_members.role, "removed"),
        ),
      );
    return asStatement(
      orm
        .update(devices)
        .set({ revoked_at: Date.now() })
        .where(
          and(
            eq(devices.participant_id, id),
            isNull(devices.revoked_at),
            notExists(elsewhere),
          ),
        ),
    );
  }

  async function end(
    ctx: RequestScope,
    me: Person,
    id: string,
    isLeaving: boolean,
  ) {
    const workspace = workspaceOf(me);
    const [person] = (await orm
      .select()
      .from(participants)
      .where(
        and(
          eq(participants.id, id),
          eq(participants.kind, "human"),
          ne(participants.status, "deleted"),
        ),
      )) as (Person | undefined)[];
    const isAtHome = workspace === HOME && person?.workspace_id === HOME;
    const membership =
      person &&
      (isAtHome
        ? homeMembership(person)
        : workspace !== HOME && (await memberMembership(person, workspace)));
    if (!person || !membership)
      throw new ApiError(404, "NOT_FOUND", "找不到這位工作區成員");
    if (!isLeaving && person.id === me.id)
      throw new ApiError(400, "SELF", "不能把自己移出工作區");
    if (isPlatformAdmin(person) && !isPlatformAdmin(me))
      throw new ApiError(403, "NOT_ADMIN", "只有平台管理員能移出平台管理員");
    const done = { ok: true, participantId: person.id };
    if (membership.isRemoved) return { ...done, alreadyRemoved: true };
    const another = conditions.anotherWorkspaceAdmin(workspace, person.id);
    if (membership.isAdmin) {
      await requireReauth(me);
      const { rows } = await orm.execute(sql`SELECT 1 WHERE ${another}`);
      if (!rows.length)
        throw new ApiError(
          409,
          "LAST_WORKSPACE_ADMIN",
          "不能移出最後一位工作區管理員",
        );
    }

    const at = nowIso();
    const workers = await orm
      .select({ id: participants.id, projects: participants.projects })
      .from(participants)
      .where(isHimOrHisAi(person.id, workspace));
    const itsProjects = await orm
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.workspace_id, workspace));
    const leaving = new Set(itsProjects.map((project) => project.id));
    await writes.together(workspace, [
      writes.assertEvent(
        and(
          isLeaving
            ? membership.isPresent
            : conditions.workspaceAdmin(workspace, me.id),
          membership.unchanged,
          membership.isAdmin ? another : undefined,
        ) as SQL,
        writes.event(
          me,
          isLeaving ? "workspace.member_leave" : "workspace.member_remove",
          person.id,
        ),
      ),
      ...membership.end(at),
      ...closeRequests(
        person.id,
        workspace,
        { decided_by: me.id, decided_at: at },
        isLeaving ? "申請人已離開工作區" : "申請人已移出工作區",
      ),
      ...workers.map((worker) =>
        asStatement(
          orm
            .update(participants)
            .set({
              projects: joinedList(worker)
                .filter((project) => !leaving.has(project))
                .join(","),
              updated_at: at,
              version: sql`${participants.version} + 1`,
            })
            .where(
              and(
                eq(participants.id, worker.id),
                eq(participants.projects, worker.projects),
              ),
            ),
        ),
      ),
      closeNotifications(
        workers.map((worker) => worker.id),
        workspace,
        at,
      ),
      ...(isLeaving && workspace === HOME ? [signOut(person.id)] : []),
    ]);
    forgetPeople(ctx);
    for (const worker of workers) dropPerson(worker.id, workspace);
    await notifyRequests(ctx, me);
    return done;
  }

  const routes = new Hono<ApiEnv>()
    .post("/api/participants/:id/remove", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      await requireAdmin(ctx, me, "把成員移出工作區");
      return c.json(await end(ctx, me, c.req.param("id"), false));
    })
    .post("/api/leave", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      return c.json(await end(c.get("ctx"), me, me.id, true));
    });
  return { routes };
}
