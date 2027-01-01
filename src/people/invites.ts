// 邀請連結：管理員建立、重新產生、取消；重設登入也是發一個連結。連結只能用一次，資料庫只存雜湊
import {
  and,
  desc,
  eq,
  exists,
  gt,
  isNull,
  notExists,
  type SQL,
  sql,
} from "drizzle-orm";
import { Hono } from "hono";
import type { AdminConditions } from "../access/admin-conditions.ts";
import type { AdminWrites } from "../access/admin-writes.ts";
import {
  ApiError,
  type ApiEnv,
  invalid,
  type Person,
  type People,
  queryOf,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { invites as saved, projects } from "../db/schema.ts";
import {
  type Admission,
  type Invite,
  type InviteRecords,
  type Preset,
  readTtl,
  statusOf,
  ttlMsOf,
} from "./invite-records.ts";
import type { LoginReset } from "../login/login-reset.ts";
import type { WorkspaceNames } from "./workspace-names.ts";

const LISTED_MS = 7 * 24 * 60 * 60_000;
const ROLES = ["member", "viewer", "admin"];
type Body = Record<string, unknown>;
type Texts = Record<string, unknown>;

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  newToken(): string;
  sha256(text: string): Promise<string>;
  requireHuman(me: Person): void;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  isPlatformAdmin(me: Person): boolean;
  workspaceOf(me: Person): string;
  peopleMap(ctx: RequestScope): Promise<People>;
  invalidatePeople(): void;
  PROJECTS: string[];
  nameOf(project: string): string;
  readName(value: unknown): string;
  readRole(value: unknown): string;
  records: InviteRecords;
  /** 預設工作區：同一個專案裡不能同名 */
  assertNameFree(name: string, options: { projects: string[] }): Promise<void>;
  names: WorkspaceNames;
  reset: LoginReset;
  conditions: AdminConditions;
  writes: AdminWrites;
  /** 用公司登入名稱找人 */
  findInDirectory(
    login: unknown,
    req: Request,
  ): Promise<{ scope: string; id: string }>;
}

const usedUp = (message: string) => new ApiError(400, "INVITE_USED", message);
const duplicate = (message: string) =>
  new ApiError(409, "INVITE_EXISTS", message);

export function invitations({
  orm,
  readJson,
  randId,
  nowIso,
  newToken,
  sha256,
  requireHuman,
  requireAdmin,
  isPlatformAdmin,
  workspaceOf,
  peopleMap,
  invalidatePeople,
  PROJECTS,
  nameOf,
  readName,
  readRole,
  records,
  assertNameFree,
  names,
  reset,
  conditions,
  writes,
  findInDirectory,
}: Deps) {
  const isUsable = () =>
    and(
      isNull(saved.used_at),
      isNull(saved.revoked_at),
      gt(saved.expires_at, Date.now()),
    );
  async function read(id: string) {
    const [invite] = await orm.select().from(saved).where(eq(saved.id, id));
    return invite as Invite | undefined;
  }
  /** 失效的不說原因 */
  async function findUsable(token: unknown) {
    if (!token || typeof token !== "string") return null;
    const [invite] = await orm
      .select()
      .from(saved)
      .where(eq(saved.token_hash, await sha256(token)));
    return invite && statusOf(invite) === "有效" ? (invite as Invite) : null;
  }
  /** 用掉。先做這一步，同時送來的只有一個成功；重設登入的連結，這時候再確認一次還能不能重設 */
  async function claim(invite: Invite, at: number) {
    const { id, token_hash, participant_id, created_by, workspace_id } = invite;
    const isAllowed = participant_id
      ? reset.isAllowed(workspace_id, created_by, participant_id)
      : undefined;
    const isSame = and(eq(saved.id, id), eq(saved.token_hash, token_hash));
    const claimed = await orm
      .update(saved)
      .set({ used_at: at })
      .where(and(isSame, isUsable(), isAllowed))
      .returning({ id: saved.id });
    return claimed.length > 0;
  }
  /** 網址只有這時候看得到 */
  async function show(
    ctx: RequestScope,
    base: string,
    id: string,
    token: string,
  ) {
    const invite = records.view(
      (await read(id)) as Invite,
      await peopleMap(ctx),
    );
    return { invite, token, url: `${base}/invite/${token}` };
  }
  async function newInvite(
    me: Person,
    ttlMs: number,
    values: Pick<Invite, "name" | "role" | "projects"> & Partial<Invite>,
  ) {
    const id = randId("inv");
    const token = newToken();
    const now = Date.now();
    const insert = orm.insert(saved).values({
      ...values,
      id,
      token_hash: await sha256(token),
      created_by: me.id,
      created_at: now,
      expires_at: now + ttlMs,
    });
    return { id, token, insert };
  }

  // ---------- 舊的寫法：預設工作區，專案只給代號 ----------
  function readProjects(value: unknown) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value))
      throw invalid('projects 需為陣列，例如 ["預設專案"]');
    const given = value.map((project) => String(project).trim());
    if (!given.every((project) => PROJECTS.includes(project)))
      throw invalid("projects 只能是這個工作區的專案編號");
    return PROJECTS.filter((project) => given.includes(project));
  }
  /** 有專案重疊、同名、還有效的 */
  async function assertNotInvited(name: string, given: string[]) {
    const isSame = sql`${saved.name} = ${name} collate nocase`;
    const others = await orm
      .select({ projects: saved.projects })
      .from(saved)
      .where(
        and(
          eq(saved.workspace_id, "default"),
          isSame,
          isNull(saved.participant_id),
          isUsable(),
        ),
      );
    const isClash = others.some((other) => {
      const theirs = records.projectsOf(other);
      if (!theirs.length || !given.length) return true;
      return given.some((project) => theirs.includes(project));
    });
    if (isClash)
      throw duplicate(
        `已經有給「${name}」的有效邀請，可以在「邀請」清單重新產生`,
      );
  }
  /** 存在 role 欄：一句話，或每個專案各一個的 JSON；唯讀的專案也放在裡面 */
  function readRoleColumn(body: Body, given: string[]) {
    const { roles, readOnly } = body;
    let column: Texts | string;
    if (roles && typeof roles === "object" && !Array.isArray(roles)) {
      column = {};
      for (const [project, value] of Object.entries(roles)) {
        if (!given.includes(project))
          throw invalid(`「${nameOf(project)}」沒有勾選，不能設角色`);
        const role = readRole(value);
        if (role) column[project] = role;
      }
    } else {
      column = String(body.role ?? "").trim();
      if (column.length > 30) throw invalid("角色最多 30 字");
    }
    if (Array.isArray(readOnly) && readOnly.length) {
      const __ro = [...new Set(readOnly.map(String))];
      const outside = __ro.filter((project) => !given.includes(project));
      if (outside.length)
        throw invalid(`唯讀的專案要先勾選：${outside.map(nameOf).join("、")}`);
      // 共用的角色改成每個專案各寫一次，才能跟唯讀放在一起
      const roles =
        typeof column === "string" && column
          ? Object.fromEntries(given.map((project) => [project, column]))
          : column || {};
      column = { ...(roles as Texts), __ro };
    }
    if (typeof column === "string") return column;
    return Object.keys(column).length ? JSON.stringify(column) : "";
  }
  async function createPlain(me: Person, name: string, body: Body) {
    const given = readProjects(body.projects);
    await assertNameFree(name, { projects: given });
    await assertNotInvited(name, given);
    const ttlMs = readTtl(body.ttl);
    const role = readRoleColumn(body, given);
    const values = { name, role, projects: given.join(",") };
    const { id, token, insert } = await newInvite(me, ttlMs, values);
    await insert;
    return { id, token };
  }

  // ---------- 新的寫法：每個專案寫明角色；其他工作區、公司帳號、重新加入都用這個 ----------
  async function readPresets(body: Body, workspace: string) {
    const rows = await orm
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.workspace_id, workspace),
          eq(projects.archived, 0),
          isNull(projects.deleted_at),
        ),
      );
    const open = rows.map(({ id }) => id);
    const { projects: given = [], readOnly } = body;
    if (given !== null && !Array.isArray(given))
      throw invalid("projects 需為陣列");
    const titles = (body.roles ?? {}) as Texts;
    const viewers: unknown[] = Array.isArray(readOnly) ? readOnly : [];
    // 只寫一個專案、沒放進陣列的也算，不然會變成可以寫入
    const isViewer = (project: string) =>
      viewers.includes(project) ||
      (typeof readOnly === "string" && readOnly.includes(project));
    const presets = new Map<string, Preset>();
    for (const value of given ?? []) {
      const entry =
        typeof value === "string" ? { project: value.trim() } : value;
      const project = entry?.project;
      if (
        typeof project !== "string" ||
        !open.includes(project) ||
        presets.has(project)
      )
        throw invalid("請選擇這個工作區的專案，每個專案只能選一次");
      const role = entry.role ?? (isViewer(project) ? "viewer" : "member");
      if (!ROLES.includes(role))
        throw invalid("專案角色須為 member、viewer 或 admin");
      const title = readRole(entry.title ?? titles[project] ?? body.role);
      presets.set(project, { project, role, title });
    }
    for (const project of [...Object.keys(titles), ...viewers])
      if (!presets.has(project as string))
        throw invalid("設定角色的專案必須先勾選");
    return [...presets.values()];
  }
  async function createDetailed(
    me: Person,
    name: string,
    body: Body,
    rejoinId: string | null,
    req: Request,
  ) {
    const workspace = workspaceOf(me);
    const directory =
      body.directoryLogin == null
        ? null
        : await findInDirectory(body.directoryLogin, req);
    if (!directory) await names.assertFree(name, workspace, rejoinId ?? "");
    const presets = await readPresets(body, workspace);
    const ttlMs = readTtl(body.ttl);
    const admission: Admission = { presets };
    if (directory) admission.directory = directory;
    else if (rejoinId) admission.rejoinId = rejoinId;
    const invited = orm
      .select({ id: saved.id })
      .from(saved)
      .where(
        and(
          eq(saved.workspace_id, workspace),
          sql`lower(${saved.name}) = lower(${name})`,
          isUsable(),
        ),
      );
    if ((await invited).length)
      throw duplicate(`已經有給「${name}」的有效邀請`);
    const titles = presets.map(({ project, title }) => [project, title]);
    const { id, token, insert } = await newInvite(me, ttlMs, {
      name,
      role: JSON.stringify(Object.fromEntries(titles)),
      projects: presets.map(({ project }) => project).join(","),
      workspace_id: workspace,
      admission: JSON.stringify(admission),
    });
    const entry = writes.event(
      me,
      "workspace.invite_create",
      id,
      null,
      {},
      nowIso(),
      workspace,
    );
    const isAllowed = and(
      conditions.workspaceAdmin(workspace, me.id),
      notExists(invited),
    ) as SQL;
    await writes.together(workspace, [
      writes.assertEvent(isAllowed, entry),
      asStatement(insert),
    ]);
    return { id, token };
  }

  async function create(ctx: RequestScope, me: Person, req: Request) {
    requireHuman(me);
    await requireAdmin(ctx, me, "邀請新成員");
    const body = await readJson(req);
    const name = readName(body.name);
    const workspace = workspaceOf(me);
    const removed = await names.findRemoved(name, workspace);
    const isDetailed =
      Array.isArray(body.projects) &&
      body.projects.some((project) => typeof project === "object");
    const isPlain =
      workspace === "default" &&
      !removed &&
      body.directoryLogin == null &&
      !isDetailed;
    return isPlain
      ? createPlain(me, name, body)
      : createDetailed(me, name, body, removed, req);
  }

  /** 管理員能動的：自己工作區的；重設登入的，還要能重設那個人 */
  async function manage(ctx: RequestScope, me: Person, id: string) {
    await requireAdmin(ctx, me, "管理邀請");
    const invite = await read(id);
    if (!invite || invite.workspace_id !== workspaceOf(me))
      throw new ApiError(404, "NOT_FOUND", "找不到這個邀請");
    if (invite.participant_id)
      await reset.assertTarget(me, invite.participant_id);
    return invite;
  }
  /** 內容不變，換新的連結，舊的立刻失效 */
  async function renew(me: Person, invite: Invite, ttlMs: number) {
    const { id, name, participant_id, admission } = invite;
    if (invite.used_at) throw usedUp(`${name} 已經用這個邀請加入，不需要重發`);
    if (!participant_id && !admission)
      await assertNameFree(name, { projects: records.projectsOf(invite) });
    const token = newToken();
    const now = Date.now();
    const renewed = await orm
      .update(saved)
      .set({
        token_hash: await sha256(token),
        created_at: now,
        expires_at: now + ttlMs,
        revoked_at: null,
        // 重設登入：之後用連結時，看的是這個人還能不能重設他
        ...(participant_id ? { created_by: me.id } : {}),
      })
      .where(and(eq(saved.id, id), isNull(saved.used_at)))
      .returning({ id: saved.id });
    if (!renewed.length) throw usedUp("這個邀請已經用過了");
    return token;
  }
  async function cancel(invite: Invite) {
    if (invite.used_at) throw usedUp("這個邀請已經用過了");
    if (invite.revoked_at) return;
    const cancelled = await orm
      .update(saved)
      .set({ revoked_at: Date.now() })
      .where(and(eq(saved.id, invite.id), isNull(saved.used_at)))
      .returning({ id: saved.id });
    if (!cancelled.length) throw usedUp("這個邀請已經用過了");
  }
  /** 沒有內容、壞掉的內容都當成沒帶 */
  const readTtlOf = async (req: Request, fallback?: number) =>
    readTtl((await readJson(req).catch((): Body => ({}))).ttl, fallback);

  const routes = new Hono<ApiEnv>()
    .post("/api/invites", async (c) => {
      const ctx = c.get("ctx");
      const { id, token } = await create(ctx, c.get("me"), c.req.raw);
      return c.json(await show(ctx, c.env.base, id, token), 201);
    })
    .get("/api/invites", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      await requireAdmin(ctx, me, "查看邀請");
      const since = Date.now() - LISTED_MS;
      const rows: Invite[] = await orm
        .select()
        .from(saved)
        .where(
          and(
            eq(saved.workspace_id, workspaceOf(me)),
            gt(saved.created_at, since),
          ),
        )
        .orderBy(desc(saved.created_at))
        .limit(100);
      const isPending = (invite: Invite) =>
        !invite.participant_id && statusOf(invite) === "有效";
      const shown =
        queryOf(c).status === "pending" ? rows.filter(isPending) : rows;
      const people = await peopleMap(ctx);
      return c.json({
        items: shown.map((invite) => records.view(invite, people)),
      });
    })
    .post("/api/invites/:id/regenerate", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const invite = await manage(ctx, me, c.req.param("id"));
      const ttlMs = await readTtlOf(c.req.raw, ttlMsOf(invite));
      const token = await renew(me, invite, ttlMs);
      return c.json(await show(ctx, c.env.base, invite.id, token));
    })
    .post("/api/invites/:id/cancel", async (c) => {
      const ctx = c.get("ctx");
      const invite = await manage(ctx, c.get("me"), c.req.param("id"));
      await cancel(invite);
      const latest = (await read(invite.id)) as Invite;
      return c.json({ invite: records.view(latest, await peopleMap(ctx)) });
    })
    .post("/api/participants/:id/reset-login", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      requireHuman(me);
      if (!isPlatformAdmin(me)) await requireAdmin(ctx, me, "重設成員登入");
      const ttlMs = await readTtlOf(c.req.raw);
      const target = c.req.param("id");
      const name = await reset.assertTarget(me, target);
      const { id, token, insert } = await newInvite(me, ttlMs, {
        name,
        role: "",
        projects: "",
        participant_id: target,
        workspace_id: workspaceOf(me),
      });
      await reset.reset(me, target, { id, insert: asStatement(insert) });
      invalidatePeople();
      // 他的登入剛換掉，成員要重讀
      const latest = { mark: ctx.mark };
      return c.json(await show(latest, c.env.base, id, token));
    });
  /** 跟寫入放在同一句再查一次用的條件：連結沒換過、還能用 */
  const isStillUsable = ({ id, token_hash }: Invite) =>
    exists(
      orm
        .select({ id: saved.id })
        .from(saved)
        .where(
          and(eq(saved.id, id), eq(saved.token_hash, token_hash), isUsable()),
        ),
    );
  return { routes, findUsable, claim, isStillUsable };
}
export type Invitations = ReturnType<typeof invitations>;
