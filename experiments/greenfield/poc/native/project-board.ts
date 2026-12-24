import type { Db, Queries, Row } from "./db.ts";

export type Column = Row<
  "project_statuses",
  "id" | "project" | "name" | "category" | "position" | "color"
>;
type Layout = Pick<Column, "name" | "category" | "color">;
/** The cards that a board column shows. The first column of a category also shows cards without a column */
export interface Shown {
  project: string;
  category: string;
  id: number;
  isDefault: boolean;
}

const COLUMNS =
  "SELECT id, project, name, category, position, color FROM project_statuses";
const SHOWN = `project = $1 AND status = $2 AND (status_id = $3 OR ($4 AND status_id IS NULL))`;
const shown = (of: Shown) => [of.project, of.category, of.id, of.isDefault];

export const projectBoard = (db: Db) => ({
  columns: (projects: string[]) =>
    db.all<Column>(
      `${COLUMNS} WHERE project = ANY($1) ORDER BY position, id`,
      projects,
    ),
  column: (project: string, id: number) =>
    db.get<Column>(`${COLUMNS} WHERE project = $1 AND id = $2`, project, id),
  addDefaults: (project: string, columns: Layout[]) =>
    db.transaction(async (db) => {
      for (const [position, { name, category, color }] of columns.entries())
        await db.run(
          `INSERT INTO project_statuses (project, name, category, position, color)
          VALUES ($1, $2, $3, $4, $5) ON CONFLICT (project, name) DO NOTHING`,
          project,
          name,
          category,
          position,
          color,
        );
    }),
  revision: (project: string) =>
    db.get<Row<"projects", "board_revision">>(
      "SELECT board_revision FROM projects WHERE id = $1",
      project,
    ),
  countShown: async (of: Shown) =>
    (await db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM cards WHERE ${SHOWN}`,
      ...shown(of),
    ))!.n,

  /** Runs change() when nobody edited the board since `revision`; false otherwise. The project row makes editors take turns */
  edit: (
    { project, revision }: { project: string; revision: number },
    event: Pick<Row<"project_events">, "at" | "actor_id" | "text">,
    change: (board: ReturnType<typeof changes>) => Promise<boolean | void>,
  ) =>
    db.transaction(async (db) => {
      const current = await db.run(
        `UPDATE projects SET board_revision = board_revision + 1
        WHERE id = $1 AND archived = 0 AND board_revision = $2`,
        project,
        revision,
      );
      if (!current || (await change(changes(db, project))) === false)
        return false;
      await db.run(
        "INSERT INTO project_events (project_id, at, actor_id, text) VALUES ($1, $2, $3, $4)",
        project,
        event.at,
        event.actor_id,
        event.text,
      );
      return true;
    }),
  moveCard: (
    card: Pick<Row<"cards">, "seq" | "version" | "project">,
    columnId: number,
    at: string,
  ) =>
    db.transaction(async (db) => {
      await db.run(
        "SELECT 1 FROM projects WHERE id = $1 FOR UPDATE",
        card.project,
      );
      return db.run(
        `UPDATE cards SET status_id = $1, updated_at = $2, version = version + 1
        WHERE seq = $3 AND version = $4 AND EXISTS (
          SELECT 1 FROM project_statuses s WHERE s.id = $1 AND s.project = cards.project AND s.category = cards.status)`,
        columnId,
        at,
        card.seq,
        card.version,
      );
    }),
});

const changes = (db: Queries, project: string) => ({
  add: ({ name, category, color }: Layout, position: number) =>
    db.run(
      `INSERT INTO project_statuses (project, name, category, position, color)
      VALUES ($1, $2, $3, $4, $5)`,
      project,
      name,
      category,
      position,
      color,
    ),
  update: (id: number, { name, category, color }: Layout) =>
    db.run(
      `UPDATE project_statuses SET name = $1, category = $2, color = $3
      WHERE project = $4 AND id = $5`,
      name,
      category,
      color,
      project,
      id,
    ),
  async order(ids: number[]) {
    for (const [position, id] of ids.entries())
      await db.run(
        "UPDATE project_statuses SET position = $1 WHERE project = $2 AND id = $3",
        position,
        project,
        id,
      );
  },
  moveCards: (from: Shown, to: number, at: string) =>
    db.run(
      `UPDATE cards SET status_id = $5, updated_at = $6, version = version + 1 WHERE ${SHOWN}`,
      ...shown(from),
      to,
      at,
    ),
  /** false when cards appeared in the column in the meantime */
  async remove(of: Shown) {
    const left = await db.get(
      `SELECT 1 FROM cards WHERE ${SHOWN} LIMIT 1`,
      ...shown(of),
    );
    if (left) return false;
    await db.run(
      "DELETE FROM project_statuses WHERE project = $1 AND id = $2",
      project,
      of.id,
    );
  },
});
