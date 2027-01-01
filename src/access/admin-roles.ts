// 任免管理員、把管理員交給別人。工作區和平台的分開；都至少要留一位
import { and, eq, exists, isNull, ne, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono, type Context } from "hono";
import { HOME, type AdminConditions } from "./admin-conditions.ts";
import {
  isChanged,
  type AdminWrites,
  type AuditEntry,
} from "./admin-writes.ts";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
  type Statement,
} from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import {
  account_notices,
  participants,
  workspace_members,
} from "../db/schema.ts";

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Person): void;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  requireReauth(me: Person): Promise<unknown>;
  isWorkspaceAdmin(person: Person): boolean;
  isPlatformAdmin(person: Person): boolean;
  workspaceOf(me: Person): string;
  conditions: AdminConditions;
  writes: Pick<AdminWrites, "assertEvent" | "event" | "together">;
  /** 成員改了，這個請求接下來也要讀到新的 */
  forgetPeople(ctx: RequestScope): void;
  /** 另一個工作區的管理員改了：只影響團隊狀態 */
  invalidateTeam(): void;
  /** 管理員換人，看得到的建立申請也跟著變 */
  notifyRequests(ctx: RequestScope, me: Person): Promise<void>;
}

const notAllowed = () =>
  new ApiError(403, "NOT_ADMIN", "你沒有任免這類管理員的權限");
const missing = () => new ApiError(404, "NOT_FOUND", "找不到啟用中的人類成員");
const nextVersion = sql`${participants.version} + 1`;

export function adminRoles({
  orm,
  readJson,
  randId,
  nowIso,
  requireHuman,
  requireAdmin,
  requireReauth,
  isWorkspaceAdmin,
  isPlatformAdmin,
  workspaceOf,
  conditions,
  writes,
  forgetPeople,
  invalidateTeam,
  notifyRequests,
}: Deps) {
  /** 條件還成立才存。不成立時：otherwise 是要給的錯誤，沒有就是「資料已變更」 */
  async function saveIf(
    workspace: string,
    condition: SQL | undefined,
    entry: AuditEntry,
    changes: Statement[],
    otherwise?: ApiError,
  ) {
    try {
      await writes.together(workspace, [
        writes.assertEvent(condition as SQL, entry),
        ...changes,
      ]);
    } catch (error) {
      throw otherwise && isChanged(error) ? otherwise : error;
    }
  }
  async function readActive(id: string, condition?: SQL) {
    const [person] = await orm
      .select()
      .from(participants)
      .where(
        and(
          eq(participants.id, id),
          eq(participants.kind, "human"),
          eq(participants.status, "active"),
          condition,
        ),
      );
    return person as Person | undefined;
  }
  /** 請求開始之後權限可能變了，重讀一次 */
  async function readCaller({ id }: Person) {
    const [caller] = await orm
      .select()
      .from(participants)
      .where(eq(participants.id, id));
    return caller as Person;
  }
  const update = (id: string, set: Partial<typeof participants.$inferInsert>) =>
    asStatement(
      orm
        .update(participants)
        .set({
          ...set,
          version: nextVersion,
          updated_at: nowIso(),
        })
        .where(eq(participants.id, id)),
    );
  /** 告訴當事人是誰改的 */
  const tell = (id: string, isGranted: boolean, me: Person) =>
    asStatement(
      orm.insert(account_notices).values({
        id: randId("ntc"),
        participant_id: id,
        kind: isGranted ? "admin_granted" : "admin_revoked",
        detail: String(me.name || "").slice(0, 200),
        created_at: Date.now(),
      }),
    );

  // ---------- 任免 ----------
  async function setHomeAdmin(
    ctx: RequestScope,
    me: Person,
    id: string,
    isGranted: boolean,
  ) {
    const caller = await readCaller(me);
    if (!isWorkspaceAdmin(caller) && !isPlatformAdmin(caller))
      throw notAllowed();
    const target = await readActive(
      id,
      and(
        eq(participants.workspace_id, HOME),
        isNull(participants.workspace_removed_at),
      ),
    );
    if (!target) throw missing();
    if (!!target.is_admin === isGranted) return;
    await requireReauth(me);
    const role = isGranted ? "admin" : "member";
    await saveIf(
      HOME,
      and(
        conditions.workspaceAdmin(HOME, me.id),
        conditions.somePerson(
          eq(participants.id, id),
          eq(participants.workspace_id, HOME),
          eq(participants.is_admin, target.is_admin),
        ),
        isGranted ? undefined : conditions.anotherWorkspaceAdmin(HOME, id),
      ),
      writes.event(me, "workspace.admin_role", id, null, { role }),
      [update(id, { is_admin: Number(isGranted) }), tell(id, isGranted, me)],
      new ApiError(
        409,
        "LAST_WORKSPACE_ADMIN",
        "不能降級最後一位管理員，或權限已變更",
      ),
    );
    forgetPeople(ctx);
    await notifyRequests(ctx, me);
  }
  async function setMemberAdmin(
    ctx: RequestScope,
    me: Person,
    id: string,
    isGranted: boolean,
  ) {
    await requireAdmin(ctx, me, "任免工作區管理員");
    const workspace = workspaceOf(me);
    const isMember = and(
      eq(workspace_members.workspace_id, workspace),
      eq(workspace_members.participant_id, id),
      ne(workspace_members.role, "removed"),
    );
    const [membership] = await orm
      .select()
      .from(workspace_members)
      .where(isMember);
    if (!membership || !(await readActive(id)))
      throw new ApiError(404, "NOT_FOUND", "找不到啟用中的工作區成員");
    const role = isGranted ? "admin" : "member";
    if (membership.role === role) return;
    await requireReauth(me);
    const another = conditions.anotherWorkspaceAdmin(workspace, id);
    if (!isGranted && !(await holds(another)))
      throw new ApiError(
        409,
        "LAST_WORKSPACE_ADMIN",
        "不能降級最後一位工作區管理員",
      );
    await saveIf(
      workspace,
      and(
        conditions.workspaceAdmin(workspace, me.id),
        exists(
          orm
            .select({ role: workspace_members.role })
            .from(workspace_members)
            .where(and(isMember, eq(workspace_members.role, membership.role))),
        ),
        isGranted ? undefined : another,
      ),
      writes.event(me, "workspace.admin_role", id, null, { role }),
      [
        asStatement(
          orm.update(workspace_members).set({ role }).where(isMember),
        ),
        tell(id, isGranted, me),
      ],
    );
    invalidateTeam();
    await notifyRequests(ctx, me);
  }
  /** 跟工作區無關：對象和操作的人在哪個工作區都一樣 */
  async function setPlatformAdmin(
    ctx: RequestScope,
    me: Person,
    id: string,
    isGranted: boolean,
  ) {
    if (!isPlatformAdmin(await readCaller(me))) throw notAllowed();
    const target = await readActive(id);
    if (!target) throw missing();
    const role = isGranted ? "admin" : "none";
    if (target.platform_role === role) return;
    await requireReauth(me);
    await saveIf(
      HOME,
      and(
        conditions.platformAdmin(me.id),
        conditions.somePerson(
          eq(participants.id, id),
          eq(participants.platform_role, target.platform_role),
        ),
        isGranted ? undefined : conditions.anotherPlatformAdmin(id),
      ),
      writes.event(
        me,
        "platform.admin_role",
        id,
        null,
        { role },
        undefined,
        HOME,
      ),
      [update(id, { platform_role: role })],
      new ApiError(
        409,
        "LAST_PLATFORM_ADMIN",
        "不能降級最後一位管理員，或權限已變更",
      ),
    );
    forgetPeople(ctx);
  }
  async function holds(condition: SQL) {
    const { rows } = await orm.execute(sql`SELECT 1 WHERE ${condition}`);
    return rows.length > 0;
  }
  type Set = typeof setPlatformAdmin;
  const changeRole =
    (demoted: "member" | "none", pick: (me: Person) => Set) =>
    async (c: Context<ApiEnv>) => {
      const me = c.get("me");
      requireHuman(me);
      const { role } = await readJson(c.req.raw);
      if (role !== "admin" && role !== demoted)
        throw invalid(`角色只能是 admin 或 ${demoted}`);
      const id = c.req.param("id") ?? "";
      await pick(me)(c.get("ctx"), me, id, role === "admin");
      return c.json({ participantId: id, role });
    };

  // ---------- 交接 ----------
  /** 兩個人的角色一起換，立刻生效；交出去的人變成一般成員 */
  async function transfer(ctx: RequestScope, me: Person, toId: string) {
    const workspace = workspaceOf(me);
    const to = await readActive(toId, eq(participants.workspace_id, workspace));
    if (!to)
      throw new ApiError(
        404,
        "NOT_FOUND",
        "找不到這位人類成員（只能交給還在群組的人類）",
      );
    if (to.id === me.id)
      throw new ApiError(400, "SAME_ADMIN", "你已經是管理員了。");
    await requireReauth(me);
    const { is_admin, platform_role } = me;
    const isPlatform = platform_role === "admin";
    const next = alias(participants, "next");
    const stillSame = conditions.somePerson(
      eq(participants.id, me.id),
      eq(participants.workspace_id, workspace),
      eq(participants.is_admin, is_admin),
      eq(participants.platform_role, platform_role),
      is_admin || isPlatform ? undefined : sql`false`,
      exists(
        orm
          .select({ id: next.id })
          .from(next)
          .where(
            and(
              eq(next.id, to.id),
              eq(next.workspace_id, workspace),
              eq(next.kind, "human"),
              eq(next.status, "active"),
            ),
          ),
      ),
    );
    await saveIf(
      workspace,
      stillSame,
      writes.event(
        me,
        "admin.transfer",
        to.id,
        null,
        {
          transferId: randId("transfer"),
          workspaceAdmin: !!is_admin,
          platformAdmin: isPlatform,
        },
        undefined,
        workspace,
      ),
      [
        update(me.id, { is_admin: 0, platform_role: "none" }),
        update(to.id, {
          ...(is_admin ? { is_admin: 1 } : {}),
          ...(isPlatform ? { platform_role: "admin" } : {}),
        }),
      ],
      new ApiError(
        409,
        "ADMIN_CHANGED",
        "管理員或接任成員的狀態已變更，請重新整理",
      ),
    );
    forgetPeople(ctx);
    console.log(`群組管理員：${me.name} → ${to.name}`);
    return { adminId: to.id, adminName: to.name };
  }

  const routes = new Hono<ApiEnv>()
    .put(
      "/api/participants/:id/workspace-role",
      changeRole("member", (me) =>
        workspaceOf(me) === HOME ? setHomeAdmin : setMemberAdmin,
      ),
    )
    .put(
      "/api/participants/:id/platform-role",
      changeRole("none", () => setPlatformAdmin),
    )
    .post("/api/admin/transfer", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      requireHuman(me);
      await requireAdmin(ctx, me, "交出管理員");
      const { toId } = await readJson(c.req.raw);
      return c.json(await transfer(ctx, me, String(toId || "")));
    });
  return { routes };
}
