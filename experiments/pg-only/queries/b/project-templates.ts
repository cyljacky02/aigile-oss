// 工作區的專案範本：建專案時套用的可見度和看板欄位
import { and, asc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "../../../../src/api.ts";
import { readColumns } from "../../../../src/project-board.js";
import { project_templates } from "../../drizzle/schema.ts";
import type { Orm } from "./orm.ts";

const VISIBILITIES = ["open", "review", "private"] as const;
export type Visibility = (typeof VISIBILITIES)[number];
export function readVisibility(value: unknown): Visibility {
  const visibility = VISIBILITIES.find((item) => item === value);
  if (!visibility) throw invalid("可見度須為 open、review 或 private");
  return visibility;
}

const COLUMNS = {
  id: project_templates.id,
  name: project_templates.name,
  visibility: project_templates.visibility,
  statuses_json: project_templates.statuses_json,
};
type TemplateRow = Pick<
  typeof project_templates.$inferSelect,
  keyof typeof COLUMNS
>;

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  requireHuman(me: Viewer): void;
  requireAdmin(ctx: RequestScope, me: Viewer, what: string): Promise<void>;
  canManage(me: Viewer): boolean;
  workspaceOf(me: Viewer): string;
  randId(prefix: string): string;
  nowIso(): string;
}

const PATH = "/api/workspace/project-templates";
const active = (workspace: string) =>
  and(
    eq(project_templates.workspace_id, workspace),
    isNull(project_templates.retired_at),
  );

const view = ({ id, name, visibility, statuses_json }: TemplateRow) => ({
  id,
  name,
  visibility,
  statuses: JSON.parse(statuses_json) as unknown,
});
const changed = () =>
  new ApiError(409, "TEMPLATE_CHANGED", "範本已變更，請重新讀取");

function readSpec(body: unknown) {
  const input: Record<string, unknown> = Object(body);
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || [...name].length > 30 || /[\r\n]/.test(name))
    throw invalid("範本名稱須為 1～30 字，不可換行");
  return {
    name,
    visibility: readVisibility(input.visibility),
    statuses: readColumns(input.statuses, invalid),
  };
}

/** 送來的原內容要跟資料庫一樣，不然就是別人先改過了 */
function checkOriginal(row: TemplateRow, expected: unknown) {
  const spec = readSpec(expected);
  if (
    spec.name !== row.name ||
    spec.visibility !== row.visibility ||
    JSON.stringify(spec.statuses) !== row.statuses_json
  )
    throw changed();
}

export function projectTemplates({
  orm,
  readJson,
  requireHuman,
  requireAdmin,
  canManage,
  workspaceOf,
  randId,
  nowIso,
}: Deps) {
  async function find(workspace: string, id: string) {
    const [row] = await orm
      .select(COLUMNS)
      .from(project_templates)
      .where(and(active(workspace), eq(project_templates.id, id)));
    if (!row) throw new ApiError(404, "NOT_FOUND", "找不到可用的專案範本");
    return row;
  }
  /** 只在內容還是 row 的時候才改；同時有人改過就 409 */
  async function update(
    workspace: string,
    row: TemplateRow,
    set: Partial<typeof project_templates.$inferInsert>,
  ) {
    const rows = await orm
      .update(project_templates)
      .set(set)
      .where(
        and(
          active(workspace),
          eq(project_templates.id, row.id),
          eq(project_templates.name, row.name),
          eq(project_templates.visibility, row.visibility),
          eq(project_templates.statuses_json, row.statuses_json),
        ),
      )
      .returning({ id: project_templates.id });
    if (!rows.length) throw changed();
  }

  return new Hono<ApiEnv>()
    .get(PATH, async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const rows = await orm
        .select(COLUMNS)
        .from(project_templates)
        .where(active(workspaceOf(me)))
        .orderBy(asc(project_templates.name), asc(project_templates.id));
      return c.json({ items: rows.map(view), canManage: canManage(me) });
    })
    .get(`${PATH}/:id`, async (c) => {
      const me = c.get("me");
      requireHuman(me);
      return c.json(view(await find(workspaceOf(me), c.req.param("id"))));
    })
    .post(PATH, async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "管理專案範本");
      const spec = readSpec(await readJson(c.req.raw));
      const id = randId("pt");
      await orm.insert(project_templates).values({
        id,
        workspace_id: workspaceOf(me),
        name: spec.name,
        visibility: spec.visibility,
        statuses_json: JSON.stringify(spec.statuses),
      });
      return c.json({ id, ...spec }, 201);
    })
    .put(`${PATH}/:id`, async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "管理專案範本");
      const workspace = workspaceOf(me);
      const body = await readJson(c.req.raw);
      const row = await find(workspace, c.req.param("id"));
      const next = readSpec(body);
      checkOriginal(row, body.expected);
      await update(workspace, row, {
        name: next.name,
        visibility: next.visibility,
        statuses_json: JSON.stringify(next.statuses),
      });
      return c.json({ id: row.id, ...next });
    })
    .delete(`${PATH}/:id`, async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "管理專案範本");
      const workspace = workspaceOf(me);
      const row = await find(workspace, c.req.param("id"));
      checkOriginal(row, (await readJson(c.req.raw)).expected);
      await update(workspace, row, { retired_at: nowIso() });
      return c.json({ ok: true });
    });
}
