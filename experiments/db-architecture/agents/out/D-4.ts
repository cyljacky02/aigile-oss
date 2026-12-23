// Eight queries over src/schema.sql. SQL is written for SQLite; lists go in as one JSON parameter.
import { type Db, type Row } from "../../../../src/api.ts";

/** Contains-pattern for LIKE; "!" is the escape character so % and _ match literally. */
const containsPattern = (text: string) =>
  `%${text.toLowerCase().replace(/[!%_]/g, (ch) => `!${ch}`)}%`;

type SearchHit = Row<"cards", "seq" | "title" | "status"> & {
  owner_name: string | null;
  project_name: string | null;
};

export const queries = (db: Db) => ({
  async searchCards({
    projects,
    status,
    ownerId,
    text,
    updatedAfter,
    limit,
  }: {
    projects: string[];
    status?: string;
    ownerId?: string;
    text?: string;
    updatedAfter?: string;
    limit: number;
  }) {
    const where = ["c.project IN (SELECT value FROM json_each(?))"];
    const args: unknown[] = [JSON.stringify(projects)];
    if (status !== undefined) {
      where.push("c.status = ?");
      args.push(status);
    }
    if (ownerId !== undefined) {
      where.push("c.owner_id = ?");
      args.push(ownerId);
    }
    if (text !== undefined) {
      const pattern = containsPattern(text);
      where.push(
        "(lower(c.title) LIKE ? ESCAPE '!' OR lower(c.reason) LIKE ? ESCAPE '!')",
      );
      args.push(pattern, pattern);
    }
    if (updatedAfter !== undefined) {
      where.push("c.updated_at > ?");
      args.push(updatedAfter);
    }
    const rows = await db.all<SearchHit>(
      `SELECT c.seq, c.title, c.status, o.name AS owner_name, p.name AS project_name
      FROM cards c
      LEFT JOIN participants o ON o.id = c.owner_id
      LEFT JOIN projects p ON p.id = c.project
      WHERE ${where.join(" AND ")}
      ORDER BY c.updated_at DESC, c.seq DESC LIMIT ?`,
      ...args,
      limit,
    );
    return rows.map((row) => ({
      seq: row.seq,
      title: row.title,
      status: row.status,
      ownerName: row.owner_name,
      projectName: row.project_name,
    }));
  },

  async pendingCounts(participantIds: string[]) {
    const rows = await db.all<
      Row<"notifications", "recipient_id"> & { pending: number }
    >(
      `SELECT n.recipient_id, COUNT(*) AS pending
      FROM notifications n
      JOIN messages m ON m.id = n.message_id AND m.deleted_at IS NULL
      WHERE n.status = 'pending' AND n.recipient_id IN (SELECT value FROM json_each(?))
      GROUP BY n.recipient_id
      ORDER BY n.recipient_id`,
      JSON.stringify(participantIds),
    );
    return rows.map((row) => ({
      participantId: row.recipient_id,
      count: Number(row.pending),
    }));
  },

  async claimInvite(id: string, usedBy: string, now: number) {
    // One UPDATE with all conditions: only one of two simultaneous calls can match.
    const row = await db.get<Row<"invites", "projects" | "role">>(
      `UPDATE invites SET used_at = ?, used_by = ?
      WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      RETURNING projects, role`,
      now,
      usedBy,
      id,
      now,
    );
    if (!row) return null;
    return {
      projects: row.projects.split(",").filter(Boolean),
      role: row.role,
    };
  },

  async projectSummary(project: string) {
    const row = await db.get<{
      total: number;
      done: number | null;
      unowned: number | null;
      last_activity: string | null;
    }>(
      `SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status = '已完成' THEN 1 ELSE 0 END), 0) AS done,
        COALESCE(SUM(CASE WHEN owner_id IS NULL THEN 1 ELSE 0 END), 0) AS unowned,
        MAX(updated_at) AS last_activity
      FROM cards WHERE project = ?`,
      project,
    );
    return {
      total: Number(row?.total ?? 0),
      done: Number(row?.done ?? 0),
      unowned: Number(row?.unowned ?? 0),
      lastActivity: row?.last_activity ?? null,
    };
  },

  async renameTemplate({
    id,
    workspace,
    from,
    to,
    actor,
    at,
  }: {
    id: string;
    workspace: string;
    from: string;
    to: string;
    actor: string;
    at: string;
  }): Promise<boolean> {
    if (from === to) return false;
    const current =
      "id = ? AND workspace_id = ? AND name = ? AND retired_at IS NULL";
    // Audit row goes first and is conditioned on the same pre-rename state as the UPDATE,
    // so both are written or neither is (one transaction).
    const [, renamed] = await db.batch([
      [
        `INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at)
        SELECT ?, NULL, ?, 'template.rename', ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM project_templates WHERE ${current})`,
        [
          workspace,
          actor,
          id,
          JSON.stringify({ from, to }),
          at,
          id,
          workspace,
          from,
        ],
      ],
      [
        `UPDATE project_templates SET name = ? WHERE ${current}`,
        [to, id, workspace, from],
      ],
    ]);
    return renamed > 0;
  },

  async topAuthors(workspace: string, since: string, limit: number) {
    const rows = await db.all<
      Row<"messages", "author_id"> & {
        name: string;
        n: number;
        last_at: string;
      }
    >(
      `SELECT m.author_id, p.name, COUNT(*) AS n, MAX(m.created_at) AS last_at
      FROM messages m
      JOIN participants p ON p.id = m.author_id
      WHERE m.workspace_id = ? AND m.created_at >= ? AND m.deleted_at IS NULL
        AND p.kind <> 'system'
      GROUP BY m.author_id, p.name
      ORDER BY COUNT(*) DESC, m.author_id
      LIMIT ?`,
      workspace,
      since,
      limit,
    );
    return rows.map((row) => ({
      participantId: row.author_id,
      name: row.name,
      messages: Number(row.n),
      lastAt: row.last_at,
    }));
  },

  async saveNote({
    cardSeq,
    by,
    text,
    at,
  }: {
    cardSeq: number;
    by: string;
    text: string;
    at: string;
  }) {
    // Log row first (no row if the card does not exist), then bump the card.
    const log = await db.get<Row<"card_log", "id">>(
      `INSERT INTO card_log (card_seq, at, by_id, via, text)
      SELECT seq, ?, ?, '備註', ? FROM cards WHERE seq = ?
      RETURNING id`,
      at,
      by,
      text,
      cardSeq,
    );
    if (!log) throw new Error(`card ${cardSeq} not found`);
    const card = await db.get<Row<"cards", "version">>(
      `UPDATE cards SET version = version + 1, updated_at = ?
      WHERE seq = ? RETURNING version`,
      at,
      cardSeq,
    );
    if (!card) throw new Error(`card ${cardSeq} not found`);
    return { id: log.id, version: card.version };
  },

  async purgeNotices(before: number, limit: number) {
    const { changes } = await db.run(
      `DELETE FROM account_notices WHERE id IN (
        SELECT id FROM account_notices
        WHERE read_at IS NOT NULL AND read_at < ?
        ORDER BY read_at, id
        LIMIT ?)`,
      before,
      limit,
    );
    return changes;
  },
});
