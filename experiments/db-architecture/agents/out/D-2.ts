import { ApiError, type Db, type Row } from "../../../../src/api.ts";

interface CardSearch {
  projects: string[];
  status?: string;
  ownerId?: string;
  text?: string;
  updatedAfter?: string;
  limit: number;
}
interface TemplateRename {
  id: string;
  workspace: string;
  from: string;
  to: string;
  actor: string;
  at: string;
}
interface Note {
  cardSeq: number;
  by: string;
  text: string;
  at: string;
}

/** 只換英文字母，跟資料庫的 lower() 一致 */
const lowerAscii = (text: string) =>
  text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

export const queries = (db: Db) => ({
  async searchCards({
    projects,
    status,
    ownerId,
    text,
    updatedAfter,
    limit,
  }: CardSearch) {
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
      // 不用 LIKE：% 和 _ 不必跳脫，也不受 D1 的樣式長度上限（50 位元組）影響
      where.push("(instr(lower(c.title), ?) > 0 OR instr(lower(c.reason), ?) > 0)");
      const needle = lowerAscii(text);
      args.push(needle, needle);
    }
    if (updatedAfter !== undefined) {
      where.push("c.updated_at > ?");
      args.push(updatedAfter);
    }
    const rows = await db.all<
      Row<"cards", "seq" | "title" | "status"> & {
        owner_name: string | null;
        project_name: string;
      }
    >(
      `SELECT c.seq, c.title, c.status, o.name AS owner_name, p.name AS project_name
      FROM cards c JOIN projects p ON p.id = c.project LEFT JOIN participants o ON o.id = c.owner_id
      WHERE ${where.join(" AND ")} ORDER BY c.updated_at DESC, c.seq DESC LIMIT ?`,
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
      Row<"notifications", "recipient_id"> & { n: number }
    >(
      `SELECT n.recipient_id, COUNT(*) AS n
      FROM notifications n JOIN messages m ON m.id = n.message_id
      WHERE n.status = 'pending' AND m.deleted_at IS NULL
        AND n.recipient_id IN (SELECT value FROM json_each(?))
      GROUP BY n.recipient_id ORDER BY n.recipient_id`,
      JSON.stringify(participantIds),
    );
    return rows.map((row) => ({
      participantId: row.recipient_id,
      count: row.n,
    }));
  },

  async claimInvite(id: string, usedBy: string, now: number) {
    // 檢查和寫入是同一句，同時來兩個也只有一個成功
    const row = await db.get<Row<"invites", "projects" | "role">>(
      `UPDATE invites SET used_at = ?, used_by = ?
      WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      RETURNING projects, role`,
      now,
      usedBy,
      id,
      now,
    );
    return row && { projects: row.projects, role: row.role };
  },

  async projectSummary(project: string) {
    const row = await db.get<{
      total: number;
      done: number;
      unowned: number;
      last_activity: string | null;
    }>(
      `SELECT COUNT(*) AS total, COUNT(CASE WHEN status = '已完成' THEN 1 END) AS done,
        COUNT(CASE WHEN owner_id IS NULL THEN 1 END) AS unowned, MAX(updated_at) AS last_activity
      FROM cards WHERE project = ?`,
      project,
    );
    return {
      total: row?.total ?? 0,
      done: row?.done ?? 0,
      unowned: row?.unowned ?? 0,
      lastActivity: row?.last_activity ?? null,
    };
  },

  async renameTemplate({ id, workspace, from, to, actor, at }: TemplateRename) {
    const target =
      "id = ? AND workspace_id = ? AND name = ? AND retired_at IS NULL";
    const [, , renamed] = await db.batch([
      // 先鎖住這一列：Postgres 上同時改名時，後到的會等前一個寫完才檢查名稱
      ["UPDATE project_templates SET name = name WHERE id = ?", [id]],
      [
        `INSERT INTO audit_log (workspace_id, actor_id, action, target_id, detail, at)
        SELECT workspace_id, ?, 'template.rename', id, ?, ? FROM project_templates WHERE ${target}`,
        [actor, JSON.stringify({ from, to }), at, id, workspace, from],
      ],
      [
        `UPDATE project_templates SET name = ? WHERE ${target}`,
        [to, id, workspace, from],
      ],
    ]);
    return Number(renamed) > 0;
  },

  async topAuthors(workspace: string, since: string, limit: number) {
    const rows = await db.all<
      Row<"participants", "id" | "name"> & { n: number; last_at: string }
    >(
      `SELECT p.id, p.name, COUNT(*) AS n, MAX(m.created_at) AS last_at
      FROM messages m JOIN participants p ON p.id = m.author_id
      WHERE m.workspace_id = ? AND m.created_at >= ? AND m.deleted_at IS NULL AND p.kind IN ('human', 'ai')
      GROUP BY p.id, p.name ORDER BY n DESC, p.id LIMIT ?`,
      workspace,
      since,
      limit,
    );
    return rows.map((row) => ({
      participantId: row.id,
      name: row.name,
      messages: row.n,
      lastAt: row.last_at,
    }));
  },

  async saveNote({ cardSeq, by, text, at }: Note) {
    // 從 cards 選出來再寫：卡片不存在就不會留下紀錄
    const log = await db.get<Row<"card_log", "id">>(
      `INSERT INTO card_log (card_seq, at, by_id, via, text)
      SELECT seq, ?, ?, '備註', ? FROM cards WHERE seq = ? RETURNING id`,
      at,
      by,
      text,
      cardSeq,
    );
    const card = await db.get<Row<"cards", "version">>(
      "UPDATE cards SET version = version + 1, updated_at = ? WHERE seq = ? RETURNING version",
      at,
      cardSeq,
    );
    if (!log || !card) throw new ApiError(404, "NOT_FOUND", "找不到這張卡片");
    return { id: log.id, version: card.version };
  },

  async purgeNotices(before: number, limit: number) {
    const { changes } = await db.run(
      `DELETE FROM account_notices WHERE id IN (
        SELECT id FROM account_notices WHERE read_at < ? ORDER BY read_at, id LIMIT ?)`,
      before,
      limit,
    );
    return changes;
  },
});
