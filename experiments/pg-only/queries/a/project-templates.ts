// 工作區的專案範本：建專案時套用的可見度和看板欄位
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type ReadJson,
  type RequestScope,
  type Row,
  type Viewer,
} from "../../../../src/api.ts";
import { readColumns } from "../../../../src/project-board.js";

const VISIBILITIES = ["open", "review", "private"] as const;
export type Visibility = (typeof VISIBILITIES)[number];
export function readVisibility(value: unknown): Visibility {
  const visibility = VISIBILITIES.find((item) => item === value);
  if (!visibility) throw invalid("可見度須為 open、review 或 private");
  return visibility;
}

type TemplateRow = Row<
  "project_templates",
  "id" | "name" | "visibility" | "statuses_json"
>;

interface Deps {
  db: Db;
  readJson: ReadJson;
  requireHuman(me: Viewer): void;
  requireAdmin(ctx: RequestScope, me: Viewer, what: string): Promise<void>;
  canManage(me: Viewer): boolean;
  workspaceOf(me: Viewer): string;
  randId(prefix: string): string;
  nowIso(): string;
}

const PATH = "/api/workspace/project-templates";
const ACTIVE = "workspace_id = $1 AND retired_at IS NULL";
const COLUMNS = "id, name, visibility, statuses_json";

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
  db,
  readJson,
  requireHuman,
  requireAdmin,
  canManage,
  workspaceOf,
  randId,
  nowIso,
}: Deps) {
  async function find(workspace: string, id: string) {
    const row = await db.get<TemplateRow>(
      `SELECT ${COLUMNS} FROM project_templates WHERE ${ACTIVE} AND id = $2`,
      workspace,
      id,
    );
    if (!row) throw new ApiError(404, "NOT_FOUND", "找不到可用的專案範本");
    return row;
  }
  /** 只在內容還是 row 的時候才改；同時有人改過就 409 */
  async function update(
    workspace: string,
    row: TemplateRow,
    set: "name = $6, visibility = $7, statuses_json = $8" | "retired_at = $6",
    values: string[],
  ) {
    const { changes } = await db.run(
      `UPDATE project_templates SET ${set}
      WHERE ${ACTIVE} AND id = $2 AND name = $3 AND visibility = $4 AND statuses_json = $5`,
      workspace,
      row.id,
      row.name,
      row.visibility,
      row.statuses_json,
      ...values,
    );
    if (!changes) throw changed();
  }

  return new Hono<ApiEnv>()
    .get(PATH, async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const rows = await db.all<TemplateRow>(
        `SELECT ${COLUMNS} FROM project_templates WHERE ${ACTIVE} ORDER BY name, id`,
        workspaceOf(me),
      );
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
      await db.run(
        "INSERT INTO project_templates (id, workspace_id, name, visibility, statuses_json) VALUES ($1, $2, $3, $4, $5)",
        id,
        workspaceOf(me),
        spec.name,
        spec.visibility,
        JSON.stringify(spec.statuses),
      );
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
      await update(
        workspace,
        row,
        "name = $6, visibility = $7, statuses_json = $8",
        [next.name, next.visibility, JSON.stringify(next.statuses)],
      );
      return c.json({ id: row.id, ...next });
    })
    .delete(`${PATH}/:id`, async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "管理專案範本");
      const workspace = workspaceOf(me);
      const row = await find(workspace, c.req.param("id"));
      checkOriginal(row, (await readJson(c.req.raw)).expected);
      await update(workspace, row, "retired_at = $6", [nowIso()]);
      return c.json({ ok: true });
    });
}
