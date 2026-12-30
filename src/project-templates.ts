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
} from "./api.ts";
import type { Orm } from "./db/client.ts";
import {
  project_templates as templates,
  VISIBILITIES,
  type BoardColumn,
} from "./db/schema.ts";
import { readColumns } from "./project-board.js";

export type Visibility = (typeof VISIBILITIES)[number];
export function readVisibility(value: unknown): Visibility {
  const visibility = VISIBILITIES.find((item) => item === value);
  if (!visibility) throw invalid("可見度須為 open、review 或 private");
  return visibility;
}

const COLUMNS = {
  id: templates.id,
  name: templates.name,
  visibility: templates.visibility,
  statuses: templates.statuses_json,
};
type Template = Pick<
  typeof templates.$inferSelect,
  "id" | "name" | "visibility"
> & { statuses: BoardColumn[] };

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
const activeIn = (workspace: string) =>
  and(eq(templates.workspace_id, workspace), isNull(templates.retired_at));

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
    statuses: readColumns(input.statuses, invalid) satisfies BoardColumn[],
  };
}

/** 送來的原內容要跟資料庫一樣，不然就是別人先改過了 */
function checkOriginal(row: Template, expected: unknown) {
  const spec = readSpec(expected);
  if (
    spec.name !== row.name ||
    spec.visibility !== row.visibility ||
    JSON.stringify(spec.statuses) !== JSON.stringify(row.statuses)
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
  async function find(workspace: string, id: string): Promise<Template> {
    const [row] = await orm
      .select(COLUMNS)
      .from(templates)
      .where(and(activeIn(workspace), eq(templates.id, id)));
    if (!row) throw new ApiError(404, "NOT_FOUND", "找不到可用的專案範本");
    return row;
  }
  /** 只在內容還是 row 的時候才改；同時有人改過就 409 */
  async function update(
    workspace: string,
    row: Template,
    values: Partial<typeof templates.$inferInsert>,
  ) {
    const { rowCount } = await orm
      .update(templates)
      .set(values)
      .where(
        and(
          activeIn(workspace),
          eq(templates.id, row.id),
          eq(templates.name, row.name),
          eq(templates.visibility, row.visibility),
          eq(templates.statuses_json, row.statuses),
        ),
      );
    if (!rowCount) throw changed();
  }

  return new Hono<ApiEnv>()
    .get(PATH, async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const items = await orm
        .select(COLUMNS)
        .from(templates)
        .where(activeIn(workspaceOf(me)))
        .orderBy(asc(templates.name), asc(templates.id));
      return c.json({ items, canManage: canManage(me) });
    })
    .get(`${PATH}/:id`, async (c) => {
      const me = c.get("me");
      requireHuman(me);
      return c.json(await find(workspaceOf(me), c.req.param("id")));
    })
    .post(PATH, async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "管理專案範本");
      const spec = readSpec(await readJson(c.req.raw));
      const id = randId("pt");
      await orm.insert(templates).values({
        id,
        workspace_id: workspaceOf(me),
        name: spec.name,
        visibility: spec.visibility,
        statuses_json: spec.statuses,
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
        statuses_json: next.statuses,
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
