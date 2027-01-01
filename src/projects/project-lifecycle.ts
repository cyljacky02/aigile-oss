// 專案的一生：建立、封存、還原；刪除後先進復原區，期限內能復原，過了由 project-purge.ts 清掉
import {
  and,
  count,
  countDistinct,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  type SQL,
} from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type ByProject,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Statement,
  type Viewer,
} from "../api.ts";
import type { adminNotices } from "../access/admin-notices.ts";
import type { AdminWrites } from "../access/admin-writes.ts";
import { saveSetting } from "../app-settings.ts";
import { UNFINISHED } from "../cards/card-view.ts";
import { anyOf, asStatement, databaseError, type Orm } from "../db/client.ts";
import {
  app_settings,
  approvals,
  audit_log,
  batches,
  card_reviews,
  cards,
  decision_resolutions,
  docs,
  files,
  messages,
  notifications,
  participants,
  project_creation_requests as requests,
  project_events,
  projects,
  skills,
} from "../db/schema.ts";
import {
  FLOW_TEMPLATE_IDS,
  buildSet,
} from "../flow/settings/flow-templates.ts";
import {
  defaultColumns,
  insertColumns,
  readColumns,
} from "../cards/project-board.ts";
import {
  autoSlug,
  readSlug,
  slugTaken,
  type Project,
  type projectNames,
} from "./project-names.ts";
import type { projectPurge } from "./project-purge.ts";
import { readProjectName } from "./project-settings.ts";
import { readVisibility } from "./project-templates.ts";
import type { RecoveryPolicy } from "../access/recovery-policy.ts";
import { ROLES } from "../access/roles.ts";

/** 核准別人的建立申請；authority：核准當下雙方都還有資格 */
interface Approval {
  reviewer: Viewer;
  request: { id: string };
  authority: SQL | undefined;
}
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  /** 工作區允許這個人直接建立專案；不行就丟錯 */
  requireCreate(ctx: RequestScope, me: Person): Promise<void>;
  requireAdmin(ctx: RequestScope, me: Person, what?: string): Promise<void>;
  requireAdminOrLeader(
    ctx: RequestScope,
    me: Person,
    project: string,
    what: string,
  ): Promise<void>;
  requireReauth(me: Person): Promise<unknown>;
  isWorkspaceAdmin(me: Person): boolean;
  /** 看不到的專案當作不存在 */
  requireDiscoverable(project: Project | undefined, me: Person): Project;
  canDiscover(project: Project, me: Person): boolean;
  /** 重讀專案，並標記這個請求會改專案 */
  loadProjects(): Promise<unknown>;
  invalidateProjects(): void;
  invalidatePeople(): void;
  rows(): Project[];
  peopleMap(ctx: RequestScope): Promise<People>;
  workspaceOf(owner: Person | Project): string;
  listOf(person: Person): string[];
  joinedList(person: Person): string[];
  /** 新專案要自動加入的人：跨專案角色 */
  crossMembers(workspace: string): Promise<(person: Person) => boolean>;
  readLeaders(): Promise<ByProject<string[]>>;
  forgetLeaders(): void;
  names: Pick<
    ReturnType<typeof projectNames>,
    "usedSlugs" | "readCode" | "fixedCode" | "claim"
  >;
  saveAll(workspace: string, changes: Statement[]): Promise<unknown>;
  writes: Pick<AdminWrites, "adminWrite" | "assertEvent" | "event">;
  policy: Pick<RecoveryPolicy, "timing">;
  noticesFor: ReturnType<typeof adminNotices>;
  purgeNow: ReturnType<typeof projectPurge>["purgeNow"];
  /** 清掉這個專案訊息的附件本體 */
  removeFiles(workspace: string, project: string): Promise<unknown>;
  respond(ctx: RequestScope & { viewer?: Person }): Promise<object>;
}

const missing = () => new ApiError(404, "NOT_FOUND", "找不到這個專案");

export function projectLifecycle({
  orm,
  readJson,
  randId,
  nowIso,
  requireCreate,
  requireAdmin,
  requireAdminOrLeader,
  requireReauth,
  isWorkspaceAdmin,
  requireDiscoverable,
  canDiscover,
  loadProjects,
  invalidateProjects,
  invalidatePeople,
  rows,
  peopleMap,
  workspaceOf,
  listOf,
  joinedList,
  crossMembers,
  readLeaders,
  forgetLeaders,
  names,
  saveAll,
  writes,
  policy,
  noticesFor,
  purgeNow,
  removeFiles,
  respond,
}: Deps) {
  const record = (project: string, me: Person, text: string, at: string) =>
    asStatement(
      orm
        .insert(project_events)
        .values({ project_id: project, at, actor_id: me.id, text }),
    );
  const save = (key: string, value: unknown) =>
    asStatement(
      saveSetting(
        orm,
        key,
        typeof value === "string" ? value : JSON.stringify(value),
      ),
    );

  // ---------- 建立 ----------
  /** 建立時選了流程範本，就直接套好；沒選不動 */
  function flowsFor(project: string, me: Person, given: unknown, at: string) {
    if (given === undefined) return [];
    if (
      !Array.isArray(given) ||
      !given.every((id) => FLOW_TEMPLATE_IDS.includes(id))
    )
      throw invalid(`flowTemplates 要選 ${FLOW_TEMPLATE_IDS.join("、")}`);
    const roles = new Set(ROLES.map(({ key }) => key));
    const { flows } = buildSet(given, { roles });
    if (!flows.length) return [];
    const definition = {
      project,
      revision: 1,
      mode: "configured",
      flows,
      repositories: [],
      reviewUpgraded: true,
    };
    return [
      save(`workflow:${project}`, {
        definition,
        retired: [],
        changeId: randId("wf"),
      }),
      save(`flowV2:${project}`, { on: true, by: me.id, at }),
    ];
  }
  /** 只有建立的人和跨專案角色一開始就在；私人專案只有建立的人 */
  async function firstMembers(
    ctx: RequestScope,
    me: Person,
    { id, visibility }: { id: string; visibility: string },
    at: string,
  ) {
    const isCross = await crossMembers(workspaceOf(me));
    const joining = [...(await peopleMap(ctx)).values()].filter(
      (person) =>
        person.kind !== "system" &&
        person.status === "active" &&
        (person.id === me.id || (visibility !== "private" && isCross(person))),
    );
    return joining.map((person) =>
      asStatement(
        orm
          .update(participants)
          .set({ projects: [...listOf(person), id].join(","), updated_at: at })
          .where(eq(participants.id, person.id)),
      ),
    );
  }
  function approve(
    { reviewer, request, authority }: Approval,
    applicant: Person,
    project: string,
    at: string,
  ) {
    const isPending = and(
      eq(requests.id, request.id),
      eq(requests.workspace_id, workspaceOf(reviewer)),
      eq(requests.requester_id, applicant.id),
      eq(requests.status, "pending"),
    );
    return {
      check: writes.assertEvent(
        and(
          exists(
            orm.select({ id: requests.id }).from(requests).where(isPending),
          ),
          authority,
        ) as SQL,
        writes.event(
          reviewer,
          "project.creation_approve",
          request.id,
          project,
          {},
          at,
        ),
      ),
      decide: asStatement(
        orm
          .update(requests)
          .set({
            status: "approved",
            decided_by: reviewer.id,
            decided_at: at,
            project_id: project,
          })
          .where(isPending),
      ),
    };
  }
  async function create(
    ctx: RequestScope,
    me: Viewer,
    body: Record<string, unknown>,
    approval: Approval | null = null,
  ) {
    if (!approval) await requireCreate(ctx, me);
    const name = readProjectName(body.name);
    const visibility = readVisibility(body.visibility ?? "review");
    const columns =
      body.statuses === undefined ? defaultColumns : readColumns(body.statuses);
    await loadProjects();
    const workspace = workspaceOf(me);
    // 看不到的專案同名也沒關係；說「已有同名」等於告訴他有這個私人專案
    const isTaken = rows().some(
      (row) => !row.archived && row.name === name && canDiscover(row, me),
    );
    if (isTaken) throw new ApiError(409, "NAME_TAKEN", "已有同名的專案");
    const given = body.code ? names.readCode(body.code, null) : null;
    const used = await names.usedSlugs(null);
    const wanted = String(body.slug ?? "").trim();
    const slug = wanted ? readSlug(wanted, name, used) : autoSlug(name, used);
    if (used.has(slug)) throw slugTaken(slug, used);
    const id = randId("prj");
    const at = nowIso();
    const code = given ?? (await names.fixedCode(id, slug));
    const approved = approval && approve(approval, me, id, at);
    const needsLeader = approval || !isWorkspaceAdmin(me);
    const changes: Statement[] = [
      ...(approved ? [approved.check] : []),
      asStatement(
        orm.insert(projects).values({
          id,
          name,
          created_by: me.id,
          created_at: at,
          workspace_id: workspace,
          visibility,
        }),
      ),
      record(id, me, `${me.name} 建立專案`, at),
      ...insertColumns(orm, id, columns),
      save(`slug:${id}`, slug),
      ...(code ? [save(`pcode:${id}`, code)] : []),
      ...flowsFor(id, me, body.flowTemplates, at),
      names.claim("slug", slug, id),
      ...(code ? [names.claim("code", code, id)] : []),
      ...(await firstMembers(ctx, me, { id, visibility }, at)),
      ...(needsLeader
        ? [save("project_leaders", { ...(await readLeaders()), [id]: [me.id] })]
        : []),
      ...(approved ? [approved.decide] : []),
    ];
    try {
      await saveAll(workspace, changes);
    } catch (error) {
      if (Object(databaseError(error)).code === "23505")
        throw new ApiError(
          409,
          "PROJECT_IDENTITY_TAKEN",
          "專案代號或網址已有人使用",
        );
      throw error;
    }
    forgetLeaders();
    invalidatePeople();
    invalidateProjects();
    const viewer = { ...me, projects: [...joinedList(me), id].join(",") };
    return { ...(await respond({ ...ctx, viewer })), id };
  }

  // ---------- 封存、還原 ----------
  async function openToArchive(c: Context<ApiEnv>, what: string) {
    const id = c.req.param("id") ?? "";
    await requireAdminOrLeader(c.get("ctx"), c.get("me"), id, what);
    await loadProjects();
    const project = rows().find((row) => row.id === id);
    if (!project) throw missing();
    return project;
  }
  async function setArchived(me: Person, { id }: Project, archived: boolean) {
    await orm
      .update(projects)
      .set({ archived: Number(archived) })
      .where(eq(projects.id, id));
    await orm.insert(project_events).values({
      project_id: id,
      at: nowIso(),
      actor_id: me.id,
      text: `${me.name} ${archived ? "封存" : "還原"}專案`,
    });
    invalidateProjects();
  }
  async function assertArchivable({ id }: Project) {
    if (rows().filter(({ archived }) => !archived).length <= 1)
      throw new ApiError(409, "LAST_PROJECT", "至少要保留一個專案");
    const open = await orm.$count(
      cards,
      and(eq(cards.project, id), inArray(cards.status, UNFINISHED)),
    );
    if (open)
      throw new ApiError(
        409,
        "HAS_OPEN_CARDS",
        `這個專案還有 ${open} 張未結案的卡片，請先結案或把卡片移到別的專案。`,
      );
  }

  // ---------- 刪除、復原 ----------
  /** 寫入當下還有這樣的專案 */
  const anyProject = (condition: SQL | undefined) =>
    exists(orm.select({ id: projects.id }).from(projects).where(condition));
  /** 刪除會影響多少東西 */
  async function footprint(id: string) {
    const itsMessages = eq(messages.project, id);
    const [messageCount, cardCount, docCount, fileCount, [skill]] =
      await Promise.all([
        orm.$count(messages, itsMessages),
        orm.$count(cards, eq(cards.project, id)),
        orm.$count(docs, and(eq(docs.project, id), isNull(docs.deleted_at))),
        orm.$count(
          files,
          and(
            isNull(files.deleted_at),
            or(
              inArray(
                files.message_id,
                orm
                  .select({ id: messages.id })
                  .from(messages)
                  .where(itsMessages),
              ),
              inArray(
                files.id,
                orm
                  .select({ id: messages.file_id })
                  .from(messages)
                  .where(and(itsMessages, isNotNull(messages.file_id))),
              ),
            ),
          ),
        ),
        orm
          .select({ count: countDistinct(skills.name) })
          .from(skills)
          .where(and(eq(skills.project, id), ne(skills.status, "removed"))),
      ]);
    return {
      messages: messageCount,
      cards: cardCount,
      docs: docCount,
      files: fileCount,
      skills: skill.count,
    };
  }
  async function openToDelete(c: Context<ApiEnv>) {
    const me = c.get("me");
    await requireAdmin(c.get("ctx"), me);
    await loadProjects();
    const id = c.req.param("id");
    const project = requireDiscoverable(
      rows().find((row) => row.id === id),
      me,
    );
    if (!project.archived)
      throw new ApiError(409, "NOT_ARCHIVED", "要先封存才能永久刪除");
    const members = [...(await peopleMap(c.get("ctx"))).values()].filter(
      (person) =>
        person.kind !== "system" && listOf(person).includes(project.id),
    );
    // 只在這個專案的 AI 會一起停下來
    const onlyHere = members.filter(
      (person) =>
        person.kind === "ai" &&
        person.status !== "deleted" &&
        listOf(person).length === 1,
    );
    return { project, members, onlyHere };
  }
  async function readAny(c: Context<ApiEnv>) {
    const [project] = await orm
      .select()
      .from(projects)
      .where(eq(projects.id, c.req.param("id") ?? ""));
    return requireDiscoverable(project, c.get("me"));
  }
  /** 清除之後會留下來的紀錄 */
  async function readEvidence(workspace: string, id: string) {
    const [
      batchCount,
      approvalCount,
      reviewCount,
      [decision],
      childCards,
      auditEvents,
    ] = await Promise.all([
      orm.$count(batches, eq(batches.project, id)),
      orm.$count(approvals, eq(approvals.project, id)),
      orm.$count(card_reviews, eq(card_reviews.project, id)),
      orm
        .select({ count: count() })
        .from(decision_resolutions)
        .innerJoin(messages, eq(messages.id, decision_resolutions.message_id))
        .where(eq(messages.project, id)),
      orm.$count(
        cards,
        and(eq(cards.project, id), isNotNull(cards.parent_seq)),
      ),
      orm.$count(
        audit_log,
        and(eq(audit_log.workspace_id, workspace), eq(audit_log.project, id)),
      ),
    ]);
    return {
      batches: batchCount,
      approvals: approvalCount,
      reviews: reviewCount,
      decisions: decision.count,
      childCards,
      auditEvents,
    };
  }

  const routes = new Hono<ApiEnv>()
    .post("/api/projects", async (c) =>
      c.json(
        await create(c.get("ctx"), c.get("me"), await readJson(c.req.raw)),
        201,
      ),
    )
    .post("/api/projects/:id/archive", async (c) => {
      const project = await openToArchive(c, "封存專案");
      if (!project.archived) {
        await assertArchivable(project);
        await setArchived(c.get("me"), project, true);
      }
      return c.json(await respond(c.get("ctx")));
    })
    .post("/api/projects/:id/unarchive", async (c) => {
      const project = await openToArchive(c, "還原專案");
      if (project.archived) await setArchived(c.get("me"), project, false);
      return c.json(await respond(c.get("ctx")));
    })
    .get("/api/projects/:id/delete-preview", async (c) => {
      const { project, members, onlyHere } = await openToDelete(c);
      const staying = members.filter(
        (person) => person.status === "active" && !onlyHere.includes(person),
      );
      const { days, purgeAt } = await policy.timing(workspaceOf(c.get("me")));
      return c.json({
        projectId: project.id,
        name: project.name,
        counts: { ...(await footprint(project.id)), members: staying.length },
        aisToDelete: onlyHere.map(({ name }) => name),
        blockers: [],
        recoveryDays: days,
        purgeAt,
      });
    })
    .post("/api/projects/:id/delete", async (c) => {
      const me = c.get("me");
      const { project, onlyHere } = await openToDelete(c);
      const { id, name } = project;
      const { confirmName } = await readJson(c.req.raw);
      if (String(confirmName ?? "").trim() !== name)
        throw invalid(`請輸入專案名稱「${name}」確認`);
      await requireReauth(me);
      const workspace = workspaceOf(project);
      const { at, days, purgeAt } = await policy.timing(workspace);
      const counts = await footprint(id);
      const paused = onlyHere
        .filter(({ status }) => status === "active")
        .map((ai) => ai.id);
      const itsMessages = orm
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.project, id));
      await writes.adminWrite(
        me,
        writes.event(
          me,
          "project.delete",
          id,
          id,
          { days, purgeAt, counts },
          at,
        ),
        [
          asStatement(
            orm
              .update(projects)
              .set({
                deleted_at: at,
                deleted_by: me.id,
                purge_at: purgeAt,
                paused_ais: JSON.stringify(paused),
              })
              .where(and(eq(projects.id, id), isNull(projects.deleted_at))),
          ),
          asStatement(
            orm
              .update(participants)
              .set({ status: "paused", updated_at: at })
              .where(
                and(
                  eq(participants.status, "active"),
                  anyOf(participants.id, paused),
                ),
              ),
          ),
          asStatement(
            orm
              .update(notifications)
              .set({ status: "acked", acked_at: at })
              .where(
                and(
                  eq(notifications.status, "pending"),
                  inArray(notifications.message_id, itsMessages),
                ),
              ),
          ),
          ...(await noticesFor(me, id, "project_deleted", at)),
          record(id, me, `${me.name} 將封存專案移入復原區`, at),
        ],
        {
          condition: anyProject(
            and(
              eq(projects.id, id),
              eq(projects.workspace_id, workspace),
              eq(projects.archived, 1),
              isNull(projects.deleted_at),
            ),
          ),
        },
      );
      invalidatePeople();
      invalidateProjects();
      const purged =
        days === 0 &&
        (await purgeNow({ ...project, deleted_at: at, purge_at: purgeAt }));
      if (purged) await removeFiles(workspace, id);
      return c.json({
        ok: true,
        projectId: id,
        purgeAt,
        recoveryDays: days,
        counts,
        purged,
      });
    })
    // ?expired=1：過了期限、還沒清掉的
    .get("/api/projects/deleted", async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "查看可復原專案");
      const isExpired = new URL(c.req.url).searchParams.get("expired") === "1";
      const inWindow = isExpired ? lte : gt;
      const found = await orm
        .select()
        .from(projects)
        .where(
          and(
            eq(projects.workspace_id, workspaceOf(me)),
            isNotNull(projects.deleted_at),
            isNull(projects.purged_at),
            inWindow(projects.purge_at, nowIso()),
          ),
        )
        .orderBy(desc(projects.deleted_at));
      return c.json({
        items: found
          .filter((project) => canDiscover(project, me))
          .map((project) => ({
            id: project.id,
            projectId: project.id,
            name: project.name,
            deletedAt: project.deleted_at,
            deletedBy: project.deleted_by,
            purgeAt: project.purge_at,
            canRestore: !isExpired,
          })),
      });
    })
    .get("/api/projects/:id/purge-preview", async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "預覽已到期的專案");
      const project = await readAny(c);
      const { id, name, deleted_at, purge_at, purged_at } = project;
      if (purged_at) throw new ApiError(410, "PROJECT_PURGED", "專案已清除");
      if (!deleted_at || !purge_at || purge_at > nowIso())
        throw new ApiError(409, "RECOVERY_ACTIVE", "專案尚未超過復原期限");
      return c.json({
        projectId: id,
        name,
        expiredAt: purge_at,
        retentionMode: "scheduled",
        counts: await footprint(id),
        evidence: await readEvidence(workspaceOf(me), id),
      });
    })
    // 復原後是封存狀態，要用再還原
    .post("/api/projects/:id/restore", async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "復原專案");
      const { id, deleted_at, purge_at, paused_ais } = await readAny(c);
      if (!deleted_at)
        throw new ApiError(409, "NOT_DELETED", "專案沒有被移入復原區");
      const at = nowIso();
      if (!purge_at || purge_at <= at)
        throw new ApiError(409, "RECOVERY_EXPIRED", "專案復原期限已過");
      const paused = JSON.parse(paused_ais || "[]") as string[];
      await writes.adminWrite(
        me,
        writes.event(me, "project.restore", id, id, {}, at),
        [
          asStatement(
            orm
              .update(projects)
              .set({
                deleted_at: null,
                deleted_by: null,
                purge_at: null,
                paused_ais: null,
                archived: 1,
              })
              .where(eq(projects.id, id)),
          ),
          asStatement(
            orm
              .update(participants)
              .set({ status: "active", updated_at: at })
              .where(
                and(
                  eq(participants.status, "paused"),
                  anyOf(participants.id, paused),
                ),
              ),
          ),
          record(id, me, `${me.name} 復原專案至封存`, at),
        ],
        {
          condition: anyProject(
            and(
              eq(projects.id, id),
              eq(projects.deleted_at, deleted_at),
              gt(projects.purge_at, at),
            ),
          ),
        },
      );
      invalidateProjects();
      invalidatePeople();
      return c.json({ ok: true, projectId: id, archived: true });
    })
    // 有復原區以前永久刪除的，記在 pdel:<時間>:<專案>
    .get("/api/project-deletions", async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me);
      if (workspaceOf(me) !== "default") return c.json({ items: [] });
      const saved = await orm
        .select({ value: app_settings.value })
        .from(app_settings)
        .where(
          and(gte(app_settings.key, "pdel:"), lt(app_settings.key, "pdel;")),
        )
        .orderBy(desc(app_settings.key))
        .limit(50);
      const items = saved.flatMap(({ value }) => {
        try {
          return [JSON.parse(value) as object | null];
        } catch {
          return []; // 壞掉的略過
        }
      });
      return c.json({ items: items.filter(Boolean) });
    });
  return { routes, create };
}
