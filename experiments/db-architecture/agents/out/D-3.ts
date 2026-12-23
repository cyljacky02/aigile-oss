// 八個查詢：SQL 寫成文字，列的型別從 src/db-tables.ts 來（經 src/api.ts 的 Row／Joined）
// 規則照 STYLE-D.md：列表放進一個參數（json_each），寫入要拿回值就用 RETURNING
import { type Db, type Joined, type Row } from "../../../../src/api.ts";

/** 不分大小寫的包含比對：% 和 _ 當成一般字元（用 ! 跳脫） */
const containsPattern = (text: string) =>
  `%${text.toLowerCase().replace(/[!%_]/g, (ch) => `!${ch}`)}%`;

export const queries = (db: Db) => ({
  /** 搜尋卡片：新的在前，同時間看 seq；沒給的條件不套用 */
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
    const rows = await db.all<
      Row<"cards", "seq" | "title" | "status"> &
        Joined<{ owner_name: string; project_name: string }>
    >(
      `SELECT c.seq, c.title, c.status, o.name AS owner_name, p.name AS project_name
      FROM cards c
      LEFT JOIN participants o ON o.id = c.owner_id
      LEFT JOIN projects p ON p.id = c.project
      WHERE ${where.join(" AND ")}
      ORDER BY c.updated_at DESC, c.seq DESC
      LIMIT ?`,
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

  /** 每人還沒確認的通知數（訊息還在、沒被刪）；沒有的人不列，依 participantId 排序 */
  async pendingCounts(participantIds: string[]) {
    const rows = await db.all<
      Row<"notifications", "recipient_id"> & { pending_count: number }
    >(
      `SELECT n.recipient_id, COUNT(*) AS pending_count
      FROM notifications n
      JOIN messages m ON m.id = n.message_id
      WHERE n.status = 'pending'
        AND m.deleted_at IS NULL
        AND n.recipient_id IN (SELECT value FROM json_each(?))
      GROUP BY n.recipient_id
      ORDER BY n.recipient_id`,
      JSON.stringify(participantIds),
    );
    return rows.map((row) => ({
      participantId: row.recipient_id,
      count: Number(row.pending_count),
    }));
  },

  /** 領邀請：沒用過、沒撤銷、沒過期才成功。單一 UPDATE，同時來也只有一個會拿到列 */
  async claimInvite(id: string, usedBy: string, now: number) {
    const row = await db.get<Row<"invites", "projects" | "role">>(
      `UPDATE invites SET used_at = ?, used_by = ?
      WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      RETURNING projects, role`,
      now,
      usedBy,
      id,
      now,
    );
    return row ?? null;
  },

  /** 專案摘要：卡片數、已完成、沒有負責人、最近活動；沒有卡片時數字為 0、活動為 null */
  async projectSummary(project: string) {
    const row = await db.get<{
      total: number;
      done: number;
      unowned: number;
      last_activity: string | null;
    }>(
      `SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status = '已完成' THEN 1 ELSE 0 END), 0) AS done,
        COALESCE(SUM(CASE WHEN owner_id IS NULL THEN 1 ELSE 0 END), 0) AS unowned,
        MAX(updated_at) AS last_activity
      FROM cards
      WHERE project = ?`,
      project,
    );
    return {
      total: Number(row?.total ?? 0),
      done: Number(row?.done ?? 0),
      unowned: Number(row?.unowned ?? 0),
      lastActivity: row?.last_activity ?? null,
    };
  },

  /** 改範本名稱：只改仍叫 from 的啟用中範本。同一交易內先寫稽核（看改名前的狀態）再改名；沒改到就不寫稽核 */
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
  }) {
    const changes = await db.batch([
      [
        `INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at)
        SELECT ?, NULL, ?, 'template.rename', ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM project_templates
          WHERE id = ? AND workspace_id = ? AND name = ? AND retired_at IS NULL)`,
        [workspace, actor, id, JSON.stringify({ from, to }), at, id, workspace, from],
      ],
      [
        `UPDATE project_templates SET name = ?
        WHERE id = ? AND workspace_id = ? AND name = ? AND retired_at IS NULL`,
        [to, id, workspace, from],
      ],
    ]);
    return (changes[1] ?? 0) > 0;
  },

  /** 這個工作區訊息最多的人與 AI（不含 system、不含已刪除的訊息）；同數依 participantId */
  async topAuthors(workspace: string, since: string, limit: number) {
    const rows = await db.all<
      Row<"participants", "name"> & {
        participant_id: string;
        messages: number;
        last_at: string;
      }
    >(
      `SELECT p.id AS participant_id, p.name, COUNT(*) AS messages, MAX(m.created_at) AS last_at
      FROM messages m
      JOIN participants p ON p.id = m.author_id
      WHERE m.workspace_id = ?
        AND m.created_at >= ?
        AND m.deleted_at IS NULL
        AND p.kind <> 'system'
      GROUP BY p.id, p.name
      ORDER BY COUNT(*) DESC, p.id ASC
      LIMIT ?`,
      workspace,
      since,
      limit,
    );
    return rows.map((row) => ({
      participantId: row.participant_id,
      name: row.name,
      messages: Number(row.messages),
      lastAt: row.last_at,
    }));
  },

  /** 卡片加一則備註：先寫紀錄，再把版本加 1、更新時間；回傳紀錄 id 與新版本 */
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
    const log = await db.get<Row<"card_log", "id">>(
      `INSERT INTO card_log (card_seq, at, by_id, via, text)
      VALUES (?, ?, ?, '備註', ?)
      RETURNING id`,
      cardSeq,
      at,
      by,
      text,
    );
    const card = await db.get<Row<"cards", "version">>(
      `UPDATE cards SET version = version + 1, updated_at = ?
      WHERE seq = ?
      RETURNING version`,
      at,
      cardSeq,
    );
    if (!log || !card) throw new Error(`找不到卡片 ${cardSeq}`);
    return { id: log.id, version: card.version };
  },

  /** 刪掉已讀、且讀取時間早於 before（毫秒）的帳號通知；最舊的先刪，最多 limit 則，回傳刪了幾則 */
  async purgeNotices(before: number, limit: number) {
    const { changes } = await db.run(
      `DELETE FROM account_notices WHERE id IN (
        SELECT id FROM account_notices
        WHERE read_at IS NOT NULL AND read_at < ?
        ORDER BY read_at, id
        LIMIT ?
      )`,
      before,
      limit,
    );
    return changes;
  },
});
