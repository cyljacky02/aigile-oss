import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  batch_versions,
  batches,
  card_exceptions,
  card_log,
  cards,
  review_change_sets,
} from "../../schema.ts";
import type { Db } from "./db.ts";

export type Batch = typeof batches.$inferSelect;
export type NewException = typeof card_exceptions.$inferInsert;

const newestFirst = [desc(batches.updated_at), desc(batches.id)];

export const releaseBatches = (db: Db) => ({
  exceptions: (cardSeq: number) =>
    db
      .select()
      .from(card_exceptions)
      .where(eq(card_exceptions.card_seq, cardSeq))
      .orderBy(desc(card_exceptions.seq)),
  async byId(id: string) {
    const [row] = await db.select().from(batches).where(eq(batches.id, id));
    return row ?? null;
  },
  byIds: (ids: string[]) =>
    db.select().from(batches).where(inArray(batches.id, ids)),
  ofProject: (project: string) =>
    db
      .select()
      .from(batches)
      .where(eq(batches.project, project))
      .orderBy(...newestFirst),
  activeOfProject: (project: string) =>
    db
      .select()
      .from(batches)
      .where(and(eq(batches.project, project), ne(batches.status, "cancelled")))
      .orderBy(...newestFirst),
  versions: (id: string) =>
    db
      .select()
      .from(batch_versions)
      .where(eq(batch_versions.batch_id, id))
      .orderBy(desc(batch_versions.version)),
  async card(seq: number) {
    const [row] = await db.select().from(cards).where(eq(cards.seq, seq));
    return row ?? null;
  },
  async manifest(cardSeq: number, roundId: string) {
    const [row] = await db
      .select({ manifest: review_change_sets.manifest })
      .from(review_change_sets)
      .where(
        and(
          eq(review_change_sets.card_seq, cardSeq),
          eq(review_change_sets.round_id, roundId),
        ),
      );
    return row ?? null;
  },

  create: (
    id: string,
    project: string,
    content: string,
    by: string,
    at: string,
  ) =>
    db.transaction(async (db) => {
      const first = { version: 1, status: "open", content };
      await db.insert(batches).values({
        ...first,
        id,
        project,
        created_by: by,
        created_at: at,
        updated_by: by,
        updated_at: at,
      });
      await db
        .insert(batch_versions)
        .values({ ...first, batch_id: id, by_id: by, at });
    }),
  /** false when somebody else changed the batch first */
  update: (
    { id, version }: Pick<Batch, "id" | "version">,
    status: string,
    content: string,
    by: string,
    at: string,
  ) =>
    db.transaction(async (db) => {
      const [changed] = await db
        .update(batches)
        .set({
          version: sql`${batches.version} + 1`,
          status,
          content,
          updated_by: by,
          updated_at: at,
        })
        .where(and(eq(batches.id, id), eq(batches.version, version)))
        .returning({ version: batches.version });
      if (!changed) return false;
      await db.insert(batch_versions).values({
        batch_id: id,
        version: changed.version,
        status,
        content,
        by_id: by,
        at,
      });
      return true;
    }),
  saveException: (row: NewException, log: string) =>
    db.transaction(async (db) => {
      await db.insert(card_exceptions).values(row);
      const { card_seq, at, by_id } = row;
      await db
        .insert(card_log)
        .values({ card_seq, at, by_id, via: "API", text: log });
    }),
});
