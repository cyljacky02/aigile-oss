// 管理稽核查詢：目前工作區內、只有管理員能讀
import { Hono } from "hono";
import * as z from "zod"; // 用 * 才能去掉沒用到的部分，Workers 版小 80 KB
import {
  ApiError,
  invalid,
  queryOf,
  type ApiEnv,
  type Db,
  type RequestScope,
  type Viewer,
} from "./api.ts";

interface AuditRow {
  seq: number;
  action: string;
  actor_id: string | null;
  project: string | null;
  target_id: string | null;
  at: string;
  detail: string;
}

interface Deps {
  db: Db;
  requireAdmin(ctx: RequestScope, me: Viewer, what: string): Promise<void>;
  workspaceOf(me: Viewer): string;
}

const text = z
  .string()
  .optional()
  .transform((value) => value || undefined); // 空字串等於沒帶
const date = text.transform((value, ctx) => {
  if (!value) return undefined;
  const time = Date.parse(value);
  if (Number.isFinite(time)) return new Date(time).toISOString();
  ctx.addIssue({ code: "custom", message: "稽核查詢的日期格式錯誤" });
  return z.NEVER;
});
const Query = z.object({
  action: text,
  actorId: text,
  from: date,
  until: date,
  // 分頁參數照舊寬鬆：看不懂就用預設值，不回錯誤
  before: text.transform((value) =>
    value && /^\d+$/.test(value) ? Number(value) : undefined,
  ),
  limit: text.transform((value) =>
    Math.min(100, Math.max(1, Number.parseInt(value ?? "", 10) || 50)),
  ),
});

export const auditLog = ({ db, requireAdmin, workspaceOf }: Deps) =>
  new Hono<ApiEnv>().get("/api/audit-log", async (c) => {
    const me = c.get("me");
    await requireAdmin(c.get("ctx"), me, "查看管理稽核");

    const workspace = workspaceOf(me);
    const projects = await db.all<{ id: string }>(
      "SELECT id FROM projects WHERE workspace_id = ?",
      workspace,
    );
    const allowed = projects.map((row) => row.id);
    const query = queryOf(c);
    const project = query.project || undefined;
    if (project && !allowed.includes(project))
      throw new ApiError(404, "NOT_FOUND", "找不到這筆資料");

    const parsed = Query.safeParse(query);
    if (!parsed.success) throw invalid(parsed.error.issues[0].message);
    const { action, actorId, from, until, before, limit } = parsed.data;

    const where = [
      "workspace_id = ?",
      "(project IS NULL OR project IN (SELECT value FROM json_each(?)))",
    ];
    const args: unknown[] = [workspace, JSON.stringify(allowed)];
    const filter = (clause: string, value: unknown) => {
      if (value === undefined) return;
      where.push(clause);
      args.push(value);
    };
    filter("project = ?", project);
    filter("action = ?", action);
    filter("actor_id = ?", actorId);
    filter("at >= ?", from);
    filter("at < ?", until);
    filter("seq < ?", before);

    const rows = await db.all<AuditRow>(
      `SELECT * FROM audit_log WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
      ...args,
      limit + 1,
    );
    const items = rows.slice(0, limit).map((row) => ({
      id: row.seq,
      action: row.action,
      actorId: row.actor_id,
      project: row.project,
      targetId: row.target_id,
      at: row.at,
      detail: JSON.parse(row.detail) as unknown,
    }));
    return c.json({
      items,
      nextBefore: rows.length > limit ? items[items.length - 1].id : null,
    });
  });
