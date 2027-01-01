// 技能庫的查詢：找版本、專案選用的共用技能、發給誰、誰看得到和管得了、畫面上的樣子。上傳與上架在 skills.ts
import { and, eq, getColumns, inArray, notInArray, sql } from "drizzle-orm";
import type { Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import { anyOf, type Orm } from "../db/client.ts";
import {
  skill_allows as allows,
  skill_installs as installs,
  skill_uses as uses,
  skills,
} from "../db/schema.ts";
import type { DocStorage } from "./kb-index.ts";
import { ROLES } from "../access/roles.ts";
import {
  encTarget,
  SHARED,
  targetOf,
  type PackInfo,
  type SkillFile,
  type Target,
} from "./skill-package.ts";
import {
  TEMPLATE_MARK,
  templateByName,
  templateMarkOf,
} from "./skill-templates.ts";

const OLD_ROLES = ["PO", "PG", "UX", "QA", "BA", "SM", "PM", "BU"]; // 以前固定這 8 種，舊資料要能存回
export const LIVE = ["published", "pending"];

// 列表不讀整包內容：技能包只讀小清單，範本標記只讀那一小段（JSON 裡 frontmatter 縮排那一行，其他檔隨口提到不算）
const { files: contents, ...columns } = getColumns(skills);
const mark = `\\n  ${TEMPLATE_MARK}:`;
export const listed = {
  ...columns,
  pack: sql<
    string | null
  >`case when substr(${contents}, 1, 1) = '{' then ${contents} end`,
  template: sql<
    string | null
  >`case when substr(${contents}, 1, 1) = '[' and strpos(${contents}, ${mark}) > 0 then substr(${contents}, strpos(${contents}, ${mark}), 100) end`,
};
/** 一個版本，不含內容。shared：專案選用的共用技能，project 和 roles 換成那個專案的 */
export type ListedSkill = Omit<typeof skills.$inferSelect, "files"> & {
  pack: string | null;
  template: string | null;
  shared?: true;
  usedAt?: string;
};
export type Shown = Pick<ListedSkill, "project" | "roles">;
export type Scope = Partial<RequestScope>;
interface RoleOption {
  key: string;
  /** 畫面上的字 */
  label: string;
  name: string;
  custom?: true;
}

export interface CatalogDeps {
  orm: Orm;
  peopleMap(ctx: Scope): Promise<People>;
  projectsOf(person: Person): string[];
  /** 沒封存的專案 id，內容會原地更新 */
  PROJECTS: string[];
  nameOf(project: string): string;
  workspaceOf(person: Person): string;
  loadLeaders(): Promise<Record<string, string[] | undefined>>;
  adminOf: { is(people: People, me: Person): boolean };
  workspaceAdmin(person: Person): boolean;
  /** 這個人找得到這個專案 */
  canDiscover(me: Person, project: string): boolean;
  assertWritable(me: Viewer, project: string): Promise<void>;
  /** 各專案的自訂角色 */
  roleDefsMap(): Promise<
    Record<
      string,
      { key?: string; role?: string; status?: string }[] | undefined
    >
  >;
  /** 放技能包的檔案本體 */
  storage?: DocStorage | null;
}

export const packOf = (skill: Pick<ListedSkill, "pack">): PackInfo | null =>
  skill.pack ? JSON.parse(skill.pack).pack : null;
/** 來自哪個範本：SKILL.md 的 metadata 有 aigile-template: <名稱>@<版本>；latest＝程式裡範本現在的版本（範本拿掉了就 null） */
function templateView({ template }: ListedSkill) {
  const from = templateMarkOf(template);
  if (!from) return {};
  const latest = templateByName(from.name)?.version ?? null;
  return {
    template: {
      ...from,
      latest,
      outdated: latest !== null && latest > from.version,
    },
  };
}

export function skillCatalog({
  orm,
  peopleMap,
  projectsOf,
  PROJECTS,
  nameOf,
  workspaceOf,
  loadLeaders,
  adminOf,
  workspaceAdmin,
  canDiscover,
  assertWritable,
  roleDefsMap,
  storage,
}: CatalogDeps) {
  // ---------- 查技能 ----------
  const findSkills = (...conditions: Parameters<typeof and>) =>
    orm
      .select(listed)
      .from(skills)
      .where(and(...conditions));
  const named = (project: string, name: string) =>
    and(eq(skills.project, project), eq(skills.name, name));
  const isPublished = eq(skills.status, "published");
  async function skillById(id: string): Promise<ListedSkill | null> {
    const [skill] = await findSkills(eq(skills.id, id));
    return skill ?? null;
  }
  async function publishedOf(project: string, name: string) {
    const [skill] = await findSkills(named(project, name), isPublished);
    return (skill as ListedSkill | undefined) ?? null;
  }
  /** 這些專案選用的共用技能（引用）：取共用區上架中的最新版，當成那個專案的技能，發給誰照選用時設的 */
  async function usedIn(
    projects: string[],
    name?: string,
  ): Promise<ListedSkill[]> {
    if (!projects.length) return [];
    const rows = await orm
      .select({
        ...listed,
        project: uses.project,
        roles: uses.roles,
        usedAt: uses.at,
      })
      .from(uses)
      .innerJoin(
        skills,
        and(
          eq(skills.project, SHARED),
          eq(skills.name, uses.name),
          isPublished,
        ),
      )
      .where(
        and(
          anyOf(uses.project, projects),
          name === undefined ? undefined : eq(uses.name, name),
        ),
      );
    return rows.map((row) => ({ ...row, template: null, shared: true }));
  }
  const usesOf = (name: string) =>
    orm
      .select({ project: uses.project, roles: uses.roles })
      .from(uses)
      .where(eq(uses.name, name));
  async function useOf(project: string, name: string) {
    const [use] = await orm
      .select({ roles: uses.roles })
      .from(uses)
      .where(isUse(project, name));
    return (use as { roles: string } | undefined) ?? null;
  }
  const isUse = (project: string, name: string) =>
    and(eq(uses.project, project), eq(uses.name, name));
  /** 技能包的檔案本體在檔案儲存；單一技能在 files 欄 */
  async function filesOf({
    id,
    name,
  }: Pick<ListedSkill, "id" | "name">): Promise<SkillFile[]> {
    const [row] = await orm
      .select({ files: skills.files })
      .from(skills)
      .where(eq(skills.id, id));
    const saved = JSON.parse(row.files);
    if (Array.isArray(saved)) return saved;
    const bytes = await storage?.get(saved.pack.key);
    if (!bytes)
      throw new ApiError(
        500,
        "PACK_MISSING",
        `技能包「${name}」的檔案不見了，請重新上傳`,
      );
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  // ---------- 發給誰 ----------
  const isActiveAi = (person: Person | undefined, project: string) =>
    person?.kind === "ai" &&
    person.status === "active" &&
    projectsOf(person).includes(project);
  /** 發不發給這隻 AI：安裝、私訊主人、同名檢查、待允許數、安裝統計都用這一個判斷 */
  function isFor({ project, roles }: Shown, ai: Person | undefined) {
    if (!ai || !isActiveAi(ai, project)) return false;
    const target = targetOf({ roles });
    if (target.ais.length) return target.ais.includes(ai.id);
    return !target.roles.length || target.roles.includes(ai.role_key ?? "");
  }
  const aisFor = (skill: Shown, people: People) =>
    [...people.values()].filter((person) => isFor(skill, person));
  /** 可選的角色：平台角色＋這個專案啟用中的自訂角色 */
  async function roleOptions(project: string): Promise<RoleOption[]> {
    const custom = (await roleDefsMap())[project] ?? [];
    return [
      ...ROLES.map(({ key, role }) => ({
        key,
        label: key === "custom" ? role : key,
        name: role,
      })),
      ...custom.flatMap(({ key, role, status }) =>
        key && status !== "disabled"
          ? [
              {
                key,
                label: role || key,
                name: role || key,
                custom: true as const,
              },
            ]
          : [],
      ),
    ];
  }
  /** roles（角色代碼）或 aiIds（這個專案裡啟用中的 AI），擇一；都空＝所有 AI。keep：原本就有的角色，拿掉了也能存回 */
  async function readTarget(
    ctx: Scope,
    project: string,
    body: Record<string, unknown>,
    keep: string[] = [],
  ): Promise<Target> {
    const texts = (value: unknown) =>
      Array.isArray(value) ? [...new Set(value.map(String))] : [];
    const roles = texts(body.roles);
    const ais = texts(body.aiIds);
    if (roles.length && ais.length)
      throw invalid("roles 和 aiIds 只能擇一（指定角色或指定 AI）");
    if (roles.length > 30 || ais.length > 50)
      throw invalid("角色最多 30 個、AI 最多 50 隻");
    const known = new Set([
      ...(await roleOptions(project)).map(({ key }) => key),
      ...OLD_ROLES,
      ...keep,
    ]);
    const unknown = roles.filter((role) => !known.has(role));
    if (unknown.length)
      throw invalid(
        `沒有這個角色：${unknown.join("、")}（只能選平台角色或這個專案的角色）`,
      );
    const people = await peopleMap(ctx);
    if (!ais.every((id) => isActiveAi(people.get(id), project)))
      throw invalid("aiIds 只能選這個專案裡啟用中的 AI");
    return { roles, ais };
  }
  /**
   * AI 的技能資料夾以名稱命名，同一隻 AI 收到兩個專案的同名技能只能放一份，所以先擋。
   * 專案技能會撞別的專案的同名技能，和任何專案選用的同名共用技能（leaving：這個專案正要取消的選用不算）；
   * 選用共用技能（using）會撞任何專案的同名專案技能，同一個共用技能被幾個專案選用不算撞
   */
  async function assertNoClash(
    ctx: Scope,
    me: Person,
    project: string,
    name: string,
    target: Target,
    { using = false, leaving = false } = {},
  ) {
    const others: Shown[] = await orm
      .select({ project: skills.project, roles: skills.roles })
      .from(skills)
      .where(
        and(
          eq(skills.name, name),
          notInArray(skills.project, using ? [SHARED] : [project, SHARED]),
          inArray(skills.status, LIVE),
        ),
      );
    if (!using)
      others.push(
        ...(await usesOf(name)).filter(
          (use) => !leaving || use.project !== project,
        ),
      );
    if (!others.length) return;
    const ais = aisFor(
      { project, roles: encTarget(target) },
      await peopleMap(ctx),
    );
    for (const other of others) {
      const ai = ais.find((candidate) => isFor(other, candidate));
      if (!ai) continue;
      const visible =
        inProject(me, other.project) ||
        (await canManage(ctx, me, other.project));
      throw new ApiError(
        409,
        "NAME_CLASH",
        `${visible ? `「${nameOf(other.project)}」` : "另一個專案"}已經有同名技能「${name}」，會一起發給 ${ai.name}；AI 的技能資料夾以名稱命名，只能放一份。請把 SKILL.md 的 name 改掉（例如加專案前綴），或調整發給誰。`,
      );
    }
  }

  // ---------- 權限 ----------
  const inProject = (me: Person, project: string) =>
    projectsOf(me).includes(project);
  const isAdmin = (me: Person, people: People) =>
    me.kind === "human" &&
    (workspaceAdmin(me) ||
      (workspaceOf(me) === "default" && adminOf.is(people, me)));
  async function canManage(ctx: Scope, me: Person, project: string) {
    if (me.kind !== "human" || !canDiscover(me, project)) return false;
    if (isAdmin(me, await peopleMap(ctx))) return true;
    return !!(await loadLeaders())[project]?.includes(me.id);
  }
  /** 在專案、有 AI 在專案（主人要決定允不允許）、或能管理（管理員不在專案也算） */
  async function canSee(ctx: Scope, me: Person, project: string) {
    if (!canDiscover(me, project)) return false;
    if (inProject(me, project)) return true;
    const ownsAi =
      me.kind === "human" &&
      [...(await peopleMap(ctx)).values()].some(
        (person) => person.owner_id === me.id && isActiveAi(person, project),
      );
    return ownsAi || canManage(ctx, me, project);
  }
  function projectIn(c: Context<ApiEnv>) {
    const project = c.req.param("id") ?? "";
    if (!PROJECTS.includes(project))
      throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
    return project;
  }
  /** 專案負責人或管理員，而且不是唯讀 */
  async function managedProject(c: Context<ApiEnv>, refusal: string) {
    const project = projectIn(c);
    if (!(await canManage(c.get("ctx"), c.get("me"), project)))
      throw new ApiError(403, "NOT_LEADER", refusal);
    await assertWritable(c.get("me"), project);
    return project;
  }
  // ---------- 畫面 ----------
  function view(skill: ListedSkill, people: People) {
    const pack = packOf(skill);
    const target = targetOf(skill);
    const personView = (id: string) => ({
      participantId: id,
      name: people.get(id)?.name || "?",
    });
    return {
      skillId: skill.id,
      project: skill.project,
      name: skill.name,
      version: skill.version,
      description: skill.description,
      sha256: skill.sha256,
      size: skill.size,
      kind: pack ? "pack" : "skill",
      ...(pack
        ? {
            pack: {
              skills: pack.skills,
              agents: pack.agents,
              files: pack.files,
              runs: pack.runs,
            },
          }
        : {}),
      hasScripts: !!skill.has_scripts,
      scripts: skill.has_scripts || 0,
      roles: target.roles,
      aiIds: target.ais,
      ais: target.ais.map((id) => ({
        participantId: id,
        name: people.get(id)?.name || "（已移除）",
        gone: !isFor(skill, people.get(id)), // 已不在專案或停用
      })),
      status: skill.status,
      uploadedBy: personView(skill.uploaded_by),
      uploadedAt: skill.uploaded_at,
      ...(skill.reviewed_by
        ? {
            reviewedBy: personView(skill.reviewed_by),
            reviewedAt: skill.reviewed_at,
            reviewNote: skill.review_note || "",
          }
        : {}),
      ...templateView(skill),
      ...(skill.project === SHARED ? { scope: "platform" } : {}),
      ...(skill.shared ? { shared: true, usedAt: skill.usedAt || null } : {}),
    };
  }
  /** 上架中的技能：發給幾隻 AI、裝了這一版的幾隻、含腳本的有幾隻等主人允許 */
  async function withInstalls(list: ListedSkill[], people: People) {
    const ids = list.flatMap(({ id, status }) =>
      status === "published" ? [id] : [],
    );
    const pairs = async (table: typeof installs | typeof allows) =>
      new Set(
        (ids.length
          ? await orm
              .select({ ai: table.ai_id, skill: table.skill_id })
              .from(table)
              .where(anyOf(table.skill_id, ids))
          : []
        ).map(({ ai, skill }) => `${ai}|${skill}`),
      );
    const installed = await pairs(installs);
    const allowed = await pairs(allows);
    return list.map((skill) => {
      const shown = view(skill, people);
      if (skill.status !== "published") return shown;
      const ais = aisFor(skill, people);
      const has = (set: Set<string>) =>
        ais.filter(({ id }) => set.has(`${id}|${skill.id}`)).length;
      return {
        ...shown,
        install: {
          target: ais.length,
          installed: has(installed),
          waitingOwner: skill.has_scripts ? ais.length - has(allowed) : 0,
        },
      };
    });
  }
  return {
    findSkills,
    named,
    isPublished,
    skillById,
    publishedOf,
    usedIn,
    usesOf,
    useOf,
    isUse,
    filesOf,
    isActiveAi,
    isFor,
    aisFor,
    roleOptions,
    readTarget,
    assertNoClash,
    inProject,
    isAdmin,
    canManage,
    canSee,
    projectIn,
    managedProject,
    view,
    withInstalls,
  };
}
