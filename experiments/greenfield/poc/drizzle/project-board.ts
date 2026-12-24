import {
  and,
  asc,
  count,
  eq,
  exists,
  inArray,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import {
  cards,
  project_events,
  project_statuses,
  projects,
} from "../../schema.ts";
import type { Db, Queries } from "./db.ts";

export type Column = typeof project_statuses.$inferSelect;
type Layout = Pick<Column, "name" | "category" | "color">;
/** The cards that a board column shows. The first column of a category also shows cards without a column */
export interface Shown {
  project: string;
  category: string;
  id: number;
  isDefault: boolean;
}

const shown = (of: Shown) =>
  and(
    eq(cards.project, of.project),
    eq(cards.status, of.category),
    or(
      eq(cards.status_id, of.id),
      of.isDefault ? isNull(cards.status_id) : undefined,
    ),
  );
const isColumn = (project: string, id: number) =>
  and(eq(project_statuses.project, project), eq(project_statuses.id, id));

export const projectBoard = (db: Db) => ({
  columns: (ids: string[]) =>
    db
      .select()
      .from(project_statuses)
      .where(inArray(project_statuses.project, ids))
      .orderBy(asc(project_statuses.position), asc(project_statuses.id)),
  async column(project: string, id: number) {
    const [row] = await db
      .select()
      .from(project_statuses)
      .where(isColumn(project, id));
    return row ?? null;
  },
  addDefaults: (project: string, columns: Layout[]) =>
    db
      .insert(project_statuses)
      .values(
        columns.map((column, position) => ({ ...column, project, position })),
      )
      .onConflictDoNothing({
        target: [project_statuses.project, project_statuses.name],
      }),
  async revision(project: string) {
    const [row] = await db
      .select({ board_revision: projects.board_revision })
      .from(projects)
      .where(eq(projects.id, project));
    return row ?? null;
  },
  async countShown(of: Shown) {
    const [{ n }] = await db
      .select({ n: count() })
      .from(cards)
      .where(shown(of));
    return n;
  },

  /** Runs change() when nobody edited the board since `revision`; false otherwise. The project row makes editors take turns */
  edit: (
    { project, revision }: { project: string; revision: number },
    event: Pick<typeof project_events.$inferSelect, "at" | "actor_id" | "text">,
    change: (board: ReturnType<typeof changes>) => Promise<boolean | void>,
  ) =>
    db.transaction(async (db) => {
      const [current] = await db
        .update(projects)
        .set({ board_revision: sql`${projects.board_revision} + 1` })
        .where(
          and(
            eq(projects.id, project),
            eq(projects.archived, 0),
            eq(projects.board_revision, revision),
          ),
        )
        .returning({ id: projects.id });
      if (!current || (await change(changes(db, project))) === false)
        return false;
      await db.insert(project_events).values({ ...event, project_id: project });
      return true;
    }),
  moveCard: (
    card: Pick<typeof cards.$inferSelect, "seq" | "version" | "project">,
    columnId: number,
    at: string,
  ) =>
    db.transaction(async (db) => {
      await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, card.project))
        .for("update");
      const moved = await db
        .update(cards)
        .set({
          status_id: columnId,
          updated_at: at,
          version: sql`${cards.version} + 1`,
        })
        .where(
          and(
            eq(cards.seq, card.seq),
            eq(cards.version, card.version),
            exists(
              db
                .select({ id: project_statuses.id })
                .from(project_statuses)
                .where(
                  and(
                    eq(project_statuses.id, columnId),
                    eq(project_statuses.project, cards.project),
                    eq(project_statuses.category, cards.status),
                  ),
                ),
            ),
          ),
        )
        .returning({ seq: cards.seq });
      return moved.length;
    }),
});

const changes = (db: Queries, project: string) => ({
  async add(column: Layout, position: number) {
    await db.insert(project_statuses).values({ ...column, project, position });
  },
  async update(id: number, { name, category, color }: Layout) {
    await db
      .update(project_statuses)
      .set({ name, category, color })
      .where(isColumn(project, id));
  },
  async order(ids: number[]) {
    for (const [position, id] of ids.entries())
      await db
        .update(project_statuses)
        .set({ position })
        .where(isColumn(project, id));
  },
  async moveCards(from: Shown, to: number, at: string) {
    await db
      .update(cards)
      .set({
        status_id: to,
        updated_at: at,
        version: sql`${cards.version} + 1`,
      })
      .where(shown(from));
  },
  /** false when cards appeared in the column in the meantime */
  async remove(of: Shown) {
    if (await db.$count(cards, shown(of))) return false;
    await db.delete(project_statuses).where(isColumn(project, of.id));
  },
});
