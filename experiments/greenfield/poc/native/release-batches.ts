import type { Db, Row } from "./db.ts";

export type Batch = Row<"batches">;
export type Exception = Row<"card_exceptions">;
export type NewException = Omit<Exception, "seq">;

export const releaseBatches = (db: Db) => ({
  exceptions: (cardSeq: number) =>
    db.all<Exception>(
      "SELECT * FROM card_exceptions WHERE card_seq = $1 ORDER BY seq DESC",
      cardSeq,
    ),
  byId: (id: string) =>
    db.get<Batch>("SELECT * FROM batches WHERE id = $1", id),
  byIds: (ids: string[]) =>
    db.all<Batch>("SELECT * FROM batches WHERE id = ANY($1)", ids),
  ofProject: (project: string) =>
    db.all<Batch>(
      "SELECT * FROM batches WHERE project = $1 ORDER BY updated_at DESC, id DESC",
      project,
    ),
  activeOfProject: (project: string) =>
    db.all<Batch>(
      `SELECT * FROM batches WHERE project = $1 AND status != 'cancelled'
      ORDER BY updated_at DESC, id DESC`,
      project,
    ),
  versions: (id: string) =>
    db.all<
      Row<"batch_versions", "version" | "status" | "content" | "by_id" | "at">
    >(
      `SELECT version, status, content, by_id, at FROM batch_versions
      WHERE batch_id = $1 ORDER BY version DESC`,
      id,
    ),
  card: (seq: number) =>
    db.get<Row<"cards">>("SELECT * FROM cards WHERE seq = $1", seq),
  manifest: (cardSeq: number, roundId: string) =>
    db.get<Row<"review_change_sets", "manifest">>(
      "SELECT manifest FROM review_change_sets WHERE card_seq = $1 AND round_id = $2",
      cardSeq,
      roundId,
    ),

  create: (
    id: string,
    project: string,
    content: string,
    by: string,
    at: string,
  ) =>
    db.transaction(async (db) => {
      await db.run(
        `INSERT INTO batches (id, project, version, status, content, created_by, created_at, updated_by, updated_at)
        VALUES ($1, $2, 1, 'open', $3, $4, $5, $4, $5)`,
        id,
        project,
        content,
        by,
        at,
      );
      await db.run(
        `INSERT INTO batch_versions (batch_id, version, status, content, by_id, at)
        VALUES ($1, 1, 'open', $2, $3, $4)`,
        id,
        content,
        by,
        at,
      );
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
      const changed = await db.run(
        `UPDATE batches SET version = version + 1, status = $1, content = $2, updated_by = $3, updated_at = $4
        WHERE id = $5 AND version = $6`,
        status,
        content,
        by,
        at,
        id,
        version,
      );
      if (!changed) return false;
      await db.run(
        `INSERT INTO batch_versions (batch_id, version, status, content, by_id, at)
        VALUES ($1, $2, $3, $4, $5, $6)`,
        id,
        version + 1,
        status,
        content,
        by,
        at,
      );
      return true;
    }),
  saveException: (row: NewException, log: string) =>
    db.transaction(async (db) => {
      await db.run(
        `INSERT INTO card_exceptions (card_seq, kind, repo, from_sha, to_sha, round_id, reason, details, by_id, at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        row.card_seq,
        row.kind,
        row.repo,
        row.from_sha,
        row.to_sha,
        row.round_id,
        row.reason,
        row.details,
        row.by_id,
        row.at,
      );
      await db.run(
        "INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES ($1, $2, $3, 'API', $4)",
        row.card_seq,
        row.at,
        row.by_id,
        log,
      );
    }),
});
