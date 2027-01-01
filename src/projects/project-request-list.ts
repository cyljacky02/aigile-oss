// 建立專案的申請：清單、分頁
import { and, count, desc, eq, exists, lt, or, sql } from "drizzle-orm";
import { ApiError, invalid, type Person } from "../api.ts";
import type { Orm } from "../db/client.ts";
import {
  project_creation_requests as requests,
  workspaces,
} from "../db/schema.ts";

const STATUSES = ["pending", "approved", "rejected", "withdrawn", "cancelled"];
const MAX_PAGE = 100;

type Request = typeof requests.$inferSelect;
interface Deps {
  orm: Orm;
  requireHuman(me: Person): void;
  isWorkspaceAdmin(me: Person): boolean;
  workspaceOf(me: Person): string;
}

export const notAdmin = (message: string) =>
  new ApiError(403, "NOT_ADMIN", message);
/** 這個工作區要先申請才能建立專案 */
export const takesRequests = (orm: Orm, workspace: string) =>
  exists(
    orm
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.id, workspace),
          eq(workspaces.create_projects, "approval"),
        ),
      ),
  );
export const view = (row: Request) => ({
  id: row.id,
  requestId: row.request_id,
  requesterId: row.requester_id,
  name: row.name,
  reason: row.reason,
  ...(JSON.parse(row.spec) as object),
  status: row.status,
  projectId: row.project_id,
  createdAt: row.created_at,
  decidedAt: row.decided_at,
  decidedBy: row.decided_by ?? row.decided_account_id,
  decidedReason: row.decided_reason,
});

/** 下一頁從哪一筆之後開始：建立時間和編號 */
type Cursor = [createdAt: string, id: string];
const writeCursor = ({ created_at, id }: Request) =>
  btoa(JSON.stringify([created_at, id]))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
function parseCursor(text: string): Cursor | null {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(text)) return null;
  try {
    const value: unknown = JSON.parse(
      atob(text.replace(/-/g, "+").replace(/_/g, "/")),
    );
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [at, id] = value as unknown[];
    const isValid =
      typeof at === "string" &&
      Number.isFinite(Date.parse(at)) &&
      typeof id === "string" &&
      /^pcr_[A-Za-z0-9_-]+$/.test(id);
    return isValid ? [at, id] : null;
  } catch {
    return null;
  }
}

interface Filter {
  scope: string | null;
  state: string | null;
  limit: number;
  cursor: Cursor | null;
}
function readFilter(query: URLSearchParams, canReview: boolean): Filter {
  const scope = query.get("scope");
  const state = query.get("state");
  if (scope !== null && scope !== "mine" && scope !== "review")
    throw invalid("scope 只能是 mine 或 review");
  if (state !== null && !STATUSES.includes(state))
    throw invalid("state 不是有效的申請狀態");
  if (scope === "review" && !canReview)
    throw notAdmin("只有工作區管理員能查看待審申請");
  const given = query.get("limit");
  const usual = scope === null ? MAX_PAGE : 50;
  const limit = given === null ? usual : Number(given);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE)
    throw invalid("limit 需為 1～100");
  const after = query.get("cursor");
  const cursor = after === null ? null : parseCursor(after);
  if (after !== null && !cursor)
    throw invalid("cursor 請使用上一頁回傳的 nextCursor");
  return { scope, state, limit, cursor };
}

export function projectRequestList({
  orm,
  requireHuman,
  isWorkspaceAdmin,
  workspaceOf,
}: Deps) {
  async function list(me: Person, query: URLSearchParams) {
    requireHuman(me);
    const workspace = workspaceOf(me);
    const canReview = isWorkspaceAdmin(me);
    const { scope, state, limit, cursor } = readFilter(query, canReview);
    const isReview = scope === "review";
    const pageQuery = orm
      .select()
      .from(requests)
      .where(
        and(
          eq(requests.workspace_id, workspace),
          scope === "mine" || !canReview
            ? eq(requests.requester_id, me.id)
            : undefined,
          state ? eq(requests.status, state) : undefined,
          isReview && state === "pending"
            ? takesRequests(orm, workspace)
            : undefined,
          cursor
            ? or(
                lt(requests.created_at, cursor[0]),
                and(
                  eq(requests.created_at, cursor[0]),
                  lt(requests.id, cursor[1]),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(requests.created_at), desc(requests.id))
      .limit(limit + 1);
    let rows: Request[];
    let total: number | undefined;
    if (isReview) {
      // 清單和總數同一句讀，才會是同一個時間點的
      const page = orm.$with("page").as(pageQuery);
      const pending = orm.$with("pending").as(
        orm
          .select({ total: count().as("total") })
          .from(requests)
          .innerJoin(workspaces, eq(workspaces.id, requests.workspace_id))
          .where(
            and(
              eq(workspaces.id, workspace),
              eq(workspaces.create_projects, "approval"),
              eq(requests.status, "pending"),
            ),
          ),
      );
      const found = await orm
        .with(page, pending)
        .select()
        .from(pending)
        .leftJoin(page, sql`true`)
        .orderBy(desc(page.created_at), desc(page.id));
      rows = found.flatMap((row) => row.page ?? []);
      total = found[0].pending.total;
    } else rows = await pageQuery;
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items: items.map(view),
      canReview,
      nextCursor: rows.length > limit && last ? writeCursor(last) : null,
      ...(total === undefined ? {} : { pendingTotal: total }),
    };
  }
  /** 等這個管理員審核的，給「要你處理」用 */
  const waitingFor = async (me: Person) =>
    (
      await list(
        me,
        new URLSearchParams({
          scope: "review",
          state: "pending",
          limit: "100",
        }),
      )
    ).items;
  return { list, waitingFor };
}
