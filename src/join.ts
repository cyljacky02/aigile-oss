// 申請加入專案：專案預設開放申請（leader／管理員可以關）；同仁（只有人類）送申請；leader／管理員人工核准或拒絕，不自動加入
// 開放設定存在 app_settings 的 join_settings（{ 專案id: { open, note } }，一列）；申請存在 join_requests 表
// 通知用帳號通知（account_notices）：送出→該專案 leader（沒有 leader 就管理員）；結果→申請人
import { and, asc, desc, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  queryOf,
  type ApiEnv,
  type ByProject,
  type Db,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Row,
  type Statement,
  type Viewer,
} from "./api.ts";
import { anyOf, databaseError, type Orm } from "./db/client.ts";
import {
  account_notices as notices,
  app_settings as settingsTable,
  join_requests as requests,
} from "./db/schema.ts";

export type JoinSettings = Record<string, { open?: boolean; note?: string }>;
/** 沒設過＝開放（新專案、預設專案、引導建的專案都一樣）；leader 關掉才存 open: false */
export const joinOpen = (settings: JoinSettings, project: string) =>
  settings[project]?.open !== false;

const NOTE_MAX = 200;
const DESCRIPTION_MAX = 100;

type Project = Row<"projects">;

interface Deps {
  orm: Orm;
  /** 只給 projEvent 用，它還是 SQL 文字 */
  db: Db;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Viewer): void;
  requireDiscoverable(project: Project | undefined, me: Viewer): Project;
  workspaceAdmin(me: Viewer): boolean;
  platformAdmin(me: Viewer): boolean;
  adminOf: {
    (people: People): Person | null;
    is(people: People, person: Person): boolean;
    ids(people: People): Set<string>;
  };
  peopleMap(ctx: RequestScope): Promise<People>;
  projectsOf: { (person: Person): string[]; joined(person: Person): string[] };
  /** 沒封存的專案 id，內容會原地更新 */
  PROJECTS: string[];
  projectRows(): Project[];
  loadProjects(force: true | "fresh"): Promise<void>;
  nameOf(project: string): string;
  workspaceOf(me: Viewer): string;
  loadLeaders(): Promise<ByProject<string[]>>;
  loadReadOnly(force: true): Promise<ByProject<string[]>>;
  loadProjectRoles(force: true): Promise<Record<string, ByProject<string>>>;
  saveProjectRoles(roles: Record<string, ByProject<string>>): Promise<void>;
  readRole(value: unknown): string;
  applyMembership(
    ctx: RequestScope,
    me: Viewer,
    changes: { id: string; projects: string[] }[],
    options: { byLeader?: boolean; openJoinProject?: string },
  ): Promise<unknown>;
  projEvent(
    project: string,
    actor: string,
    text: string,
    at: string,
  ): Statement;
  invalidatePeople(): void;
  /** 內建即時通道（本機／Docker）：申請結果幾秒內推給申請人 */
  liveTo(ids: string[], type: string, data: object): void;
}

export function joinRequests({
  orm,
  db,
  readJson,
  randId,
  nowIso,
  requireHuman,
  requireDiscoverable,
  workspaceAdmin,
  platformAdmin,
  adminOf,
  peopleMap,
  projectsOf,
  PROJECTS,
  projectRows,
  loadProjects,
  nameOf,
  workspaceOf,
  loadLeaders,
  loadReadOnly,
  loadProjectRoles,
  saveProjectRoles,
  readRole,
  applyMembership,
  projEvent,
  invalidatePeople,
  liveTo,
}: Deps) {
  function saveSetting(key: string, content: unknown) {
    const value = JSON.stringify(content);
    return orm
      .insert(settingsTable)
      .values({ key, value })
      .onConflictDoUpdate({ target: settingsTable.key, set: { value } });
  }
  async function joinSettings(): Promise<JoinSettings> {
    const [row] = await orm
      .select({ value: settingsTable.value })
      .from(settingsTable)
      .where(eq(settingsTable.key, "join_settings"))
      .catch(() => []);
    try {
      return JSON.parse(row?.value || "{}") || {};
    } catch {
      return {};
    }
  }
  const notice = (person: string, kind: string, detail: string) => ({
    id: randId("ntc"),
    participant_id: person,
    kind,
    detail: detail.slice(0, 200),
    created_at: Date.now(),
  });
  async function record(...event: Parameters<Deps["projEvent"]>) {
    const [sql, args] = projEvent(...event);
    await db.run(sql, ...args);
  }
  /** 只改還在審的；別人先處理掉就 409 */
  async function decide(
    id: string,
    values: Partial<typeof requests.$inferInsert>,
  ) {
    const { rowCount } = await orm
      .update(requests)
      .set(values)
      .where(and(eq(requests.id, id), eq(requests.status, "pending")));
    if (!rowCount) throw decided("這個申請已經處理過了");
  }
  const projectRow = (id: string) => projectRows().find((row) => row.id === id);
  const isAdmin = (people: People, me: Viewer) =>
    adminOf.is(people, me) || workspaceAdmin(me) || platformAdmin(me);
  const readNote = (value: unknown) => String(value ?? "").trim();

  /** 誰能審：該專案 leader、群組管理員（只有人類） */
  async function requireReviewer(
    ctx: RequestScope,
    me: Viewer,
    project: string,
  ) {
    requireHuman(me);
    requireDiscoverable(projectRow(project), me);
    const leaders = await loadLeaders();
    const admin = isAdmin(await peopleMap(ctx), me);
    if (!admin && !leaders[project]?.includes(me.id))
      throw new ApiError(
        403,
        "NOT_REVIEWER",
        `只有「${nameOf(project)}」的專案負責人或群組管理員能處理申請。`,
      );
    return { admin };
  }
  const decided = (message: string) =>
    new ApiError(409, "JOIN_DECIDED", message);
  async function pendingRequest(ctx: RequestScope, me: Viewer, id: string) {
    const [request] = await orm
      .select()
      .from(requests)
      .where(eq(requests.id, id));
    if (!request) throw new ApiError(404, "NOT_FOUND", "找不到這個申請");
    const { admin } = await requireReviewer(ctx, me, request.project);
    if (request.status !== "pending")
      throw decided(
        request.status === "approved"
          ? "這個申請已經核准了"
          : "這個申請已經拒絕了",
      );
    return { request, admin };
  }

  /** 可以申請的專案：開放的，或自己的申請還在審的；不列封存、私人和已加入的。附自己的申請狀態與上次被拒原因 */
  async function joinable(c: Context<ApiEnv>) {
    const me = c.get("me");
    requireHuman(me);
    await loadProjects("fresh");
    const settings = await joinSettings();
    const leaders = await loadLeaders();
    const people = await peopleMap(c.get("ctx"));
    const mine = projectsOf.joined(me);
    const admin = adminOf(people);
    const sent = await orm
      .select()
      .from(requests)
      .where(eq(requests.participant_id, me.id))
      .orderBy(desc(requests.created_at))
      .limit(200);
    const items = projectRows().flatMap((row) => {
      const last = sent.find((request) => request.project === row.id);
      const pending = last?.status === "pending";
      const open = row.visibility === "open" || joinOpen(settings, row.id);
      if (
        row.archived ||
        row.workspace_id !== workspaceOf(me) ||
        row.visibility === "private" ||
        mine.includes(row.id) ||
        !(open || pending)
      )
        return [];
      const leaderNames = (leaders[row.id] ?? []).flatMap(
        (id) => people.get(id)?.name || [],
      );
      return {
        id: row.id,
        name: row.name,
        visibility: row.visibility,
        note: settings[row.id]?.note || "",
        open,
        leaders: leaderNames,
        admin: leaderNames.length ? null : admin?.name || null,
        members: [...people.values()].filter(
          (person) =>
            person.status === "active" &&
            person.kind !== "system" &&
            projectsOf(person).includes(row.id),
        ).length,
        status: pending ? "pending" : null,
        lastRejected:
          last?.status === "rejected"
            ? { reason: last.reason, at: last.decided_at }
            : null,
      };
    });
    return c.json({ items });
  }

  /** 待審申請：管理員看全部，leader 看自己帶的專案；only 只看一個專案。收件匣也用這份 */
  async function pendingRequests(ctx: RequestScope, me: Viewer, only = "") {
    requireHuman(me);
    const leaders = await loadLeaders();
    const people = await peopleMap(ctx);
    const admin = isAdmin(people, me);
    const projects = PROJECTS.filter(
      (id) =>
        (!only || id === only) &&
        (admin || leaders[id]?.includes(me.id)) &&
        (projectRow(id)?.visibility !== "private" ||
          projectsOf(me).includes(id)),
    );
    if (!projects.length) return [];
    const rows = await orm
      .select()
      .from(requests)
      .where(
        and(eq(requests.status, "pending"), anyOf(requests.project, projects)),
      )
      .orderBy(asc(requests.created_at))
      .limit(200);
    if (!rows.length) return [];
    const applicants = [...new Set(rows.map((row) => row.participant_id))];
    const rejected = await orm
      .select({
        participant_id: requests.participant_id,
        project: requests.project,
        reason: requests.reason,
        decided_at: requests.decided_at,
      })
      .from(requests)
      .where(
        and(
          eq(requests.status, "rejected"),
          anyOf(requests.participant_id, applicants),
        ),
      )
      .orderBy(desc(requests.decided_at));
    return rows.map((row) => {
      const applicant = people.get(row.participant_id);
      const last = rejected.find(
        (item) =>
          item.participant_id === row.participant_id &&
          item.project === row.project,
      );
      return {
        id: row.id,
        project: row.project,
        projectName: nameOf(row.project),
        participantId: row.participant_id,
        name: applicant?.name || "（已離開）",
        role: applicant?.role || "", // 註冊時填的角色，審核視窗預先帶入
        note: row.note,
        createdAt: row.created_at,
        lastRejected: last
          ? { reason: last.reason, at: last.decided_at }
          : null,
      };
    });
  }

  const routes = new Hono<ApiEnv>()
    // 打開或關閉「開放申請」、寫給申請人看的說明
    .put("/api/projects/:id/join-settings", async (c) => {
      const me = c.get("me");
      await loadProjects(true);
      const project = projectRow(c.req.param("id"));
      if (!project) throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
      await requireReviewer(c.get("ctx"), me, project.id);
      const body = await readJson(c.req.raw);
      const note = readNote(body.note);
      if (note.length > DESCRIPTION_MAX || /[\r\n]/.test(note))
        throw invalid(`說明最多 ${DESCRIPTION_MAX} 字、不能換行`);
      const next = { open: body.open === true, note };
      const all = await joinSettings();
      await saveSetting("join_settings", { ...all, [project.id]: next });
      if (joinOpen(all, project.id) !== next.open)
        await record(
          project.id,
          me.id,
          `${me.name} ${next.open ? "打開" : "關閉"}「開放申請加入」`,
          nowIso(),
        );
      const pending = await orm.$count(
        requests,
        and(eq(requests.project, project.id), eq(requests.status, "pending")),
      );
      return c.json({ project: project.id, ...next, pending });
    })
    .get("/api/join/projects", joinable)
    .get("/api/joinable-projects", joinable)
    .post("/api/projects/:id/join", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      await loadProjects("fresh");
      const project = requireDiscoverable(projectRow(c.req.param("id")), me);
      if (project.archived || project.visibility !== "open")
        throw new ApiError(403, "JOIN_CLOSED", "這個專案不可直接加入");
      if (!projectsOf.joined(me).includes(project.id)) {
        const active = me.projects
          .split(",")
          .filter((id) => PROJECTS.includes(id));
        await applyMembership(
          c.get("ctx"),
          me,
          [{ id: me.id, projects: [...new Set([...active, project.id])] }],
          { openJoinProject: project.id },
        );
      }
      return c.json({ project: project.id, status: "approved", joined: true });
    })
    // 送出申請：只建申請，不會加入
    .post("/api/projects/:id/join-requests", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      await loadProjects("fresh");
      const id = c.req.param("id");
      const project = projectRow(id);
      const settings = await joinSettings();
      const member = projectsOf.joined(me).includes(id);
      if (project) requireDiscoverable(project, me);
      if (project?.visibility === "open")
        throw new ApiError(409, "JOIN_DIRECT", "開放專案可直接加入");
      if (!project || (!joinOpen(settings, id) && !member))
        throw new ApiError(403, "JOIN_CLOSED", "這個專案目前不開放申請");
      if (member) throw new ApiError(409, "ALREADY_MEMBER", "你已經在這個專案");
      if (project.archived)
        throw new ApiError(409, "PROJECT_ARCHIVED", "這個專案已封存");
      const note = readNote((await readJson(c.req.raw)).note);
      if (note.length > NOTE_MAX) throw invalid(`想做什麼最多 ${NOTE_MAX} 字`);
      const requestId = randId("jr");
      // 沒有專案負責人就通知全部管理員
      const leaders = (await loadLeaders())[id]?.filter(Boolean) ?? [];
      const reviewers = leaders.length
        ? leaders
        : [...adminOf.ids(await peopleMap(c.get("ctx")))];
      try {
        await orm.insert(requests).values({
          id: requestId,
          project: id,
          participant_id: me.id,
          note,
          status: "pending",
          created_at: nowIso(),
        });
      } catch (error) {
        if ((databaseError(error) as { code?: string }).code === "23505")
          throw new ApiError(409, "JOIN_PENDING", "審核中，等專案負責人處理");
        throw error;
      }
      if (reviewers.length)
        await orm
          .insert(notices)
          .values(
            reviewers.map((reviewer) =>
              notice(
                reviewer,
                "join_request",
                `${me.name} 申請加入「${project.name}」`,
              ),
            ),
          );
      return c.json({ id: requestId, project: id, status: "pending" });
    })
    .get("/api/join-requests", async (c) =>
      c.json({
        items: await pendingRequests(
          c.get("ctx"),
          c.get("me"),
          queryOf(c).project,
        ),
      }),
    )
    // 核准：選角色＋一般／唯讀；才變成員、寫專案異動、通知申請人
    .post("/api/join-requests/:id/approve", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const { request, admin } = await pendingRequest(
        ctx,
        me,
        c.req.param("id"),
      );
      await loadProjects(true);
      const project = projectRow(request.project);
      if (project?.visibility === "private")
        throw new ApiError(409, "JOIN_CLOSED", "私人專案只接受明確邀請");
      if (!project || project.archived)
        throw new ApiError(409, "PROJECT_ARCHIVED", "這個專案已封存，不能核准");
      const body = await readJson(c.req.raw);
      const role = readRole(body.role);
      const readOnly = body.readOnly === true;
      const person = (await peopleMap(ctx)).get(request.participant_id);
      if (person?.status !== "active" || person.kind !== "human")
        throw new ApiError(
          409,
          "APPLICANT_GONE",
          "申請人已停用或刪除，請拒絕這個申請",
        );
      const at = nowIso();
      const current = projectsOf(person);
      const joined = current.includes(project.id);
      // 唯讀先寫好才加入，最後才標核准：中間停了，申請還在，再核准一次就好，也不會先拿到能改的權限
      const viewers = await loadReadOnly(true);
      const ids = new Set(viewers[project.id]);
      if (readOnly) ids.add(person.id);
      else if (!joined) ids.delete(person.id);
      if (ids.size !== (viewers[project.id]?.length ?? 0)) {
        await saveSetting("read_only", { ...viewers, [project.id]: [...ids] });
        await loadReadOnly(true);
      }
      if (role) {
        const roles = await loadProjectRoles(true);
        await saveProjectRoles({
          ...roles,
          [person.id]: { ...roles[person.id], [project.id]: role },
        });
      }
      if (!joined)
        await applyMembership(
          ctx,
          me,
          [
            {
              id: person.id,
              projects: PROJECTS.filter(
                (id) => id === project.id || current.includes(id),
              ),
            },
          ],
          { byLeader: !admin },
        );
      await decide(request.id, {
        status: "approved",
        role,
        read_only: readOnly ? 1 : 0,
        decided_by: me.id,
        decided_at: at,
      });
      await record(
        project.id,
        me.id,
        `${me.name} 核准 ${person.name} 加入${role ? `（${role}）` : ""}${readOnly ? "，唯讀" : ""}`,
        at,
      );
      await orm
        .insert(notices)
        .values(
          notice(
            person.id,
            "join_approved",
            `「${project.name}」已核准你加入${readOnly ? "（唯讀）" : ""}`,
          ),
        );
      invalidatePeople();
      liveTo([person.id], "join", {
        project: project.id,
        name: project.name,
        status: "approved",
      });
      return c.json({
        id: request.id,
        status: "approved",
        project: project.id,
        participantId: person.id,
        role,
        readOnly,
      });
    })
    // 拒絕：一定要寫原因（給申請人看）；被拒可隨時再申請
    .post("/api/join-requests/:id/reject", async (c) => {
      const me = c.get("me");
      const { request } = await pendingRequest(
        c.get("ctx"),
        me,
        c.req.param("id"),
      );
      const reason = readNote((await readJson(c.req.raw)).reason);
      if (!reason) throw invalid("拒絕要寫一句原因（申請人會看到）");
      if (reason.length > NOTE_MAX) throw invalid(`原因最多 ${NOTE_MAX} 字`);
      await decide(request.id, {
        status: "rejected",
        reason,
        decided_by: me.id,
        decided_at: nowIso(),
      });
      const name = nameOf(request.project);
      await orm
        .insert(notices)
        .values(
          notice(
            request.participant_id,
            "join_rejected",
            `「${name}」沒有核准你的申請：${reason}`,
          ),
        );
      liveTo([request.participant_id], "join", {
        project: request.project,
        name,
        status: "rejected",
      });
      return c.json({ id: request.id, status: "rejected" });
    });

  return { routes, joinSettings, pendingRequests };
}
