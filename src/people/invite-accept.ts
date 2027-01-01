// 打開邀請連結、接受邀請：建立帳號、用現有的帳號加入，或重設登入之後回到原本的帳號
import { and, eq, isNotNull, isNull, ne, notExists, sql } from "drizzle-orm";
import type { AdminWrites } from "../access/admin-writes.ts";
import {
  ApiError,
  type People,
  type Person,
  type RequestScope,
  type Statement,
} from "../api.ts";
import type { Credentials } from "../login/credentials.ts";
import {
  anyOf,
  asStatement,
  databaseError,
  type Orm,
  failureOf,
} from "../db/client.ts";
import {
  credentials,
  directory_identities,
  invites as saved,
  participants,
  projects as allProjects,
  workspace_members,
  workspaces,
} from "../db/schema.ts";
import { deviceLabel, type Devices } from "../login/devices.ts";
import type { Directory, Identity } from "../login/directory.ts";
import type { InviteAccess } from "./invite-access.ts";
import {
  type Admission,
  admissionOf,
  type Invite,
  type InviteRecords,
  kindOf,
  readOnlyOf,
  rolesOf,
} from "./invite-records.ts";
import type { Invitations } from "./invites.ts";
import type { LocalLogins } from "../login/local-logins.ts";
import type { LoginLimits } from "../login/login-limits.ts";
import type { LoginReset } from "../login/login-reset.ts";
import { hashPassword } from "../login/password.ts";
import type { Sessions } from "../login/sessions.ts";
import type { WorkspaceNames } from "./workspace-names.ts";

const HOME = "default";
type Body = Record<string, unknown>;
interface Workspace {
  id: string;
  name: string;
}
interface Accepted {
  person: Person;
  token: string;
  /** 用現有帳號加入、或不是預設工作區時才有 */
  workspace?: Workspace;
}
/** 接受邀請的人：現有的帳號，或公司目錄剛確認的身分 */
interface Applicant {
  actor: Person | null;
  identity: Identity | null;
}
interface Deps {
  orm: Orm;
  invites: Pick<Invitations, "findUsable" | "claim" | "isStillUsable">;
  records: InviteRecords;
  reset: Pick<LoginReset, "canReset">;
  names: WorkspaceNames;
  access: InviteAccess;
  sessions: Pick<Sessions, "find">;
  logins: Pick<LocalLogins, "byCode" | "byPassword">;
  limits: LoginLimits;
  creds: Pick<Credentials, "choose" | "save" | "assertFree">;
  devices: Devices;
  directory(): Directory;
  writes: AdminWrites;
  /** 其他工作區的寫入，要部署有開才行 */
  withWorkspaceWrite<Result>(
    workspace: string,
    work: () => Promise<Result>,
  ): Promise<Result>;
  peopleMap(ctx: RequestScope): Promise<People>;
  forgetPeople(ctx: RequestScope): void;
  adminOf(people: People): Person | null;
  groupName(): Promise<string>;
  nameOf(project: string): string;
  readName(value: unknown): string;
  /** 預設工作區：同一個專案裡不能同名 */
  assertNameFree(
    name: string,
    options: { projects: string[]; exceptId?: string },
  ): Promise<void>;
  randId(prefix: string): string;
  nowIso(): string;
  newToken(): string;
  tokenKey(token: string): Promise<string>;
  newCode(): Promise<string>;
  send(
    ctx: RequestScope,
    from: Person,
    message: object,
    options: object,
  ): Promise<unknown>;
}
const INVALID = "這個邀請連結已失效";
const gone = () => new ApiError(400, "INVITE_INVALID", INVALID);
const isFilled = (value: unknown) =>
  value !== undefined && value !== null && value !== "";
/** 帳號密碼選填；填了任何一格就要都對 */
const wantsPassword = ({ username, password, passwordAgain }: Body) =>
  [username, password, passwordAgain].some(isFilled);

export function inviteAccept(deps: Deps) {
  const { orm, invites, records, names, access, limits, creds } = deps;
  const { devices, directory, writes, peopleMap, nowIso } = deps;

  async function workspaceOf(invite: Invite): Promise<Workspace | null> {
    const [workspace] = await orm
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, invite.workspace_id));
    if (!workspace) return null;
    if (workspace.id !== HOME) return workspace;
    return { id: HOME, name: await deps.groupName() };
  }
  /** 這個瀏覽器已經用受邀的公司帳號登入著：不用再打密碼 */
  async function signedInAs(
    recipient: NonNullable<Admission["directory"]>,
    req: Request,
  ) {
    const header = req.headers.get("authorization") ?? "";
    const token = /^Bearer (.+)$/i.exec(header)?.[1];
    if (!token) return null;
    try {
      const { person, device } = await deps.sessions.find(token);
      const isActive = person?.status === "active" && person.kind === "human";
      if (!isActive || device?.provider !== "directory") return null;
      await directory().checkActor(person, device.provider);
      const linked = await directory().linked(person.id);
      const isSame =
        linked?.scope === recipient.scope &&
        linked.directory_id === recipient.id;
      return isSame ? person : null;
    } catch (error) {
      if (error instanceof ApiError) return null;
      throw error;
    }
  }

  /** 畫面要的資料。失效的不說原因，也不給管理員的名字 */
  async function peek(token: unknown, ctx: RequestScope, req: Request) {
    const invite = await invites.findUsable(token);
    if (!invite) {
      limits.count(req);
      return { valid: false };
    }
    const { participant_id: target, created_by } = invite;
    const workspace = await workspaceOf(invite);
    if (!workspace) return { valid: false };
    if (
      target &&
      !(await deps.reset.canReset(workspace.id, created_by, target))
    )
      return { valid: false };
    const people = await peopleMap(ctx);
    const isHome = workspace.id === HOME;
    const admin = isHome ? deps.adminOf(people)?.name : null;
    const current = target && isHome ? people.get(target)?.name : null;
    const recipient = admissionOf(invite)?.directory;
    const presets = records
      .presetsOf(invite)
      .map((preset) => ({ ...preset, name: deps.nameOf(preset.project) }));
    return {
      valid: true,
      kind: kindOf(invite),
      inviterName: people.get(created_by)?.name || (admin ?? null),
      groupName: workspace.name,
      workspace,
      name: current ?? invite.name,
      role: records.roleText(invite),
      projects: presets.map(({ project, name }) => ({ id: project, name })),
      presets,
      ...(recipient
        ? { directorySession: !!(await signedInAs(recipient, req)) }
        : {}),
      expiresAt: new Date(invite.expires_at).toISOString(),
    };
  }

  // ---------- 有 admission 的邀請 ----------
  async function byDirectory(
    recipient: NonNullable<Admission["directory"]>,
    body: Body,
    req: Request,
  ): Promise<Applicant> {
    const wrongPerson = () =>
      new ApiError(
        403,
        "INVITE_WRONG_RECIPIENT",
        "請使用受邀的公司帳號接受邀請",
      );
    if (recipient.scope !== directory().scope) throw gone();
    if (body.directorySession === true) {
      const actor = await signedInAs(recipient, req);
      if (!actor) throw wrongPerson();
      return { actor, identity: null };
    }
    const identity = await directory().verifyIdentity(body, req);
    if (!identity)
      throw limits.failure(req, "LOGIN_FAILED", "公司帳號或密碼不對。");
    if (identity.id !== recipient.id) throw wrongPerson();
    const [linked] = await orm
      .select({ person: participants })
      .from(directory_identities)
      .innerJoin(
        participants,
        eq(participants.id, directory_identities.participant_id),
      )
      .where(
        and(
          eq(directory_identities.scope, recipient.scope),
          eq(directory_identities.directory_id, identity.id),
        ),
      );
    return { actor: (linked?.person as Person | undefined) ?? null, identity };
  }
  async function applicantOf(
    { directory: recipient, rejoinId }: Admission,
    body: Body,
    req: Request,
  ): Promise<Applicant> {
    if (recipient) return byDirectory(recipient, body, req);
    if (!rejoinId && body.account !== true)
      return { actor: null, identity: null };
    const { byCode, byPassword } = deps.logins;
    const actor = await (body.code ? byCode(body) : byPassword(body));
    if (!actor || (rejoinId && actor.id !== rejoinId))
      throw limits.failure(
        req,
        "LOGIN_FAILED",
        "請使用原本的帳號密碼或登入碼接受邀請",
      );
    await directory().checkActor(actor, "local");
    return { actor, identity: null };
  }
  /** 他在這個工作區原本的資格；沒有是 null */
  async function membershipOf(person: Person, workspace: string) {
    if (workspace === HOME) {
      if (person.workspace_id !== HOME) return null;
      const isRemoved = !!person.workspace_removed_at;
      return { role: isRemoved ? "removed" : "member", display_name: null };
    }
    const [membership] = await orm
      .select({
        role: workspace_members.role,
        display_name: workspace_members.display_name,
      })
      .from(workspace_members)
      .where(isMemberOf(workspace, person.id));
    return membership ?? null;
  }
  const isMemberOf = (workspace: string, person: string) =>
    and(
      eq(workspace_members.workspace_id, workspace),
      eq(workspace_members.participant_id, person),
    );

  async function acceptDetailed(
    workspace: Workspace,
    invite: Invite,
    admission: Admission,
    ctx: RequestScope,
    body: Body,
    req: Request,
  ): Promise<Accepted> {
    const at = workspace.id;
    const { presets, directory: recipient, rejoinId } = admission;
    const isHome = at === HOME;
    const { actor, identity } = await applicantOf(admission, body, req);
    if (actor && (actor.status !== "active" || actor.kind !== "human"))
      throw new ApiError(403, "ACCOUNT_DISABLED", "這個帳號無法接受邀請");
    const membership = actor && (await membershipOf(actor, at));
    if (membership && membership.role !== "removed")
      throw new ApiError(409, "ALREADY_MEMBER", "此帳號已是工作區成員");
    if ((rejoinId || (isHome && actor)) && !membership) throw gone();

    const wanted =
      body.name || membership?.display_name || actor?.name || invite.name;
    const name = isHome && actor ? actor.name : deps.readName(wanted);
    await names.assertFree(name, at, actor?.id);
    const isNewPassword = !recipient && !actor && wantsPassword(body);
    const chosen = isNewPassword ? await creds.choose(body) : null;
    const pwd_hash = chosen && (await hashPassword(chosen.password));

    const id = actor?.id ?? deps.randId("p");
    const now = Date.now();
    const time = nowIso();
    const selected = presets.map(({ project }) => project);
    const before = (actor?.projects ?? "").split(",").filter(Boolean);
    const projects = [...new Set([...before, ...selected])].join(",");
    const provider = recipient ? "directory" : "local";
    const device = await devices.prepare(id, deviceLabel(req), provider);
    const plan = await access.plan(id, presets);

    const changes = [
      orm
        .update(saved)
        .set({ used_at: now, used_by: id })
        .where(eq(saved.id, invite.id)),
    ].map(asStatement);
    const add = (...queries: Parameters<typeof asStatement>[0][]) =>
      changes.push(...queries.map(asStatement));
    if (actor)
      add(
        orm
          .update(participants)
          .set({
            projects,
            updated_at: time,
            version: sql`${participants.version} + 1`,
            ...(isHome ? { workspace_removed_at: null } : {}),
          })
          .where(eq(participants.id, id)),
      );
    else
      add(
        orm.insert(participants).values({
          id,
          kind: "human",
          name,
          code: await deps.newCode(),
          token: await deps.tokenKey(deps.newToken()),
          workspace_id: at,
          created_at: time,
          updated_at: time,
          last_seen_at: now,
          projects,
        }),
      );
    if (!isHome)
      add(
        orm
          .insert(workspace_members)
          .values({
            workspace_id: at,
            participant_id: id,
            role: "member",
            display_name: name,
          })
          .onConflictDoUpdate({
            target: [
              workspace_members.workspace_id,
              workspace_members.participant_id,
            ],
            set: { role: "member", display_name: name },
          }),
      );
    changes.push(...plan.statements, ...device.statements);
    if (chosen && pwd_hash)
      add(
        orm.insert(credentials).values({
          participant_id: id,
          username: chosen.username,
          pwd_hash,
          updated_at: now,
        }),
      );
    const isLinked = eq(directory_identities.participant_id, id);
    if (recipient && actor && identity)
      add(
        orm
          .update(directory_identities)
          .set({ confirmed_at: now, disabled_at: null })
          .where(isLinked),
      );
    if (recipient && !actor && identity)
      add(
        orm.insert(directory_identities).values({
          scope: recipient.scope,
          directory_id: recipient.id,
          participant_id: id,
          display_name: identity.displayName,
          confirmed_at: now,
        }),
      );

    // 從讀到寫之間，這些都不能變
    const open = orm.$count(
      allProjects,
      and(
        eq(allProjects.workspace_id, at),
        eq(allProjects.archived, 0),
        isNull(allProjects.deleted_at),
        anyOf(allProjects.id, selected),
      ),
    );
    const isSameActor = and(
      eq(participants.id, id),
      eq(participants.kind, "human"),
      eq(participants.status, "active"),
      eq(participants.projects, actor?.projects ?? ""),
      isHome ? isNotNull(participants.workspace_removed_at) : undefined,
    );
    const isSameIdentity = and(
      isLinked,
      eq(directory_identities.scope, recipient?.scope ?? ""),
      eq(directory_identities.directory_id, recipient?.id ?? ""),
      identity ? undefined : isNull(directory_identities.disabled_at),
    );
    const current = orm
      .select({ id: workspace_members.participant_id })
      .from(workspace_members)
      .where(and(isMemberOf(at, id), ne(workspace_members.role, "removed")));
    const isUnchanged = and(
      invites.isStillUsable(invite),
      names.isFree(name, at, actor?.id ?? ""),
      selected.length ? sql`${open} = ${selected.length}` : undefined,
      actor ? sql`${orm.$count(participants, isSameActor)} = 1` : undefined,
      isHome ? undefined : notExists(current),
      recipient && actor
        ? sql`${orm.$count(directory_identities, isSameIdentity)} = 1`
        : undefined,
      plan.isUnchanged,
    );
    const entry = writes.event(
      { id },
      "workspace.invite_accept",
      invite.id,
      null,
      {},
      time,
      at,
    );
    try {
      await save(at, invite, [
        writes.assertEvent(sql`${isUnchanged}`, entry),
        ...changes,
      ]);
    } catch (error) {
      const { code, status }: { code?: string; status?: number } = Object(
        databaseError(error),
      );
      if (chosen && code === "23505")
        await creds.assertFree(chosen.username, id);
      if (status === 409) {
        if (!(await invites.findUsable(body.token))) throw gone();
        await names.assertFree(name, at, actor?.id);
      }
      throw error;
    }
    deps.forgetPeople(ctx);
    const person = (await peopleMap(ctx)).get(id) as Person;
    return {
      person: inWorkspace(person, name, at),
      token: device.token,
      workspace,
    };
  }
  /** 先鎖住這個邀請，同時接受的要排隊 */
  function save(workspace: string, { id }: Invite, statements: Statement[]) {
    const lock = orm
      .update(saved)
      .set({ used_at: sql`${saved.used_at}` })
      .where(eq(saved.id, id));
    return writes.together(workspace, [asStatement(lock), ...statements]);
  }
  /** 在那個工作區顯示的樣子 */
  const inWorkspace = (person: Person, name: string, workspace: string) => ({
    ...person,
    name,
    selectedWorkspaceId: workspace,
  });

  // ---------- 舊的寫法，和重設登入 ----------
  async function addPerson(invite: Invite, name: string, at: number) {
    const id = deps.randId("p");
    const time = nowIso();
    const projects = records.projectsOf(invite);
    const roles = rolesOf(invite);
    await orm.insert(participants).values({
      id,
      kind: "human",
      name,
      role: roles ? Object.values(roles)[0] || "" : invite.role,
      code: await deps.newCode(),
      token: await deps.tokenKey(deps.newToken()),
      token_expires_at: 0,
      created_at: time,
      updated_at: time,
      last_seen_at: at,
      projects: projects.join(","),
    });
    const shared = projects.map((project) => [project, invite.role]);
    await access.addRoles(id, roles ?? Object.fromEntries(shared));
    const readOnly = readOnlyOf(invite);
    if (readOnly.length) await access.addReadOnly(id, readOnly);
    return id;
  }
  /** 通知邀請的人。其他工作區沒有全部專案的頻道，重設登入的人也不一定跟他同專案 */
  async function notifyInviter(
    ctx: RequestScope,
    invite: Invite,
    person: Person,
    at: number,
  ) {
    const { id, participant_id, workspace_id, created_by } = invite;
    const inviter = (await peopleMap(ctx)).get(created_by);
    if (inviter?.status !== "active") return;
    if (participant_id && workspace_id !== HOME) return;
    const projects = records.projectsOf(invite);
    const where = projects.length
      ? `專案：${projects.map(deps.nameOf).join("、")}`
      : "還沒有專案";
    const about = [records.roleText(invite), where].filter(Boolean).join("，");
    const text = participant_id
      ? `[通知] ${person.name} 已用新的邀請連結重新登入`
      : `[通知] ${person.name} 已加入（${about}）`;
    const message = {
      text,
      requestId: `invite_${id}_${at}`,
      recipientIds: [inviter.id],
      project: projects.length === 1 ? projects[0] : "all",
    };
    await deps
      .send(ctx, person, message, { systemNotice: true })
      .catch((error: Error) => {
        console.error("join notice failed:", failureOf(error));
      });
  }
  async function acceptPlain(
    invite: Invite,
    ctx: RequestScope,
    body: Body,
    req: Request,
  ): Promise<Accepted> {
    const { participant_id: target, workspace_id } = invite;
    const projects = records.projectsOf(invite);
    const name = target ? "" : deps.readName(body.name ?? invite.name);
    if (!target) await deps.assertNameFree(name, { projects });
    // 用掉之前檢查，填錯了連結還能用
    const chosen = wantsPassword(body)
      ? await creds.choose(body, target)
      : null;
    const now = Date.now();
    if (!(await invites.claim(invite, now))) throw gone();
    const id = target ?? (await addPerson(invite, name, now));
    await orm.update(saved).set({ used_by: id }).where(eq(saved.id, invite.id));
    if (chosen) await creds.save(id, chosen.username, chosen.password);

    deps.forgetPeople(ctx);
    const person = (await peopleMap(ctx)).get(id) as Person;
    await notifyInviter(ctx, invite, person, now);
    const token = await devices.issue(id, deviceLabel(req));
    if (!target || workspace_id === HOME) return { person, token };
    const workspace = await workspaceOf(invite);
    return {
      person: inWorkspace(person, invite.name, workspace_id),
      token,
      ...(workspace ? { workspace } : {}),
    };
  }

  async function accept(body: Body, ctx: RequestScope, req: Request) {
    const invite = await invites.findUsable(body.token);
    if (!invite) throw limits.failure(req, "INVITE_INVALID", INVALID);
    const admission = admissionOf(invite);
    if (!admission) return acceptPlain(invite, ctx, body, req);
    const workspace = await workspaceOf(invite);
    if (!workspace) throw gone();
    return deps.withWorkspaceWrite(workspace.id, () =>
      acceptDetailed(workspace, invite, admission, ctx, body, req),
    );
  }
  return { peek, accept };
}
export type InviteAccept = ReturnType<typeof inviteAccept>;
