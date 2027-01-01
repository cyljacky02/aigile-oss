// 專案自己的 AI 角色：AI 在私訊提案，專案負責人建立，之後可以改、停用、刪除。
// 角色存在 app_settings 的 roles:<專案>，提案存在 rprop:<編號>
import { and, gte, lt } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import { anyOf, type Orm } from "../db/client.ts";
import { app_settings, project_events } from "../db/schema.ts";
import type {
  DirectMessages,
  ProposalKind,
} from "../messages/direct-messages.ts";
import type { RolesByPerson } from "./permission-lists.ts";
import { ROLES, SETTING_FIELDS } from "./roles.ts";

export const MAX_SETTING = 1000;
const MAX_NAME = 10; // 人類的專案角色最多 10 字，名稱跟著
const MAX_NOTE = 200;
const LIFETIME_MS = 24 * 3600_000; // 提案沒處理就作廢
const PROPOSAL = /^\[角色提案 (rp_[A-Za-z0-9_-]+)\]/;
const RESERVED = [...ROLES.map(({ key }) => key.toUpperCase()), "AI", "ALL"];

type Body = Record<string, unknown>;
/** 代碼、名稱，和五題設定（SETTING_FIELDS） */
type Definition = { key: string; role: string } & Record<string, unknown>;
interface Role extends Definition {
  status: "active" | "disabled";
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  fromProposal: string;
}
interface Proposal {
  id: string;
  project: string;
  humanId: string;
  aiId: string;
  status: "pending" | "created" | "skipped";
  createdAt: number;
  draft: Definition;
  decidedAt?: number;
  createdKey?: string;
}
/** 專案 → 它的角色 */
type Roles = Record<string, Role[] | undefined>;
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  PROJECTS: string[];
  projectsOf(person: Person): string[];
  nameOf(project: string): string;
  /** 能不能管理這個專案的角色：管理員、專案負責人 */
  managerOf(
    ctx: RequestScope,
    me: Person,
  ): Promise<(project: string) => boolean>;
  /** 有幾個成員在用這個角色 */
  countInUse(ctx: RequestScope, project: string, key: string): Promise<number>;
  /** 人的專案角色：成員 → 專案 → 角色名稱 */
  readPersonRoles(): Promise<RolesByPerson>;
  savePersonRoles(roles: RolesByPerson): Promise<unknown>;
  invalidatePeople(): void;
  /** 改完回傳給畫面的專案清單 */
  projectsFor(ctx: RequestScope, me: Person): Promise<object>;
}

export const settingLabel = (label: string) =>
  label.replace(/^\d\.\s*/, "").replace(/（.*$/, "");
const conflictError = (message: string) =>
  new ApiError(409, "ROLE_CONFLICT", message);
/** 代碼或名稱撞到別的角色；沒有是 null */
function conflictOf({ key, role }: Definition, others: Role[], isNew = true) {
  if (isNew && (RESERVED.includes(key) || others.some((it) => it.key === key)))
    return `代碼 ${key} 已經有角色在用，請換一個`;
  return others.some((it) => it.role === role && it.key !== key)
    ? `名稱「${role}」本專案已經有了`
    : null;
}
/** keepKey：修改既有的角色，代碼不能改 */
function readDefinition(body: Body, keepKey?: string): Definition {
  const text = (value: unknown) => String(value ?? "").trim();
  const role = text(body.role ?? body.name);
  if (!role || role.length > MAX_NAME || /[\n\r]/.test(role))
    throw invalid(`角色名稱需為 1～${MAX_NAME} 字、不可換行`);
  const key = keepKey ?? text(body.key).toUpperCase();
  if (!/^[A-Z]{2,4}$/.test(key)) throw invalid("角色代碼需為 2～4 個英文字母");
  return {
    key,
    role,
    ...Object.fromEntries(
      SETTING_FIELDS.map(({ key: field, label: full }) => {
        const label = settingLabel(full);
        const value = text(body[field]);
        if (!value) throw invalid(`「${label}」為必填`);
        if (value.length > MAX_SETTING)
          throw invalid(`「${label}」上限 ${MAX_SETTING} 字`);
        return [field, value];
      }),
    ),
  };
}
const statusOf = ({ status, createdAt }: Proposal) =>
  status === "pending" && Date.now() - createdAt > LIFETIME_MS
    ? "expired"
    : status;

export function customRoles({
  orm,
  readJson,
  randId,
  nowIso,
  getJson,
  setJson,
  PROJECTS,
  projectsOf,
  nameOf,
  managerOf,
  countInUse,
  readPersonRoles,
  savePersonRoles,
  invalidatePeople,
  projectsFor,
}: Deps) {
  // ---------- 角色 ----------
  const keyOf = (project: string) => `roles:${project}`;
  async function readAll(): Promise<Roles> {
    const rows = await orm
      .select()
      .from(app_settings)
      .where(
        and(gte(app_settings.key, "roles:"), lt(app_settings.key, "roles;")),
      );
    return Object.fromEntries(
      rows.flatMap(({ key, value }) => {
        try {
          const list = JSON.parse(value) as unknown;
          return Array.isArray(list)
            ? [[key.slice("roles:".length), list as Role[]]]
            : [];
        } catch {
          return [];
        }
      }),
    );
  }
  /** 建 AI 時可以選的代碼，停用的不算 */
  async function activeKeys(projects: string[]) {
    const all = await readAll();
    return projects.flatMap((project) =>
      (all[project] ?? [])
        .filter(({ status }) => status !== "disabled")
        .map(({ key }) => key),
    );
  }
  const addEvent = (project: string, me: Person, text: string) =>
    orm.insert(project_events).values({
      project_id: project,
      at: nowIso(),
      actor_id: me.id,
      text: `${me.name} ${text}`,
    });

  // ---------- 提案 ----------
  const proposalKey = (id: string) => `rprop:${id}`;
  const saveProposal = (proposal: Proposal) =>
    setJson(proposalKey(proposal.id), proposal);
  function proposalView(proposal: Proposal, all: Roles, canManage: boolean) {
    const { project, draft, decidedAt } = proposal;
    const status = statusOf(proposal);
    const isOpen = status === "pending";
    return {
      proposalId: proposal.id,
      project,
      projectName: nameOf(project),
      status,
      draft,
      createdKey: proposal.createdKey || null,
      conflict: isOpen ? conflictOf(draft, all[project] ?? []) : null,
      canCreate: canManage && isOpen,
      expiresAt: new Date(proposal.createdAt + LIFETIME_MS).toISOString(),
      decidedAt: decidedAt ? new Date(decidedAt).toISOString() : null,
    };
  }
  /** 私訊裡的角色提案 */
  const proposals: ProposalKind = {
    field: "roleProposal",
    labels: { pending: "🧩 有角色提案", closed: "🧩 角色提案（已處理）" },
    idIn: (text) => PROPOSAL.exec(text)?.[1],
    async read(ctx, me, ids) {
      const rows = await orm
        .select()
        .from(app_settings)
        .where(anyOf(app_settings.key, ids.map(proposalKey)));
      const all = await readAll();
      const canManage =
        me.kind === "human" ? await managerOf(ctx, me) : () => false;
      return new Map(
        rows.map(({ value }) => {
          const proposal = JSON.parse(value) as Proposal;
          return [
            proposal.id,
            proposalView(proposal, all, canManage(proposal.project)),
          ];
        }),
      );
    },
  };
  /** 給自己的提案；AI 只能提，不能自己建立 */
  async function findProposal(me: Person, id: string) {
    const proposal = (await getJson(proposalKey(id))) as Proposal | null;
    if (!proposal || ![proposal.humanId, proposal.aiId].includes(me.id))
      throw new ApiError(404, "NOT_FOUND", "找不到這個角色提案");
    if (proposal.humanId !== me.id)
      throw new ApiError(403, "FORBIDDEN", "AI 只能提案，不能自己建立角色。");
    return proposal;
  }

  const routesFor = (
    direct: Pick<
      DirectMessages,
      "pairOf" | "openProjects" | "write" | "findSent"
    >,
  ) =>
    new Hono<ApiEnv>()
      .post("/api/role-proposals", async (c) => {
        const me = c.get("me");
        if (me.kind !== "ai")
          throw new ApiError(
            403,
            "FORBIDDEN",
            "只有 AI 能送角色提案；人類請在角色選單選「＋ 跟 AI 討論新角色」。",
          );
        const body = await readJson(c.req.raw);
        const pair = await direct.pairOf(c.get("ctx"), me);
        const open = await direct.openProjects(pair);
        const mine = projectsOf(me).filter((id) => PROJECTS.includes(id));
        const project = mine.find((id) => id === body.project);
        if (!project)
          throw invalid(`project 需為你所屬的專案（${mine.join("、")}）`);
        if (!open.includes(project))
          throw new ApiError(
            403,
            "DM_DISABLED",
            "這個專案沒有開放私訊，角色提案只能放在私訊裡。",
          );
        const requestId =
          typeof body.requestId === "string"
            ? body.requestId.trim().slice(0, 128)
            : "";
        const sent = requestId
          ? await direct.findSent(me, `rprop_${requestId}`)
          : undefined;
        if (sent)
          return c.json({
            proposalId: proposals.idIn(sent.text),
            dmId: sent.id,
          });
        const draft = readDefinition(body);
        const conflict = conflictOf(draft, (await readAll())[project] ?? []);
        const note = String(body.note || "")
          .trim()
          .slice(0, MAX_NOTE);
        const id = randId("rp");
        const now = Date.now();
        await saveProposal({
          id,
          project,
          humanId: pair.human.id,
          aiId: me.id,
          status: "pending",
          createdAt: now,
          draft,
        });
        const dmId = await direct.write({
          ...pair,
          from: me.id,
          text: `[角色提案 ${id}] ${draft.role}（${draft.key}）${note ? ` ${note}` : ""}`,
          project,
          requestId: `rprop_${requestId || id}`,
        });
        return c.json(
          {
            proposalId: id,
            dmId,
            conflict,
            expiresAt: new Date(now + LIFETIME_MS).toISOString(),
          },
          201,
        );
      })
      // 內容可以先改過再建立
      .post("/api/role-proposals/:id/create", async (c) => {
        const me = c.get("me");
        const ctx = c.get("ctx");
        const proposal = await findProposal(me, c.req.param("id"));
        const { project } = proposal;
        if (statusOf(proposal) !== "pending")
          throw new ApiError(
            409,
            "PROPOSAL_CLOSED",
            "這個角色提案已處理或超過 24 小時。",
          );
        if (!(await managerOf(ctx, me))(project))
          throw new ApiError(
            403,
            "FORBIDDEN",
            `只有「${nameOf(project)}」的專案負責人或群組管理員能建立角色。`,
          );
        if (!PROJECTS.includes(project))
          throw new ApiError(409, "PROJECT_ARCHIVED", "這個專案已封存。");
        const body = await readJson(c.req.raw).catch(() => ({}));
        const all = await readAll();
        const others = all[project] ?? [];
        const draft = readDefinition({ ...proposal.draft, ...body });
        const conflict = conflictOf(draft, others);
        if (conflict) throw conflictError(conflict);
        const at = nowIso();
        const roles: Role[] = [
          ...others,
          {
            ...draft,
            status: "active",
            createdBy: me.id,
            createdAt: at,
            updatedAt: at,
            fromProposal: proposal.id,
          },
        ];
        await setJson(keyOf(project), roles);
        const created: Proposal = {
          ...proposal,
          status: "created",
          decidedAt: Date.now(),
          createdKey: draft.key,
          draft,
        };
        await saveProposal(created);
        await addEvent(
          project,
          me,
          `建立本專案角色「${draft.role}」（${draft.key}）`,
        );
        return c.json({
          proposal: proposalView(created, all, false),
          ...(await projectsFor(ctx, me)),
        });
      })
      .post("/api/role-proposals/:id/skip", async (c) => {
        const proposal = await findProposal(c.get("me"), c.req.param("id"));
        const skipped: Proposal =
          proposal.status === "pending"
            ? { ...proposal, status: "skipped", decidedAt: Date.now() }
            : proposal;
        if (skipped !== proposal) await saveProposal(skipped);
        return c.json({
          proposal: proposalView(skipped, await readAll(), false),
        });
      })
      // 改內容，或只帶 status 停用、啟用
      .put("/api/projects/:id/roles/:key", async (c) => {
        const me = c.get("me");
        const ctx = c.get("ctx");
        const { id: project, key } = c.req.param();
        const { roles, role } = await findRole(ctx, me, project, key);
        const body = await readJson(c.req.raw);
        const next = { ...role, updatedAt: nowIso() };
        let action = "修改";
        if (body.status !== undefined) {
          const { status } = body;
          if (status !== "active" && status !== "disabled")
            throw invalid("status 只能是 active 或 disabled");
          next.status = status;
          action = status === "disabled" ? "停用" : "啟用";
        } else {
          const draft = readDefinition({ ...role, ...body }, key);
          const conflict = conflictOf(
            draft,
            roles.filter((it) => it !== role),
            false,
          );
          if (conflict) throw conflictError(conflict);
          Object.assign(next, draft);
          if (draft.role !== role.role)
            await renameForPeople(project, role.role, draft.role);
        }
        await setJson(
          keyOf(project),
          roles.map((it) => (it === role ? next : it)),
        );
        await addEvent(
          project,
          me,
          `${action}本專案角色「${next.role}」（${key}）`,
        );
        invalidatePeople();
        return c.json(await projectsFor(ctx, me));
      })
      .delete("/api/projects/:id/roles/:key", async (c) => {
        const me = c.get("me");
        const ctx = c.get("ctx");
        const { id: project, key } = c.req.param();
        const { roles, role } = await findRole(ctx, me, project, key);
        const count = await countInUse(ctx, project, key);
        if (count)
          throw new ApiError(
            409,
            "ROLE_IN_USE",
            `還有 ${count} 個成員在用「${role.role}」，先停用，等沒人用再刪。`,
          );
        await setJson(
          keyOf(project),
          roles.filter((it) => it !== role),
        );
        await addEvent(project, me, `刪除本專案角色「${role.role}」（${key}）`);
        return c.json(await projectsFor(ctx, me));
      });
  async function findRole(
    ctx: RequestScope,
    me: Person,
    project: string,
    key: string,
  ) {
    if (!PROJECTS.includes(project))
      throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
    if (!(await managerOf(ctx, me))(project))
      throw new ApiError(
        403,
        "FORBIDDEN",
        `只有「${nameOf(project)}」的專案負責人或群組管理員能管理本專案角色。`,
      );
    const roles = (await readAll())[project] ?? [];
    const role = roles.find((it) => it.key === key);
    if (!role) throw new ApiError(404, "NOT_FOUND", "找不到這個角色");
    return { roles, role };
  }
  /** 用這個角色的人一起改名；AI 的設定是建立時帶入的，不跟著改 */
  async function renameForPeople(project: string, from: string, to: string) {
    const roles = await readPersonRoles();
    await savePersonRoles(
      Object.fromEntries(
        Object.entries(roles).map(([id, mine]) => [
          id,
          mine?.[project] === from ? { ...mine, [project]: to } : mine,
        ]),
      ),
    );
  }
  return { routesFor, readAll, activeKeys, proposals };
}
