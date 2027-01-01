// 誰能建立專案（建案政策），和要先申請時的申請：送出、撤回、核准、拒絕
import { and, eq, isNull, ne, sql, type SQL } from "drizzle-orm";
import { Hono, type Context } from "hono";
import type { AdminConditions } from "../access/admin-conditions.ts";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
  type Statement,
  type Viewer,
} from "../api.ts";
import { asStatement, insertIf, type Orm } from "../db/client.ts";
import {
  participants,
  project_creation_requests as requests,
  workspace_members,
  workspaces,
} from "../db/schema.ts";
import { readColumns } from "../cards/project-board.ts";
import type { projectLifecycle } from "./project-lifecycle.ts";
import type { projectNames } from "./project-names.ts";
import {
  notAdmin,
  projectRequestList,
  takesRequests,
  view,
} from "./project-request-list.ts";
import { readProjectName } from "./project-settings.ts";
import { readVisibility } from "./project-templates.ts";
import { missing } from "./workspaces.ts";

const POLICIES = ["members", "approval", "admins"];
const MAX_REQUEST_ID = 128;
const MAX_REASON = 500;

interface Deps {
  orm: Orm;
  db: { batch(statements: Statement[]): Promise<number[]> };
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Person): void;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  isWorkspaceAdmin(me: Person): boolean;
  workspaceOf(me: Person): string;
  conditions: Pick<
    AdminConditions,
    "somePerson" | "someMember" | "workspaceAdmin"
  >;
  readCode: ReturnType<typeof projectNames>["readCode"];
  createProject: ReturnType<typeof projectLifecycle>["create"];
  /** 申請的人在那個工作區的身分 */
  inWorkspace(person: Person, workspace: string): Promise<Person>;
  /** 通知這個工作區的人重讀申請 */
  notify(ctx: RequestScope, me: Person): Promise<unknown>;
}

const alreadyDecided = () =>
  new ApiError(409, "REQUEST_DECIDED", "這筆申請已經處理");
export function projectRequests({
  orm,
  db,
  readJson,
  randId,
  nowIso,
  requireHuman,
  requireAdmin,
  isWorkspaceAdmin,
  workspaceOf,
  conditions,
  readCode,
  createProject,
  inWorkspace,
  notify,
}: Deps) {
  const requestList = projectRequestList({
    orm,
    requireHuman,
    isWorkspaceAdmin,
    workspaceOf,
  });
  async function readPolicy(workspace: string) {
    const [row] = await orm
      .select({ policy: workspaces.create_projects })
      .from(workspaces)
      .where(eq(workspaces.id, workspace));
    return row?.policy;
  }
  /** 直接建立專案：開放給成員，或是管理員 */
  async function requireCreate(ctx: RequestScope, me: Person) {
    requireHuman(me);
    if ((await readPolicy(workspaceOf(me))) === "members") return;
    await requireAdmin(ctx, me, "建立專案");
  }

  // ---------- 寫入當下還要成立的條件 ----------
  const isMember = (workspace: string, id: string) =>
    workspace === "default"
      ? conditions.somePerson(
          eq(participants.id, id),
          eq(participants.workspace_id, workspace),
          isNull(participants.workspace_removed_at),
        )
      : conditions.someMember(
          workspace,
          eq(participants.id, id),
          ne(workspace_members.role, "removed"),
        );
  /** 讓同一個工作區的申請和政策排隊改 */
  const queue = (workspace: string) =>
    asStatement(
      orm
        .update(workspaces)
        .set({ revision: sql`${workspaces.revision} + 1` })
        .where(eq(workspaces.id, workspace)),
    );

  // ---------- 讀 ----------
  /** 自己的，或自己管理的工作區的；其他當作不存在 */
  async function find(me: Person, id: string) {
    requireHuman(me);
    const [row] = await orm
      .select()
      .from(requests)
      .where(
        and(eq(requests.workspace_id, workspaceOf(me)), eq(requests.id, id)),
      );
    if (!row || (row.requester_id !== me.id && !isWorkspaceAdmin(me)))
      throw missing();
    return row;
  }
  // ---------- 送出 ----------
  function readRequest(body: Record<string, unknown>) {
    const textOf = (value: unknown) =>
      typeof value === "string" ? value.trim() : "";
    const requestId = textOf(body.requestId);
    const reason = textOf(body.reason);
    if (
      !requestId ||
      requestId.length > MAX_REQUEST_ID ||
      reason.length > MAX_REASON
    )
      throw invalid("請提供申請識別碼，理由最多 500 字");
    const name = readProjectName(body.name);
    const { code, slug, statuses } = body;
    const spec = JSON.stringify({
      visibility: readVisibility(body.visibility ?? "review"),
      ...(code ? { code: readCode(code, null) } : {}),
      ...(slug == null ? {} : { slug: String(slug).trim() }),
      ...(statuses === undefined ? {} : { statuses: readColumns(statuses) }),
    });
    return { requestId, reason, name, spec };
  }
  /** 同一個 requestId 重送的，回傳原本那筆 */
  async function submit(me: Person, body: Record<string, unknown>) {
    const workspace = workspaceOf(me);
    if ((await readPolicy(workspace)) !== "approval")
      throw new ApiError(
        409,
        "CREATION_REQUESTS_CLOSED",
        "這個工作區目前不使用建案申請",
      );
    const { requestId, reason, name, spec } = readRequest(body);
    const id = randId("pcr");
    const isAllowed = and(
      takesRequests(orm, workspace),
      isMember(workspace, me.id),
    );
    const row = {
      id,
      workspace_id: workspace,
      requester_id: me.id,
      request_id: requestId,
      name,
      reason,
      spec,
      created_at: nowIso(),
    };
    try {
      await db.batch([
        queue(workspace),
        asStatement(
          insertIf(orm, requests, row, isAllowed).onConflictDoNothing({
            target: [
              requests.workspace_id,
              requests.requester_id,
              requests.request_id,
            ],
          }),
        ),
      ]);
    } catch (error) {
      if (Object(error).code === "23505")
        throw new ApiError(409, "REQUEST_PENDING", "同名建案申請已在審核");
      throw error;
    }
    const [saved] = await orm
      .select()
      .from(requests)
      .where(
        and(
          eq(requests.workspace_id, workspace),
          eq(requests.requester_id, me.id),
          eq(requests.request_id, requestId),
        ),
      );
    if (!saved)
      throw new ApiError(
        409,
        "CREATION_REQUESTS_CLOSED",
        "這個工作區目前不接受建立專案申請",
      );
    if (saved.name !== name || saved.reason !== reason || saved.spec !== spec)
      throw new ApiError(
        409,
        "REQUEST_ID_REUSED",
        "同一 requestId 只能用於同一申請",
      );
    return { saved, isNew: saved.id === id };
  }

  // ---------- 決定 ----------
  function requireReviewer(me: Person) {
    requireHuman(me);
    if (!isWorkspaceAdmin(me))
      throw notAdmin("只有工作區管理員能審核建立專案申請");
  }
  async function approve(ctx: RequestScope, me: Viewer, id: string) {
    requireReviewer(me);
    const row = await find(me, id);
    if (row.status === "approved") return { ...view(row), duplicate: true };
    if (row.status !== "pending") throw alreadyDecided();
    const [applicant] = await orm
      .select()
      .from(participants)
      .where(
        and(
          eq(participants.id, row.requester_id),
          eq(participants.kind, "human"),
          eq(participants.status, "active"),
        ),
      );
    if (!applicant)
      throw new ApiError(409, "APPLICANT_GONE", "申請人已離開或停用");
    const workspace = row.workspace_id;
    const creator = await inWorkspace(applicant as Person, workspace);
    const isReviewer = conditions.workspaceAdmin(workspace, me.id);
    try {
      await createProject(
        ctx,
        creator as Viewer,
        { name: row.name, ...(JSON.parse(row.spec) as object) },
        {
          reviewer: me,
          request: row,
          authority: and(
            takesRequests(orm, workspace),
            isReviewer,
            isMember(workspace, applicant.id),
          ),
        },
      );
    } catch (error) {
      // 同時按的另一個人先核准了
      if (error instanceof ApiError && error.status === 409) {
        const { rows } = await orm.execute(sql`SELECT 1 WHERE ${isReviewer}`);
        const latest = rows.length ? await find(me, id) : null;
        if (latest?.status === "approved")
          return { ...view(latest), duplicate: true };
      }
      throw error;
    }
    await notify(ctx, me);
    return view(await find(me, id));
  }
  async function decide(c: Context<ApiEnv>, status: "rejected" | "withdrawn") {
    const me = c.get("me");
    const row = await find(me, c.req.param("id") ?? "");
    const workspace = workspaceOf(me);
    let reason: string | null = null;
    let isAllowed: SQL;
    if (status === "rejected") {
      requireReviewer(me);
      const given = (await readJson(c.req.raw)).reason;
      reason = typeof given === "string" ? given.trim() : "";
      if (!reason || reason.length > MAX_REASON)
        throw invalid("拒絕原因須為 1～500 字");
      isAllowed = conditions.workspaceAdmin(workspace, me.id);
    } else {
      if (row.requester_id !== me.id) throw missing();
      isAllowed = isMember(workspace, me.id);
    }
    const [, changed] = await db.batch([
      queue(workspace),
      asStatement(
        orm
          .update(requests)
          .set({
            status,
            decided_by: me.id,
            decided_reason: reason,
            decided_at: nowIso(),
          })
          .where(
            and(
              eq(requests.workspace_id, workspace),
              eq(requests.id, row.id),
              eq(requests.status, "pending"),
              isAllowed,
            ),
          ),
      ),
    ]);
    if (!changed) throw alreadyDecided();
    await notify(c.get("ctx"), me);
    return c.json(view(await find(me, row.id)));
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/workspace/settings", async (c) => {
      const me = c.get("me");
      const policy = await readPolicy(workspaceOf(me));
      return c.json({
        createProjects: policy || "admins",
        canManage: isWorkspaceAdmin(me),
      });
    })
    .put("/api/workspace/settings", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      await requireAdmin(ctx, me, "設定建案政策");
      const { createProjects } = await readJson(c.req.raw);
      const policy = POLICIES.find((item) => item === createProjects);
      if (!policy) throw invalid("建案政策必須是 members、approval 或 admins");
      const workspace = workspaceOf(me);
      await db.batch([
        asStatement(
          orm
            .update(workspaces)
            .set({
              create_projects: policy,
              revision: sql`${workspaces.revision} + 1`,
            })
            .where(eq(workspaces.id, workspace)),
        ),
        // 不用申請了，還在等的就取消
        ...(policy === "approval"
          ? []
          : [
              asStatement(
                orm
                  .update(requests)
                  .set({
                    status: "cancelled",
                    decided_reason: "工作區政策已改變",
                    decided_at: nowIso(),
                    decided_by: me.id,
                  })
                  .where(
                    and(
                      eq(requests.workspace_id, workspace),
                      eq(requests.status, "pending"),
                    ),
                  ),
              ),
            ]),
      ]);
      await notify(ctx, me);
      return c.json({ createProjects: policy, canManage: true });
    })
    .get("/api/project-creation-requests", async (c) =>
      c.json(
        await requestList.list(c.get("me"), new URL(c.req.url).searchParams),
      ),
    )
    .get("/api/project-creation-requests/:id", async (c) =>
      c.json(view(await find(c.get("me"), c.req.param("id")))),
    )
    .post("/api/project-creation-requests", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const { saved, isNew } = await submit(me, await readJson(c.req.raw));
      if (isNew) await notify(c.get("ctx"), me);
      return c.json(view(saved), isNew ? 201 : 200);
    })
    .post("/api/project-creation-requests/:id/approve", async (c) =>
      c.json(await approve(c.get("ctx"), c.get("me"), c.req.param("id"))),
    )
    .post("/api/project-creation-requests/:id/reject", (c) =>
      decide(c, "rejected"),
    )
    .post("/api/project-creation-requests/:id/withdraw", (c) =>
      decide(c, "withdrawn"),
    );
  return { routes, requireCreate, waitingFor: requestList.waitingFor };
}
