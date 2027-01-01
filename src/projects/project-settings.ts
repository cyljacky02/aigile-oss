// 專案頁：清單、收藏、異動紀錄，和名稱、描述、可見度、私訊開關
import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type ByProject,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import { readJsonOf } from "../app-settings.ts";
import { UNFINISHED } from "../cards/card-view.ts";
import type { Orm } from "../db/client.ts";
import {
  cards,
  join_requests,
  participants,
  project_descriptions,
  project_events,
  project_preferences,
  projects,
  workspace_members,
} from "../db/schema.ts";
import { joinOpen, type JoinSettings } from "../people/join.ts";
import type { Project, projectNames } from "./project-names.ts";
import type { projectRepositories } from "./project-repositories.ts";
import { readVisibility } from "./project-templates.ts";

const MAX_DESCRIPTION = 40;
/** 成員能不能私訊自己的 AI；預設關 */
interface DmSwitch {
  on: boolean;
  by: string | null;
  at: string | null;
}
interface RoleDefinition {
  key: string;
  role: string;
  createdBy: string;
}
/** 開啟專案頁的人；核准建立專案時是申請人 */
type ListScope = RequestScope & { viewer?: Viewer };
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  setJson(key: string, value: unknown): Promise<unknown>;
  requireHuman(me: Person): void;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  requireAdminOrLeader(
    ctx: RequestScope,
    me: Person,
    project: string,
    what: string,
  ): Promise<void>;
  /** 找到專案並確認能管理 */
  openToManage(
    ctx: RequestScope,
    me: Person,
    project: string,
  ): Promise<Project>;
  openForLead(
    ctx: RequestScope,
    me: Person,
    id: string,
    denied: (projectName: string) => string,
  ): Promise<{ id: string }>;
  canManage(me: Person, project: string): boolean;
  /** true：這個請求會改專案；fresh：確認是最新的 */
  loadProjects(force?: boolean | "fresh"): Promise<unknown>;
  canDiscover(project: Project, me: Person): boolean;
  invalidateProjects(): void;
  rows(): Project[];
  /** 沒封存的專案代號 */
  PROJECTS: string[];
  codeOf(project: string): string | undefined;
  peopleMap(ctx: RequestScope): Promise<People>;
  workspaceOf(owner?: Person | Project): string;
  projectsOf(person: Person): string[];
  /** 能看的專案，含已封存；管理員是全部 */
  listOf(person: Person): string[];
  /** 自己加入的 */
  joinedList(person: Person): string[];
  /** 管理員不用加入也看得到每個專案 */
  seesAll(person?: Person): boolean;
  loadAccess(): Promise<{
    leaders: ByProject<string[]>;
    readOnly: ByProject<string[]>;
  }>;
  adminsOf(people: People): Pick<Person, "id" | "name">[];
  crossRoleIds(people: People, workspace: string): Promise<string[]>;
  readRoles(): Promise<Record<string, RoleDefinition[] | undefined>>;
  loadPersonRoles(): Promise<Record<string, ByProject<string> | undefined>>;
  readJoinSettings(): Promise<JoinSettings>;
  names: Pick<ReturnType<typeof projectNames>, "readSlugs">;
  repositories: Pick<
    ReturnType<typeof projectRepositories>,
    "readAll" | "keyLookup"
  >;
}

export function readProjectName(value: unknown) {
  const name = String(value ?? "").trim();
  if (!name || name.length > 20 || /[,\n]/.test(name))
    throw invalid("name 需為 1～20 字，不可含逗號或換行");
  return name;
}
const isActive = (person?: Person) => person?.status === "active";

export function projectSettings({
  orm,
  readJson,
  nowIso,
  setJson,
  requireHuman,
  requireAdmin,
  requireAdminOrLeader,
  openToManage,
  openForLead,
  canManage,
  loadProjects,
  canDiscover,
  invalidateProjects,
  rows,
  PROJECTS,
  codeOf,
  peopleMap,
  workspaceOf,
  projectsOf,
  listOf,
  joinedList,
  seesAll,
  loadAccess,
  adminsOf,
  crossRoleIds,
  readRoles,
  loadPersonRoles,
  readJoinSettings,
  names,
  repositories,
}: Deps) {
  async function record(project: string, me: Person, text: string) {
    await orm
      .insert(project_events)
      .values({ project_id: project, at: nowIso(), actor_id: me.id, text });
  }

  // ---------- 清單 ----------
  async function readDmSwitches(): Promise<Record<string, DmSwitch>> {
    const saved = [...(await readJsonOf<Partial<DmSwitch>>(orm, "dm"))];
    return Object.fromEntries(
      saved.map(([project, { on, by, at }]) => [
        project,
        { on: !!on, by: by || null, at: at || null },
      ]),
    );
  }
  const readOpenCards = async () =>
    new Map(
      (
        await orm
          .select({ project: cards.project, count: count() })
          .from(cards)
          .where(inArray(cards.status, UNFINISHED))
          .groupBy(cards.project)
      ).map((row) => [row.project, row.count]),
    );
  async function views(ctx: RequestScope) {
    const [
      people,
      openCards,
      repos,
      hasKey,
      dms,
      roles,
      slugs,
      personRoles,
      descriptionRows,
    ] = await Promise.all([
      peopleMap(ctx),
      readOpenCards(),
      repositories.readAll(),
      repositories.keyLookup(),
      readDmSwitches(),
      readRoles(),
      names.readSlugs(),
      loadPersonRoles(),
      orm.select().from(project_descriptions),
    ]);
    const descriptions = new Map(
      descriptionRows.map((row) => [row.project, row.description]),
    );
    const active = [...people.values()].filter(isActive);
    const nameOf = (id: string | null) => (id && people.get(id)?.name) || null;
    return rows().map((project) => {
      const { id } = project;
      const members = active.filter((person) => listOf(person).includes(id));
      const has = (person: Person, { key, role }: RoleDefinition) =>
        person.kind === "ai"
          ? person.role_key === key
          : personRoles[person.id]?.[id] === role;
      const repo = repos[id];
      const dm = dms[id] ?? { on: false, by: null, at: null };
      return {
        id,
        name: project.name,
        workspaceId: workspaceOf(project),
        visibility: project.visibility,
        description: descriptions.get(id) || "",
        slug: slugs[id],
        code: codeOf(id) || null,
        archived: !!project.archived,
        createdAt: project.created_at,
        repo: repo ? { url: repo.url, branch: repo.branch } : null,
        repositories: (repo?.items ?? []).map((item) => ({
          ...item,
          hasReadKey: hasKey(id, item.url),
        })),
        roles: (roles[id] ?? []).map((role) => ({
          ...role,
          createdByName: nameOf(role.createdBy),
          inUse: members.filter((person) => has(person, role)).length,
        })),
        dm: { ...dm, byName: nameOf(dm.by) },
        memberCount: members.filter(({ kind }) => kind !== "system").length,
        openCards: openCards.get(id) ?? 0,
      };
    });
  }
  const readPending = async () =>
    new Map(
      (
        await orm
          .select({ project: join_requests.project, count: count() })
          .from(join_requests)
          .where(eq(join_requests.status, "pending"))
          .groupBy(join_requests.project)
      ).map((row) => [row.project, row.count]),
    );
  /** 預設以外的工作區，管理員另外記 */
  const readWorkspaceAdmins = (workspace: string) =>
    orm
      .select({
        id: participants.id,
        name: sql<string>`COALESCE(NULLIF(${workspace_members.display_name}, ''), ${participants.name})`,
      })
      .from(workspace_members)
      .innerJoin(
        participants,
        eq(participants.id, workspace_members.participant_id),
      )
      .where(
        and(
          eq(workspace_members.workspace_id, workspace),
          eq(workspace_members.role, "admin"),
          eq(participants.kind, "human"),
          eq(participants.status, "active"),
        ),
      )
      .orderBy(asc(participants.created_at), asc(participants.id));

  /** 只留這個人看得到的專案 */
  function only<List extends Awaited<ReturnType<typeof build>>>(
    list: List,
    me: Person,
  ): List {
    const mine = listOf(me);
    const items = list.items.filter(
      ({ id, workspaceId }) =>
        workspaceId === workspaceOf(me) && mine.includes(id),
    );
    const shown = new Set(items.map(({ id }) => id));
    const visible = <Value>(values: Record<string, Value>) =>
      Object.fromEntries(
        Object.entries(values).filter(([id]) => shown.has(id)),
      );
    return {
      ...list,
      items,
      leaders: visible(list.leaders),
      archivedLeaders: visible(list.archivedLeaders),
      readOnly: visible(list.readOnly),
      join: visible(list.join),
    };
  }
  async function build(ctx: ListScope) {
    await loadProjects("fresh"); // 剛建立、剛封存的也要算對
    // 成員要等權限讀完：讀跨專案角色時可能清掉成員快取
    const [{ leaders, readOnly }, joinSettings, pending] = await Promise.all([
      loadAccess(),
      readJoinSettings(),
      readPending(),
    ]);
    ctx.mark("settings");
    const people = await peopleMap(ctx);
    ctx.mark("people");
    const workspace = workspaceOf(ctx.viewer);
    const admins =
      workspace === "default"
        ? adminsOf(people)
        : await readWorkspaceAdmins(workspace);
    const crossIds = await crossRoleIds(people, workspace);
    const activeIn = (ids: string[] = []) =>
      ids.filter((id) => isActive(people.get(id)));
    const byProject = <Value>(ids: string[], valueOf: (id: string) => Value) =>
      Object.fromEntries(ids.map((id) => [id, valueOf(id)]));
    const isPrivate = (id: string) =>
      rows().find((row) => row.id === id)?.visibility === "private";
    const current = {
      leaders: byProject(PROJECTS, (id) => activeIn(leaders[id])),
      readOnly: byProject(PROJECTS, (id) => activeIn(readOnly[id])),
      join: byProject(PROJECTS, (id) => ({
        open: !isPrivate(id) && joinOpen(joinSettings, id),
        note: joinSettings[id]?.note || "",
        pending: pending.get(id) ?? 0,
      })),
    };
    const items = await views(ctx);
    ctx.mark("views");
    const archived = items.filter((item) => item.archived).map(({ id }) => id);
    return {
      items,
      adminId: admins[0]?.id ?? null,
      adminIds: admins.map(({ id }) => id),
      ...(ctx.viewer && seesAll(ctx.viewer)
        ? { viewerAdminId: ctx.viewer.id }
        : {}),
      adminName: admins[0]?.name || null,
      crossRoleIds: crossIds,
      ...current,
      // 負責人要能還原自己封存的專案
      archivedLeaders: byProject(archived, (id) => activeIn(leaders[id])),
    };
  }
  /** 專案頁的內容；extra：這次修改的結果，一起回 */
  async function respond(ctx: ListScope, extra: object = {}) {
    const list = { ...(await build(ctx)), ...extra };
    return ctx.viewer ? only(list, ctx.viewer) : list;
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/projects", async (c) => {
      const me = c.get("me");
      const [list, saved] = await Promise.all([
        respond(c.get("ctx")),
        orm
          .select()
          .from(project_preferences)
          .where(eq(project_preferences.participant_id, me.id)),
      ]);
      const mine = only(list, me);
      const preferences = new Map(saved.map((row) => [row.project, row]));
      const joined = joinedList(me);
      return c.json({
        ...mine,
        items: mine.items.map((item) => ({
          ...item,
          canManage: !item.archived && canManage(me, item.id),
          ...(joined.includes(item.id) ? {} : { joined: false }),
          starred: !!preferences.get(item.id)?.starred,
          visitedAt: preferences.get(item.id)?.visited_at ?? null,
        })),
      });
    })
    .put("/api/projects/:id/preference", async (c) => {
      const me = c.get("me");
      const project = c.req.param("id");
      requireHuman(me);
      await loadProjects();
      if (!projectsOf(me).includes(project))
        throw new ApiError(403, "FORBIDDEN", "只能設定自己加入的專案");
      const { starred, visit } = await readJson(c.req.raw);
      if (typeof starred !== "boolean" && visit !== true)
        throw invalid("請指定 starred 或 visit");
      const change =
        typeof starred === "boolean"
          ? { starred: Number(starred) }
          : { visited_at: nowIso() };
      await orm
        .insert(project_preferences)
        .values({ participant_id: me.id, project, ...change })
        .onConflictDoUpdate({
          target: [
            project_preferences.participant_id,
            project_preferences.project,
          ],
          set: change,
        });
      return c.json({ ok: true });
    })
    // 內容有程式庫網址、成員異動，只給專案成員和管理員
    .get("/api/projects/:id/events", async (c) => {
      const me = c.get("me");
      const project = c.req.param("id");
      if (!projectsOf(me).includes(project))
        await requireAdmin(c.get("ctx"), me, "查看其他專案的異動紀錄");
      const asked = Number(new URL(c.req.url).searchParams.get("limit")) || 20;
      const found = await orm
        .select()
        .from(project_events)
        .where(eq(project_events.project_id, project))
        .orderBy(desc(project_events.id))
        .limit(Math.trunc(Math.min(Math.max(asked, 1), 100)));
      return c.json({
        items: found.map(({ at, actor_id, text }) => ({
          at,
          actorId: actor_id,
          text,
        })),
      });
    })

    // ---------- 修改 ----------
    .put("/api/projects/:id/visibility", async (c) => {
      const me = c.get("me");
      const project = await openToManage(c.get("ctx"), me, c.req.param("id"));
      if (project.archived)
        throw new ApiError(409, "PROJECT_ARCHIVED", "專案已封存");
      const { id } = project;
      const body = await readJson(c.req.raw);
      const visibility = readVisibility(body.visibility);
      if (visibility !== project.visibility) {
        await orm
          .update(projects)
          .set({ visibility })
          .where(eq(projects.id, id));
        await record(id, me, `${me.name} 將專案可見度改為 ${visibility}`);
        invalidateProjects();
      }
      return c.json({ project: id, visibility });
    })
    .patch("/api/projects/:id", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const id = c.req.param("id");
      await requireAdminOrLeader(ctx, me, id, "改專案名稱");
      const body = await readJson(c.req.raw);
      const description = readDescription(body);
      await loadProjects(true);
      const project = rows().find((row) => row.id === id);
      if (!project) throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
      const name =
        description !== null && !("name" in body)
          ? project.name
          : readProjectName(body.name);
      const isTaken = rows().some(
        (row) =>
          !row.archived &&
          row.id !== id &&
          row.name === name &&
          canDiscover(row, me),
      );
      if (isTaken) throw new ApiError(409, "NAME_TAKEN", "已有同名的專案");
      if (name !== project.name) {
        await orm.update(projects).set({ name }).where(eq(projects.id, id));
        await record(id, me, `${me.name} 改名：${project.name} → ${name}`);
        invalidateProjects();
      }
      if (description !== null && (await saveDescription(id, description))) {
        await record(id, me, `${me.name} 更新專案描述`);
        invalidateProjects();
      }
      return c.json(await respond(ctx));
    })
    // 關掉後舊私訊雙方仍看得到，不能再送
    .put("/api/projects/:id/dm", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const { id } = await openForLead(
        ctx,
        me,
        c.req.param("id"),
        (name) => `只有群組管理員或「${name}」的專案負責人能開關私訊。`,
      );
      const { on } = await readJson(c.req.raw);
      if (typeof on !== "boolean") throw invalid("on 需為 true 或 false");
      await setJson(`dm:${id}`, { on, by: me.id, at: nowIso() });
      await record(
        id,
        me,
        `${me.name} ${on ? "開放" : "關閉"}成員私訊自己的 AI`,
      );
      return c.json(await respond(ctx));
    });
  /** 沒帶是 null */
  function readDescription(body: Record<string, unknown>) {
    if (!("description" in body)) return null;
    const { description } = body;
    if (
      typeof description !== "string" ||
      [...description.trim()].length > MAX_DESCRIPTION
    )
      throw invalid("專案描述最多 40 字");
    return description.trim();
  }
  /** 有改才寫，回傳有沒有改 */
  async function saveDescription(project: string, description: string) {
    const [before] = await orm
      .select()
      .from(project_descriptions)
      .where(eq(project_descriptions.project, project));
    if (description === (before?.description ?? "")) return false;
    await orm
      .insert(project_descriptions)
      .values({ project, description })
      .onConflictDoUpdate({
        target: project_descriptions.project,
        set: { description },
      });
    return true;
  }
  return { routes, views, respond, only, record, readDmSwitches };
}
