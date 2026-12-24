import type { Db, Row } from "./db.ts";

export type Page = Row<"kb_pages">;
export type Doc = Row<"docs">;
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
const mentions = (docId: string) => `%"${docId}"%`;

export const kbPages = (db: Db) => ({
  busyOwners: (project: string) =>
    db.all<Row<"cards", "owner_id"> & { n: number }>(
      `SELECT owner_id, COUNT(*) AS n FROM cards
      WHERE project = $1 AND status = '進行中' GROUP BY owner_id`,
      project,
    ),
  addEvent: (project: string, at: string, actor: string, text: string) =>
    db.run(
      "INSERT INTO project_events (project_id, at, actor_id, text) VALUES ($1, $2, $3, $4)",
      project,
      at,
      actor,
      text,
    ),

  // cards
  card: (seq: number) =>
    db.get<Row<"cards">>("SELECT * FROM cards WHERE seq = $1", seq),
  cards: (seqs: number[]) =>
    db.all<Row<"cards">>("SELECT * FROM cards WHERE seq = ANY($1)", seqs),
  waitingCards: (seqs: number[], ownerId: string) =>
    db.all<Row<"cards">>(
      `SELECT * FROM cards WHERE seq = ANY($1) AND owner_id = $2
      AND status = '待處理' AND title ILIKE '整理知識庫：%'`,
      seqs,
      ownerId,
    ),
  queuedPerCard: (project: string) =>
    db.all<{ seq: number; n: number }>(
      `SELECT kb_card AS seq, COUNT(*) AS n FROM docs
      WHERE project = $1 AND deleted_at IS NULL AND kb_org = 'todo' AND kb_card IS NOT NULL
      GROUP BY kb_card`,
      project,
    ),
  retitleCard: (seq: number, title: string, at: string) =>
    db.run(
      "UPDATE cards SET title = $1, updated_at = $2, version = version + 1 WHERE seq = $3",
      title,
      at,
      seq,
    ),
  linkMessage: (cardSeq: number, messageId: string) =>
    db.run(
      "INSERT INTO card_msgs (card_seq, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      cardSeq,
      messageId,
    ),

  // documents
  readableDocs: (project: string, ids: string[]) =>
    db.all<Doc>(
      `SELECT * FROM docs WHERE project = $1 AND deleted_at IS NULL AND id = ANY($2) AND NOT EXISTS (
        SELECT 1 FROM card_attachments a JOIN cards c ON c.seq = a.card_seq
        WHERE a.doc_id = docs.id AND (a.human_only = 1 OR c.type = '人類紀錄' OR c.project <> docs.project))`,
      project,
      ids,
    ),
  docInKb: (id: string) =>
    db.get<Doc>(
      "SELECT * FROM docs WHERE id = $1 AND deleted_at IS NULL AND in_kb = 1",
      id,
    ),
  sameName: ({
    project,
    name,
    id,
    folder_id,
  }: Pick<Doc, "project" | "name" | "id" | "folder_id">) =>
    db.all<Row<"docs", "id" | "name">>(
      `SELECT id, name FROM docs WHERE project = $1 AND deleted_at IS NULL AND name = $2 AND id != $3
      AND folder_id IS NOT DISTINCT FROM $4`,
      project,
      name,
      id,
      folder_id,
    ),
  queuedDocs: (project: string) =>
    db.all<Row<"docs", "id" | "name" | "ext" | "kb_status" | "kb_card">>(
      `SELECT id, name, ext, kb_status, kb_card FROM docs
      WHERE project = $1 AND deleted_at IS NULL AND kb_org = 'todo' ORDER BY created_at`,
      project,
    ),
  queueDocs: (ids: string[], cardSeq: number) =>
    db.run(
      "UPDATE docs SET kb_org = 'todo', kb_card = $1 WHERE id = ANY($2)",
      cardSeq,
      ids,
    ),
  unqueueDoc: (id: string) =>
    db.run("UPDATE docs SET kb_org = NULL, kb_card = NULL WHERE id = $1", id),

  // pages
  page: (project: string, id: string) =>
    db.get<Page>(
      "SELECT * FROM kb_pages WHERE id = $1 AND project = $2 AND deleted_at IS NULL",
      id,
      project,
    ),
  pages: (project: string) =>
    db.all<Page>(
      "SELECT * FROM kb_pages WHERE project = $1 AND deleted_at IS NULL ORDER BY title",
      project,
    ),
  hasPageAbout: async (project: string, docId: string) =>
    !!(await db.get(
      "SELECT id FROM kb_pages WHERE project = $1 AND deleted_at IS NULL AND sources ILIKE $2 LIMIT 1",
      project,
      mentions(docId),
    )),
  markStaleAbout: (project: string, docId: string, note: string, at: string) =>
    db.run(
      `UPDATE kb_pages SET status = 'stale', stale_note = $1, stale_at = $2, updated_at = $2
      WHERE project = $3 AND deleted_at IS NULL AND sources ILIKE $4`,
      note,
      at,
      project,
      mentions(docId),
    ),
  markStale: (id: string, note: string, at: string) =>
    db.run(
      "UPDATE kb_pages SET status = 'stale', stale_note = $1, stale_at = $2, updated_at = $2 WHERE id = $3",
      note,
      at,
      id,
    ),
  setUpdateCard: (id: string, cardSeq: number) =>
    db.run("UPDATE kb_pages SET update_card = $1 WHERE id = $2", cardSeq, id),
  deletePage: (id: string, by: string, at: string) =>
    db.run(
      "UPDATE kb_pages SET deleted_at = $1, deleted_by = $2 WHERE id = $3",
      at,
      by,
      id,
    ),
  /** Saves the page, new or changed, and takes its documents off the to-do list */
  savePage: (
    { id, project }: Pick<Page, "id" | "project">,
    page: PageContent,
    docIds: string[],
  ) =>
    db.transaction(async (db) => {
      const saved = await db.get<Page>(
        `INSERT INTO kb_pages (id, project, kind, title, summary, body, sources, status, author_id, card_id, notices, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'published', $8, $9, $10, $11, $11)
        ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, title = excluded.title, summary = excluded.summary,
          body = excluded.body, sources = excluded.sources, status = excluded.status, author_id = excluded.author_id,
          card_id = excluded.card_id, notices = excluded.notices, updated_at = excluded.updated_at,
          stale_note = NULL, stale_at = NULL, update_card = NULL
        RETURNING *`,
        id,
        project,
        page.kind,
        page.title,
        page.summary,
        page.body,
        page.sources,
        page.author_id,
        page.card_id,
        page.notices,
        page.updated_at,
      );
      await db.run(
        `UPDATE docs SET kb_org = NULL, kb_card = NULL
        WHERE project = $1 AND kb_org = 'todo' AND id = ANY($2)`,
        project,
        docIds,
      );
      return saved!;
    }),
  /** Pages that contain every term in the title, summary or body */
  search: (project: string, terms: string[]) =>
    db.all<
      Row<
        "kb_pages",
        "id" | "kind" | "title" | "summary" | "body" | "status" | "sources"
      >
    >(
      `SELECT id, kind, title, summary, body, status, sources FROM kb_pages
      WHERE project = $1 AND deleted_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM unnest($2::text[]) AS term
        WHERE NOT (title ILIKE term OR summary ILIKE term OR body ILIKE term))
      LIMIT 200`,
      project,
      terms.map((term) => `%${escapeLike(term)}%`),
    ),

  // messages
  messages: (ids: string[]) =>
    db.all<Row<"messages", "id" | "project" | "author_id" | "created_at">>(
      "SELECT id, project, author_id, created_at FROM messages WHERE id = ANY($1)",
      ids,
    ),
  recipients: (messageIds: string[]) =>
    db.all<Row<"message_recipients", "message_id" | "participant_id">>(
      "SELECT message_id, participant_id FROM message_recipients WHERE message_id = ANY($1)",
      messageIds,
    ),
});
