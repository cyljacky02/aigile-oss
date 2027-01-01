// 檔案稽核：訊息附件和專案文件的上傳、下載、刪除、被拒、到期，都記在 file_audit
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { ApiEnv, People, Person, RequestScope, Viewer } from "../api.ts";
import type { Orm } from "../db/client.ts";
import { docs, file_audit, files, messages, projects } from "../db/schema.ts";
import { keepSoFar } from "../request-transaction.ts";

type Entry = typeof file_audit.$inferInsert;
/** 訊息附件，或專案文件 */
export interface AuditedFile {
  id: string;
  workspace_id?: string;
  name: string;
  size: number;
  sha256: string;
  declared: number;
}
interface Deps {
  orm: Orm;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Person): void;
  workspaceOf(person: Person): string;
  peopleMap(ctx: RequestScope): Promise<People>;
  /** 成員在畫面上的樣子 */
  identity(person: Person, people: People): object;
  /** 這個工作區的管理員 */
  isAdmin(me: Viewer, people: People): boolean;
  projectsOf(person: Person): string[];
  /** 看得到的私人專案 */
  accessList(me: Person): string[];
  parseLimit(url: URL, standard: number, max: number): number;
}

export function fileAudit({
  orm,
  randId,
  nowIso,
  requireHuman,
  workspaceOf,
  peopleMap,
  identity,
  isAdmin,
  projectsOf,
  accessList,
  parseLimit,
}: Deps) {
  /** actor＝null 是系統做的；被拒的上傳沒有檔案，資料寫在 extra */
  async function audit(
    action: string,
    actor: Person | null,
    file: AuditedFile | null,
    extra: Pick<Entry, "name" | "size" | "declared" | "detail"> = {},
  ) {
    await orm.insert(file_audit).values({
      id: randId("aud"),
      file_id: file?.id,
      workspace_id:
        file?.workspace_id || (actor ? workspaceOf(actor) : undefined),
      action,
      actor_id: actor?.id ?? "system",
      actor_kind: actor?.kind ?? "system",
      at: nowIso(),
      name: file?.name ?? extra.name,
      size: file?.size ?? extra.size,
      sha256: file?.sha256,
      declared: file ? file.declared : extra.declared,
      detail: extra.detail,
    });
    if (action === "reject") keepSoFar(); // 接著就會拒絕這個請求
  }

  /**
   * 管理員看整個工作區；其他人看自己專案的檔案，和自己做的動作。
   * ?scope=mine：管理員也只看自己的
   */
  const routes = new Hono<ApiEnv>().get("/api/files/audit", async (c) => {
    const me = c.get("me");
    requireHuman(me);
    const url = new URL(c.req.url);
    const limit = parseLimit(url, 100, 500);
    const people = await peopleMap(c.get("ctx"));
    const seesAll =
      isAdmin(me, people) && url.searchParams.get("scope") !== "mine";
    const oneOf = (ids: string[]) =>
      ids.length ? inArray(projects.id, ids) : sql`false`;
    const rows = await orm
      .select({ entry: file_audit })
      .from(file_audit)
      .leftJoin(files, eq(files.id, file_audit.file_id))
      .leftJoin(messages, eq(messages.id, files.message_id))
      .leftJoin(docs, eq(docs.id, file_audit.file_id))
      .leftJoin(
        projects,
        eq(projects.id, sql`coalesce(${messages.project}, ${docs.project})`),
      )
      .where(
        and(
          eq(file_audit.workspace_id, workspaceOf(me)),
          or(
            isNull(projects.visibility),
            ne(projects.visibility, "private"),
            oneOf(accessList(me)),
          ),
          seesAll
            ? undefined
            : or(eq(file_audit.actor_id, me.id), oneOf(projectsOf(me))),
        ),
      )
      .orderBy(desc(file_audit.at))
      .limit(limit);
    function actorOf({ actor_id: id, actor_kind: memberType }: Entry) {
      if (memberType === "system") return { memberType, name: "系統" };
      const person = people.get(id ?? "");
      return person
        ? identity(person, people)
        : { participantId: id, memberType };
    }
    return c.json({
      scope: seesAll ? "all" : "mine",
      items: rows.map(({ entry }) => ({
        auditId: entry.id,
        action: entry.action,
        at: entry.at,
        fileId: entry.file_id,
        name: entry.name,
        size: entry.size,
        sha256: entry.sha256,
        declared: entry.declared === null ? null : !!entry.declared,
        detail: entry.detail,
        actor: actorOf(entry),
      })),
    });
  });
  return { routes, audit };
}
export type Audit = ReturnType<typeof fileAudit>["audit"];
