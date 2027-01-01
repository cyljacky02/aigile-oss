// 專案的卡片範本：清單、新增、修改、回復預設、刪除。整份存成 app_settings 的一筆。修改時帶 expectedUpdatedAt，別人先改過就不收
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
} from "../api.ts";
import {
  builtinTemplate,
  findTemplate,
  hasName,
  readChecks,
  TEMPLATE_TYPES,
  withBuiltins,
  type CardTemplate,
} from "./card-template-list.ts";
import type { FlowPeople } from "../flow/flow-types.ts";

const MAX_TEMPLATES = 20;
const MAX_NAME = 40;
const MAX_PREFIX = 30;
const MAX_TEXT = 500;

interface Deps extends Pick<FlowPeople, "projectsOf" | "isManager"> {
  readJson: ReadJson;
  randId(prefix: string, length: number): string;
  nowIso(): string;
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  /** 沒封存的專案代號 */
  PROJECTS: string[];
}

const notFound = () => new ApiError(404, "NOT_FOUND", "找不到這個卡片範本");
const duplicate = () =>
  new ApiError(409, "DUPLICATE_NAME", "這個專案已有同名範本");
/** 太長的直接截掉，不是文字的當空白 */
const textOf = (value: unknown, max: number) =>
  typeof value === "string" ? value.slice(0, max) : "";
function readName(value: unknown) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > MAX_NAME)
    throw invalid("範本名稱為必填，最多 40 字");
  return name;
}
function readType(value: unknown) {
  const type = TEMPLATE_TYPES.find((item) => item === value);
  if (!type) throw invalid(`預設類型只能是 ${TEMPLATE_TYPES.join("、")}`);
  return type;
}
const indexOf = (list: CardTemplate[], id: string) => {
  const index = list.findIndex((template) => template.id === id);
  if (index < 0) throw notFound();
  return index;
};

export function cardTemplates({
  readJson,
  randId,
  nowIso,
  getJson,
  setJson,
  PROJECTS,
  projectsOf,
  isManager,
}: Deps) {
  const keyOf = (project: string) => `card_templates:${project}`;
  const load = async (project: string) =>
    withBuiltins((await getJson(keyOf(project))) as CardTemplate[] | null);
  const save = (project: string, list: CardTemplate[]) =>
    setJson(keyOf(project), list);

  function assertMember(me: Person, project: string) {
    if (!PROJECTS.includes(project))
      throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
    if (!projectsOf(me).includes(project))
      throw new ApiError(403, "PROJECT_FORBIDDEN", "你不屬於這個專案");
  }
  const projectOf = (c: Context<ApiEnv>) =>
    decodeURIComponent(c.req.param("id") ?? "");
  /** 確認能管這個專案的範本 */
  async function openToManage(c: Context<ApiEnv>) {
    const project = projectOf(c);
    const me = c.get("me");
    assertMember(me, project);
    if (!(await isManager(c.get("ctx"), me, project)))
      throw new ApiError(
        403,
        "FORBIDDEN",
        "只有管理員或這個專案的負責人可以管理卡片範本",
      );
    return project;
  }

  /** 開卡時選的範本 */
  async function resolveForCardCreate(project: string, query: string) {
    const list = await load(project);
    return { tpl: findTemplate(list, query), list };
  }
  async function bumpUsed(project: string, id: string) {
    const list = await load(project);
    const template = list.find((item) => item.id === id);
    if (!template) return;
    template.usedCount = (template.usedCount || 0) + 1;
    await save(project, list);
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/projects/:id/card-templates", async (c) => {
      const me = c.get("me");
      const project = projectOf(c);
      assertMember(me, project);
      const templates = await load(project);
      const canEdit = await isManager(c.get("ctx"), me, project);
      return c.json({ project, canEdit, templates });
    })
    .post("/api/projects/:id/card-templates", async (c) => {
      const me = c.get("me");
      const project = await openToManage(c);
      const body = await readJson(c.req.raw);
      const name = readName(body.name);
      const type = readType(body.type ?? "工作");
      const titlePrefix = textOf(body.titlePrefix, MAX_PREFIX);
      const reason = textOf(body.reason, MAX_TEXT);
      const criteria = textOf(body.criteria, MAX_TEXT);
      const checks = readChecks(body.checks);
      const templates = await load(project);
      if (templates.length >= MAX_TEMPLATES)
        throw invalid("每個專案最多 20 個卡片範本");
      if (templates.some((item) => hasName(item, name))) throw duplicate();
      const template: CardTemplate = {
        id: randId("tpl", 10),
        builtin: false,
        name,
        type,
        titlePrefix,
        reason,
        criteria,
        enabled: true,
        usedCount: 0,
        createdBy: me.id,
        createdByName: me.name,
        createdAt: nowIso(),
        checks,
      };
      templates.push(template);
      await save(project, templates);
      return c.json({ template, templates }, 201);
    })
    .patch("/api/projects/:id/card-templates/:template", async (c) => {
      const project = await openToManage(c);
      const body = await readJson(c.req.raw);
      const templates = await load(project);
      const index = indexOf(templates, c.req.param("template"));
      const template = { ...templates[index] };
      const { expectedUpdatedAt: seen } = body;
      if (seen !== undefined && seen !== (template.updatedAt ?? null))
        throw new ApiError(409, "TEMPLATE_CHANGED", "範本已變更，請重新讀取");
      if (body.name !== undefined) {
        const name = readName(body.name);
        if (templates.some((item, i) => i !== index && hasName(item, name)))
          throw duplicate();
        template.name = name;
      }
      if (body.type !== undefined) template.type = readType(body.type);
      if (body.titlePrefix !== undefined)
        template.titlePrefix = textOf(body.titlePrefix, MAX_PREFIX);
      if (body.reason !== undefined)
        template.reason = textOf(body.reason, MAX_TEXT);
      if (body.criteria !== undefined)
        template.criteria = textOf(body.criteria, MAX_TEXT);
      if (body.enabled !== undefined) template.enabled = !!body.enabled;
      if (body.checks !== undefined) template.checks = readChecks(body.checks);
      template.updatedAt = nowIso();
      templates[index] = template;
      await save(project, templates);
      return c.json({ template, templates });
    })
    // 用過幾次留著；不檢查有沒有同名的
    .post("/api/projects/:id/card-templates/:template/restore", async (c) => {
      const project = await openToManage(c);
      const original = builtinTemplate(c.req.param("template"));
      if (!original) throw invalid("只有內建範本可以回復預設");
      const templates = await load(project);
      const index = indexOf(templates, original.id); // 內建的一定在清單裡
      const { usedCount } = templates[index];
      const template = {
        ...original,
        usedCount: usedCount || 0,
        updatedAt: nowIso(),
      };
      templates[index] = template;
      await save(project, templates);
      return c.json({ template, templates });
    })
    .delete("/api/projects/:id/card-templates/:template", async (c) => {
      const project = await openToManage(c);
      const templates = await load(project);
      const index = indexOf(templates, c.req.param("template"));
      const { builtin, enabled } = templates[index];
      if (builtin)
        throw new ApiError(
          409,
          "BUILTIN_TEMPLATE",
          "內建範本不能刪除，可以停用或修改內容",
        );
      if (enabled !== false)
        throw new ApiError(409, "TEMPLATE_ENABLED", "請先停用這個範本再刪除");
      templates.splice(index, 1);
      await save(project, templates);
      return c.json({ ok: true, templates });
    });

  return { routes, resolveForCardCreate, bumpUsed };
}
