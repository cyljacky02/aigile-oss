import {
  and,
  count,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import {
  card_attachments,
  card_msgs,
  cards,
  docs,
  kb_pages,
  message_recipients,
  messages,
  project_events,
} from "../../schema.ts";
import type { Db } from "./db.ts";

export type Page = typeof kb_pages.$inferSelect;
export type Doc = typeof docs.$inferSelect;
export type PageContent = Pick<
  Page,
  | "kind"
  | "title"
  | "summary"
  | "body"
  | "sources"
  | "author_id"
  | "card_id"
  | "notices"
  | "updated_at"
>;

const escapeLike = (text: string) => text.replace(/[\\%_]/g, "\\$&");
const mentions = (docId: string) => ilike(kb_pages.sources, `%"${docId}"%`);
const livePages = (project: string) =>
  and(eq(kb_pages.project, project), isNull(kb_pages.deleted_at));
const liveDocs = (project: string) =>
  and(eq(docs.project, project), isNull(docs.deleted_at));

export const kbPages = (db: Db) => ({
  busyOwners: (project: string) =>
    db
      .select({ owner_id: cards.owner_id, n: count() })
      .from(cards)
      .where(and(eq(cards.project, project), eq(cards.status, "進行中")))
      .groupBy(cards.owner_id),
  async addEvent(
    project_id: string,
    at: string,
    actor_id: string,
    text: string,
  ) {
    await db.insert(project_events).values({ project_id, at, actor_id, text });
  },

  // cards
  async card(seq: number) {
    const [row] = await db.select().from(cards).where(eq(cards.seq, seq));
    return row ?? null;
  },
  cards: (seqs: number[]) =>
    db.select().from(cards).where(inArray(cards.seq, seqs)),
  waitingCards: (seqs: number[], ownerId: string) =>
    db
      .select()
      .from(cards)
      .where(
        and(
          inArray(cards.seq, seqs),
          eq(cards.owner_id, ownerId),
          eq(cards.status, "待處理"),
          ilike(cards.title, "整理知識庫：%"),
        ),
      ),
  queuedPerCard: (project: string) =>
    db
      .select({ seq: docs.kb_card, n: count() })
      .from(docs)
      .where(
        and(
          liveDocs(project),
          eq(docs.kb_org, "todo"),
          isNotNull(docs.kb_card),
        ),
      )
      .groupBy(docs.kb_card),
  async retitleCard(seq: number, title: string, at: string) {
    await db
      .update(cards)
      .set({ title, updated_at: at, version: sql`${cards.version} + 1` })
      .where(eq(cards.seq, seq));
  },
  async linkMessage(card_seq: number, message_id: string) {
    await db
      .insert(card_msgs)
      .values({ card_seq, message_id })
      .onConflictDoNothing();
  },

  // documents
  readableDocs: (project: string, ids: string[]) =>
    db
      .select()
      .from(docs)
      .where(
        and(
          liveDocs(project),
          inArray(docs.id, ids),
          notExists(
            db
              .select({ id: card_attachments.doc_id })
              .from(card_attachments)
              .innerJoin(cards, eq(cards.seq, card_attachments.card_seq))
              .where(
                and(
                  eq(card_attachments.doc_id, docs.id),
                  or(
                    eq(card_attachments.human_only, 1),
                    eq(cards.type, "人類紀錄"),
                    ne(cards.project, docs.project),
                  ),
                ),
              ),
          ),
        ),
      ),
  async docInKb(id: string) {
    const [row] = await db
      .select()
      .from(docs)
      .where(and(eq(docs.id, id), isNull(docs.deleted_at), eq(docs.in_kb, 1)));
    return row ?? null;
  },
  sameName: ({
    project,
    name,
    id,
    folder_id,
  }: Pick<Doc, "project" | "name" | "id" | "folder_id">) =>
    db
      .select({ id: docs.id, name: docs.name })
      .from(docs)
      .where(
        and(
          liveDocs(project),
          eq(docs.name, name),
          ne(docs.id, id),
          folder_id ? eq(docs.folder_id, folder_id) : isNull(docs.folder_id),
        ),
      ),
  queuedDocs: (project: string) =>
    db
      .select({
        id: docs.id,
        name: docs.name,
        ext: docs.ext,
        kb_status: docs.kb_status,
        kb_card: docs.kb_card,
      })
      .from(docs)
      .where(and(liveDocs(project), eq(docs.kb_org, "todo")))
      .orderBy(docs.created_at),
  async queueDocs(ids: string[], cardSeq: number) {
    await db
      .update(docs)
      .set({ kb_org: "todo", kb_card: cardSeq })
      .where(inArray(docs.id, ids));
  },
  async unqueueDoc(id: string) {
    await db
      .update(docs)
      .set({ kb_org: null, kb_card: null })
      .where(eq(docs.id, id));
  },

  // pages
  async page(project: string, id: string) {
    const [row] = await db
      .select()
      .from(kb_pages)
      .where(and(livePages(project), eq(kb_pages.id, id)));
    return row ?? null;
  },
  pages: (project: string) =>
    db
      .select()
      .from(kb_pages)
      .where(livePages(project))
      .orderBy(kb_pages.title),
  hasPageAbout: async (project: string, docId: string) =>
    (await db.$count(kb_pages, and(livePages(project), mentions(docId)))) > 0,
  async markStaleAbout(
    project: string,
    docId: string,
    note: string,
    at: string,
  ) {
    await db
      .update(kb_pages)
      .set({ status: "stale", stale_note: note, stale_at: at, updated_at: at })
      .where(and(livePages(project), mentions(docId)));
  },
  async markStale(id: string, note: string, at: string) {
    await db
      .update(kb_pages)
      .set({ status: "stale", stale_note: note, stale_at: at, updated_at: at })
      .where(eq(kb_pages.id, id));
  },
  async setUpdateCard(id: string, cardSeq: number) {
    await db
      .update(kb_pages)
      .set({ update_card: cardSeq })
      .where(eq(kb_pages.id, id));
  },
  async deletePage(id: string, by: string, at: string) {
    await db
      .update(kb_pages)
      .set({ deleted_at: at, deleted_by: by })
      .where(eq(kb_pages.id, id));
  },
  /** Saves the page, new or changed, and takes its documents off the to-do list */
  savePage: (
    { id, project }: Pick<Page, "id" | "project">,
    page: PageContent,
    docIds: string[],
  ) =>
    db.transaction(async (db) => {
      const content = { ...page, status: "published" };
      const [saved] = await db
        .insert(kb_pages)
        .values({ ...content, id, project, created_at: page.updated_at })
        .onConflictDoUpdate({
          target: kb_pages.id,
          set: {
            ...content,
            stale_note: null,
            stale_at: null,
            update_card: null,
          },
        })
        .returning();
      await db
        .update(docs)
        .set({ kb_org: null, kb_card: null })
        .where(
          and(
            eq(docs.project, project),
            eq(docs.kb_org, "todo"),
            inArray(docs.id, docIds),
          ),
        );
      return saved;
    }),
  /** Pages that contain every term in the title, summary or body */
  search: (project: string, terms: string[]) =>
    db
      .select({
        id: kb_pages.id,
        kind: kb_pages.kind,
        title: kb_pages.title,
        summary: kb_pages.summary,
        body: kb_pages.body,
        status: kb_pages.status,
        sources: kb_pages.sources,
      })
      .from(kb_pages)
      .where(
        and(
          livePages(project),
          ...terms.map((term) => {
            const pattern = `%${escapeLike(term)}%`;
            return or(
              ilike(kb_pages.title, pattern),
              ilike(kb_pages.summary, pattern),
              ilike(kb_pages.body, pattern),
            );
          }),
        ),
      )
      .limit(200),

  // messages
  messages: (ids: string[]) =>
    db
      .select({
        id: messages.id,
        project: messages.project,
        author_id: messages.author_id,
        created_at: messages.created_at,
      })
      .from(messages)
      .where(inArray(messages.id, ids)),
  recipients: (messageIds: string[]) =>
    db
      .select({
        message_id: message_recipients.message_id,
        participant_id: message_recipients.participant_id,
      })
      .from(message_recipients)
      .where(inArray(message_recipients.message_id, messageIds)),
});
