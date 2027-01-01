// 重設登入：把一個人所有的登入作廢，給他一個新的邀請連結。拿到連結的人就能用那個帳號，
// 所以條件很嚴，而且名冊的按鈕、發連結、用連結都查同一個條件：發了之後情況變了，連結就不能用
import {
  and,
  asc,
  eq,
  exists,
  isNull,
  ne,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { AdminWrites } from "../access/admin-writes.ts";
import { ApiError, type Person, type Statement } from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import {
  app_settings,
  credentials,
  devices,
  directory_identities,
  invites,
  pair_codes,
  participants,
  workspace_members,
} from "../db/schema.ts";

const HOME = "default";
/** 發連結的人、要被重設的人 */
const actors = alias(participants, "actors");
const targets = alias(participants, "targets");
type Role = typeof actors | typeof targets;

interface Deps {
  orm: Orm;
  nowIso(): string;
  workspaceOf(me: Person): string;
  writes: AdminWrites;
  newToken(): string;
  tokenKey(token: string): Promise<string>;
}

export function loginReset({
  orm,
  nowIso,
  workspaceOf,
  writes,
  newToken,
  tokenKey,
}: Deps) {
  const memberOf = (person: Role, ...conditions: (SQL | undefined)[]) =>
    orm
      .select({ id: workspace_members.participant_id })
      .from(workspace_members)
      .where(
        and(
          eq(workspace_members.participant_id, person.id),
          ne(workspace_members.role, "removed"),
          ...conditions,
        ),
      );
  /** 現在在這個工作區的人 */
  const isInside = (person: Role, workspace: string) =>
    and(
      eq(person.kind, "human"),
      eq(person.status, "active"),
      workspace === HOME
        ? and(
            eq(person.workspace_id, HOME),
            isNull(person.workspace_removed_at),
          )
        : exists(
            memberOf(person, eq(workspace_members.workspace_id, workspace)),
          ),
    );
  /** 預設工作區的管理員。舊備份沒有標是誰，那就是最早加入的人 */
  function isHomeAdmin() {
    const humans = (condition?: SQL) =>
      orm
        .select({ id: participants.id })
        .from(participants)
        .where(
          and(
            eq(participants.kind, "human"),
            eq(participants.status, "active"),
            isNull(participants.workspace_removed_at),
            condition,
          ),
        );
    const first = humans()
      .orderBy(asc(participants.created_at), asc(participants.id))
      .limit(1);
    const isFirst = and(
      notExists(humans(eq(participants.is_admin, 1))),
      eq(actors.id, sql`(${first})`),
    );
    return or(eq(actors.is_admin, 1), isFirst);
  }
  const isAdminOf = (workspace: string) =>
    workspace === HOME
      ? isHomeAdmin()
      : exists(
          memberOf(
            actors,
            eq(workspace_members.workspace_id, workspace),
            eq(workspace_members.role, "admin"),
          ),
        );

  /** actor 在這個工作區能重設的人；公司帳號由公司管，都不行 */
  function resettable(workspace: string, actor: string, target?: string) {
    const isCompany = orm
      .select({ id: directory_identities.participant_id })
      .from(directory_identities)
      .where(eq(directory_identities.participant_id, targets.id));
    // 工作區管理員：帳號屬於這個工作區，而且不在別的工作區，不然會連別區的權限一起拿到
    const isOnlyHere = and(
      eq(targets.workspace_id, workspace),
      notExists(
        memberOf(targets, ne(workspace_members.workspace_id, workspace)),
      ),
    );
    const isPlatformAdmin = sql`coalesce(${targets.platform_role}, '') = 'admin'`;
    return orm
      .select({ id: targets.id })
      .from(targets)
      .innerJoin(actors, eq(actors.id, actor))
      .where(
        and(
          isInside(actors, workspace),
          isInside(targets, workspace),
          ne(targets.id, actors.id),
          notExists(isCompany),
          or(
            eq(actors.platform_role, "admin"),
            and(isAdminOf(workspace), sql`not ${isPlatformAdmin}`, isOnlyHere),
          ),
          target ? eq(targets.id, target) : undefined,
        ),
      );
  }
  const canReset = async (workspace: string, actor: string, target: string) =>
    (await resettable(workspace, actor, target)).length > 0;

  /** 在這個工作區顯示的名稱 */
  async function nameOf(id: string, workspace: string) {
    const { display_name, workspace_id } = workspace_members;
    const isMember = and(
      eq(workspace_members.participant_id, targets.id),
      eq(workspace_id, workspace),
    );
    const [person] = await orm
      .select({ name: targets.name, shown: display_name })
      .from(targets)
      .leftJoin(workspace_members, isMember)
      .where(and(eq(targets.id, id), isInside(targets, workspace)));
    if (!person) return null;
    return workspace === HOME ? person.name : (person.shown ?? person.name);
  }
  /** 回傳他的名稱 */
  async function assertTarget(me: Person, id: string) {
    const workspace = workspaceOf(me);
    const name = await nameOf(id, workspace);
    if (name === null)
      throw new ApiError(404, "NOT_FOUND", "找不到這位人類成員");
    if (id === me.id)
      throw new ApiError(
        400,
        "RESET_SELF",
        "要換自己的登入碼，請到「API 資訊與登入碼」按「換一組登入碼」",
      );
    if (!(await canReset(workspace, me.id, id)))
      throw new ApiError(
        403,
        "NOT_ADMIN",
        "請聯絡平台管理員協助重設登入。公司帳號請洽公司資訊人員。",
      );
    return name;
  }
  /** 所有登入作廢，並存下新的邀請。條件不成立就整批取消 */
  async function reset(
    me: Person,
    id: string,
    invite: { id: string; insert: Statement },
  ) {
    const workspace = workspaceOf(me);
    const now = Date.now();
    const token = await tokenKey(newToken());
    const isUnused = and(
      eq(invites.participant_id, id),
      isNull(invites.used_at),
      isNull(invites.revoked_at),
    );
    const changes = [
      orm
        .update(participants)
        .set({ token, updated_at: nowIso() })
        .where(eq(participants.id, id)),
      orm
        .update(devices)
        .set({ revoked_at: now })
        .where(and(eq(devices.participant_id, id), isNull(devices.revoked_at))),
      orm.delete(pair_codes).where(eq(pair_codes.participant_id, id)),
      orm.delete(credentials).where(eq(credentials.participant_id, id)),
      // 匯入備份後提醒他要重設的，已經處理了
      orm.delete(app_settings).where(eq(app_settings.key, `relogin:${id}`)),
      orm.update(invites).set({ revoked_at: now }).where(isUnused),
    ];
    const entry = writes.event(
      me,
      "workspace.login_reset",
      invite.id,
      null,
      {},
      nowIso(),
      workspace,
    );
    await writes.together(workspace, [
      writes.assertEvent(exists(resettable(workspace, me.id, id)), entry),
      ...changes.map((change) => asStatement(change)),
      invite.insert,
    ]);
  }
  return {
    canReset,
    assertTarget,
    reset,
    /** 用連結時一起查的條件 */
    isAllowed: (workspace: string, actor: string, target: string) =>
      exists(resettable(workspace, actor, target)),
    async idsFor(me: Person) {
      const rows = await resettable(workspaceOf(me), me.id);
      return new Set(rows.map(({ id }) => id));
    },
  };
}
export type LoginReset = ReturnType<typeof loginReset>;
