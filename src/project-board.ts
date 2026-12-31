// 專案的看板欄位。欄位只管顯示；流程看的是卡片狀態（類別），一個類別可以有好幾欄。
// The source feature is from cyljacky02/aigile-oss v1.1.0, MIT.
import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type ReadJson,
  type RequestScope,
  type Statement,
  type Viewer,
} from "./api.ts";
import * as cardState from "./card-state.js";
import { anyOf, asStatement, type Orm } from "./db/client.ts";
import {
  cards,
  project_events,
  project_statuses as statuses,
  projects,
  type BoardColumn,
} from "./db/schema.ts";

type Category = BoardColumn["category"];
type Card = typeof cards.$inferSelect;
type Column = typeof statuses.$inferSelect;
/** 決定卡片畫在哪一欄要看的 */
type Placed = Pick<Card, "seq" | "project" | "status" | "status_id">;

const CATEGORIES: Category[] = [
  "待整理",
  "待處理",
  "進行中",
  "受阻",
  "待確認",
  "已完成",
];
const REQUIRED: Category[] = ["待處理", "進行中", "已完成"];
const COLORS = [
  "gray",
  "indigo",
  "blue",
  "green",
  "amber",
  "orange",
  "red",
  "violet",
];
const DEFAULT_COLORS: Record<Category, string> = {
  待整理: "gray",
  待處理: "indigo",
  進行中: "blue",
  受阻: "red",
  待確認: "amber",
  已完成: "green",
};
const LIMITS = { name: 20, min: 3, max: 12 };
export const defaultColumns: BoardColumn[] = CATEGORIES.map((category) => ({
  name: category,
  category,
  color: DEFAULT_COLORS[category],
}));

function readColumn(raw: unknown): BoardColumn {
  const input: Record<string, unknown> =
    typeof raw === "object" && raw ? { ...raw } : {};
  const category = CATEGORIES.find((item) => item === input.category);
  if (!category) throw invalid("請選擇有效的看板類別");
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || [...name].length > LIMITS.name || /[\r\n]/.test(name))
    throw invalid("欄位名稱須為 1～20 字，不可換行");
  if (name !== category && CATEGORIES.some((item) => item === name))
    throw invalid("欄位名稱不能使用其他系統類別的名稱");
  const color = COLORS.find(
    (item) => item === (input.color ?? DEFAULT_COLORS[category]),
  );
  if (!color) throw invalid("請選擇有效的看板顏色");
  return { name, category, color };
}
/** 整個看板的欄位；建立專案和專案範本也用這個檢查 */
export function readColumns(raw: unknown): BoardColumn[] {
  if (!Array.isArray(raw) || raw.length < LIMITS.min || raw.length > LIMITS.max)
    throw invalid("看板需有 3～12 個欄位");
  const columns = raw.map(readColumn);
  if (new Set(columns.map(({ name }) => name)).size !== columns.length)
    throw invalid("看板欄位名稱不可重複");
  if (
    REQUIRED.some((need) => !columns.some(({ category }) => category === need))
  )
    throw invalid("看板需保留待處理、進行中及已完成類別");
  return columns;
}
/** 已經有的欄位不動。建立專案時跟其他寫入同一批 */
export const insertColumns = (
  orm: Orm,
  project: string,
  columns: BoardColumn[],
): Statement[] => [
  asStatement(
    orm
      .insert(statuses)
      .values(
        columns.map(({ name, category, color }, position) => ({
          project,
          name,
          category,
          position,
          color,
        })),
      )
      .onConflictDoNothing({ target: [statuses.project, statuses.name] }),
  ),
];

const isDefault = (columns: Column[]) =>
  columns.length === defaultColumns.length &&
  defaultColumns.every(
    ({ name, category, color }, i) =>
      columns[i].name === name &&
      columns[i].category === category &&
      columns[i].color === color,
  );
/** 類別的第一欄也放沒選欄位的卡 */
const firstOf = (columns: Column[], category: string) =>
  columns.find((column) => column.category === category);
const columnFor = (card: Placed, columns: Column[]) =>
  columns.find(
    ({ id, category }) => id === card.status_id && category === card.status,
  ) ?? firstOf(columns, card.status);
function find(columns: Column[], id: unknown) {
  const column = columns.find((item) => item.id === Number(id));
  if (!column) throw new ApiError(404, "NOT_FOUND", "找不到這個看板欄位");
  return column;
}
const conflict = () =>
  new ApiError(409, "CONFLICT", "看板剛被更新，請重新載入後再試");

interface Deps {
  orm: Orm;
  /** 只給 card-state.js 組好的 SQL 用：卡片狀態的寫入都從那裡來 */
  db: Db;
  readJson: ReadJson;
  nowIso(): string;
  /** manage：要能管理這個專案 */
  projectAccess(
    ctx: RequestScope,
    me: Viewer,
    project: string,
    manage?: boolean,
  ): Promise<Pick<typeof projects.$inferSelect, "id" | "archived">>;
  canManageProject(me: Viewer, project: string): boolean;
}

export function projectBoard({
  orm,
  db,
  readJson,
  nowIso,
  projectAccess,
  canManageProject,
}: Deps) {
  const columnsIn = (ids: string[]) =>
    orm
      .select()
      .from(statuses)
      .where(anyOf(statuses.project, ids))
      .orderBy(asc(statuses.position), asc(statuses.id));
  /** 還沒有欄位的專案，第一次讀的時候補上預設的 */
  async function columnsOf(project: string) {
    const columns = await columnsIn([project]);
    if (columns.length) return columns;
    await db.batch(insertColumns(orm, project, defaultColumns));
    return columnsIn([project]);
  }
  async function view(project: string) {
    const columns = await columnsOf(project);
    return {
      items: columns.map(({ id, name, category, position, color }) => ({
        id,
        name,
        category,
        position,
        color,
      })),
      defaultLayout: isDefault(columns),
      categories: CATEGORIES,
      required: REQUIRED,
      colors: COLORS,
      limits: LIMITS,
    };
  }
  /** 鎖住專案這一列到請求結束，之後讀到的欄位和卡片不會再變 */
  const lock = (project: string) =>
    orm
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, project))
      .for("update");
  async function editBoard(c: Context<ApiEnv>) {
    const project = await projectAccess(
      c.get("ctx"),
      c.get("me"),
      c.req.param("id") ?? "",
      true,
    );
    if (project.archived)
      throw new ApiError(409, "PROJECT_ARCHIVED", "專案已封存");
    await lock(project.id);
    return { project: project.id, columns: await columnsOf(project.id) };
  }
  const isColumn = (project: string, id: number) =>
    and(eq(statuses.project, project), eq(statuses.id, id));
  /** 畫在這一欄的卡 */
  const cardsIn = async (
    columns: Column[],
    { id, project, category }: Column,
  ) =>
    (
      await orm
        .select({ seq: cards.seq })
        .from(cards)
        .where(
          and(
            eq(cards.project, project),
            eq(cards.status, category),
            or(
              eq(cards.status_id, id),
              firstOf(columns, category)?.id === id
                ? isNull(cards.status_id)
                : undefined,
            ),
          ),
        )
    ).map(({ seq }) => seq);
  /** 檢查都過了、寫入之前：看板加一版。專案封存與否是快取，這裡以資料庫的為準 */
  async function startEdit(project: string) {
    const [open] = await orm
      .update(projects)
      .set({ board_revision: sql`${projects.board_revision} + 1` })
      .where(and(eq(projects.id, project), eq(projects.archived, 0)))
      .returning({ id: projects.id });
    if (!open) throw conflict();
  }
  /** 改完之後：記一筆，回傳新的看板 */
  async function finishEdit(c: Context<ApiEnv>, project: string, text: string) {
    await orm.insert(project_events).values({
      project_id: project,
      at: nowIso(),
      actor_id: c.get("me").id,
      text,
    });
    return view(project);
  }

  const BOARD = "/api/projects/:id/statuses";
  const routes = new Hono<ApiEnv>()
    .get(BOARD, async (c) => {
      const me = c.get("me");
      const project = await projectAccess(c.get("ctx"), me, c.req.param("id"));
      return c.json({
        ...(await view(project.id)),
        canManage: !project.archived && canManageProject(me, project.id),
      });
    })
    .post(BOARD, async (c) => {
      const { project, columns } = await editBoard(c);
      const column = readColumn(await readJson(c.req.raw));
      readColumns([...columns, column]);
      const position =
        Math.max(-1, ...columns.map((item) => item.position)) + 1;
      await startEdit(project);
      await orm.insert(statuses).values({ ...column, project, position });
      return c.json(
        await finishEdit(c, project, `新增看板欄位「${column.name}」`),
        201,
      );
    })
    .patch(`${BOARD}/:sid`, async (c) => {
      const { project, columns } = await editBoard(c);
      const old = find(columns, c.req.param("sid"));
      const body = await readJson(c.req.raw);
      const column = readColumn({ ...old, ...body });
      readColumns(columns.map((item) => (item === old ? column : item)));
      if (
        column.category !== old.category &&
        (await cardsIn(columns, old)).length
      )
        throw new ApiError(409, "STATUS_NOT_EMPTY", "有卡片的欄位不能改類別");
      await startEdit(project);
      await orm.update(statuses).set(column).where(isColumn(project, old.id));
      return c.json(
        await finishEdit(c, project, `更新看板欄位「${old.name}」`),
      );
    })
    .put(`${BOARD}/order`, async (c) => {
      const { project, columns } = await editBoard(c);
      const { ids } = await readJson(c.req.raw);
      const left = new Set(columns.map(({ id }) => id));
      if (
        !Array.isArray(ids) ||
        ids.length !== left.size ||
        !ids.every((id) => left.delete(Number(id)))
      )
        throw invalid("ids 須包含專案所有欄位，每個一次");
      await startEdit(project);
      for (const [position, id] of ids.entries())
        await orm
          .update(statuses)
          .set({ position })
          .where(isColumn(project, Number(id)));
      return c.json(await finishEdit(c, project, "調整看板欄位順序"));
    })
    .delete(`${BOARD}/:sid`, async (c) => {
      const { project, columns } = await editBoard(c);
      const old = find(columns, c.req.param("sid"));
      const { moveTo } = await readJson(c.req.raw);
      const remaining = columns.filter((item) => item !== old);
      if (
        REQUIRED.some((category) => category === old.category) &&
        !firstOf(remaining, old.category)
      )
        throw new ApiError(
          409,
          "LAST_REQUIRED",
          "該類別至少需保留一個看板欄位",
        );
      readColumns(remaining);
      const target = moveTo == null ? null : find(remaining, moveTo);
      if (target && target.category !== old.category)
        throw invalid("目的欄位須為同一類別");
      const moving = await cardsIn(columns, old);
      if (moving.length && !target)
        throw new ApiError(409, "STATUS_NOT_EMPTY", "請先移走此欄位的卡片");
      await startEdit(project);
      if (moving.length && target)
        await moveCards(target.id, ["seq = ANY(?)", [moving]], true);
      await orm.delete(statuses).where(isColumn(project, old.id));
      return c.json({
        ...(await finishEdit(c, project, `移除看板欄位「${old.name}」`)),
        moved: moving.length,
      });
    });

  /** keepOrder：順序照舊；不然放到那一欄最上面 */
  async function moveCards(
    column: number,
    where: Statement,
    keepOrder: boolean,
  ) {
    const [text, args] = cardState.moveColumn(column, nowIso(), where, {
      keepOrder,
    });
    return (await db.run(text, ...args)).changes;
  }

  // ---------- 卡片用 ----------
  async function boardsOf(list: Placed[]) {
    const boards = new Map<string, Column[]>(
      list.map(({ project }) => [project, []]),
    );
    if (boards.size)
      for (const column of await columnsIn([...boards.keys()]))
        boards.get(column.project)?.push(column);
    return (project: string) => boards.get(project) ?? [];
  }
  /** 卡片畫在哪一欄（同一欄同一個值）。預設版面沒有「待整理」欄，併在待處理 */
  async function columnKeys(list: Placed[]) {
    const boardOf = await boardsOf(list);
    return new Map(
      list.map((card) => {
        const columns = boardOf(card.project);
        const column = isDefault(columns) ? null : columnFor(card, columns);
        const status = card.status === "待整理" ? "待處理" : card.status;
        return [
          card.seq,
          JSON.stringify([card.project, column ? column.id : status]),
        ];
      }),
    );
  }
  /** 回應裡的欄位 id 和名稱 */
  async function cardFields(list: Placed[]) {
    const boardOf = await boardsOf(list);
    return new Map(
      list.map((card) => {
        const column = columnFor(card, boardOf(card.project));
        return [
          card.seq,
          {
            statusId: column?.id ?? null,
            statusName: column?.name ?? card.status,
          },
        ];
      }),
    );
  }
  /** 把卡片搬到同類別的另一欄 */
  async function move(card: Card, statusId: number) {
    await lock(card.project);
    const columns = await columnsIn([card.project]);
    const column = columns.find(({ id }) => id === statusId);
    if (column?.category !== card.status)
      throw invalid("只能選擇同專案、同類別的看板欄位");
    const moved = await moveCards(
      column.id,
      ["seq = ? AND version = ?", [card.seq, card.version]],
      columnFor(card, columns) === column,
    );
    if (!moved) throw conflict();
    return { statusId: column.id, statusName: column.name };
  }
  return { routes, cardFields, columnKeys, move };
}
