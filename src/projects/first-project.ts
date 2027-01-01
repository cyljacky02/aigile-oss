// 新站第一次有人來時，自動建一個「預設專案」；之後管理員可以改名
import { isNull } from "drizzle-orm";
import type { Statement } from "../api.ts";
import { saveSetting } from "../app-settings.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { project_events, projects } from "../db/schema.ts";
import { freeSlug, type projectNames } from "./project-names.ts";

interface Deps {
  orm: Orm;
  db: { batch(statements: Statement[]): Promise<unknown> };
  randId(prefix: string): string;
  nowIso(): string;
  names: Pick<
    ReturnType<typeof projectNames>,
    "usedSlugs" | "newCode" | "claim"
  >;
  /** 這個站已經開始登記代號和網址英文名 */
  mustClaim(): Promise<boolean>;
  withClaimWrite<Result>(work: () => Promise<Result>): Promise<Result>;
  inTransaction<Result>(work: () => Promise<Result>): Promise<Result>;
}

export function firstProject({
  orm,
  db,
  randId,
  nowIso,
  names,
  mustClaim,
  withClaimWrite,
  inTransaction,
}: Deps) {
  async function create() {
    const id = randId("prj");
    const at = nowIso();
    const changes = [
      asStatement(
        orm.insert(projects).values({
          id,
          name: "預設專案",
          created_by: "system",
          created_at: at,
        }),
      ),
      asStatement(
        orm.insert(project_events).values({
          project_id: id,
          at,
          actor_id: "system",
          text: "新站第一次啟動，系統自動建立",
        }),
      ),
    ];
    if (!(await mustClaim())) return db.batch(changes);
    const slug = freeSlug("main", await names.usedSlugs(null));
    const code = await names.newCode(id, slug);
    return withClaimWrite(() =>
      db.batch([
        ...changes,
        names.claim("slug", slug, id),
        names.claim("slug", id.toLowerCase(), id),
        names.claim("code", code, id),
        asStatement(saveSetting(orm, `slug:${id}`, slug)),
        asStatement(saveSetting(orm, `pcode:${id}`, code)),
      ]),
    );
  }
  /** 新站的第一批請求會同時發現沒有專案。交易一次只有一個，輪到時再看一次，才只建一個 */
  return () =>
    inTransaction(async () => {
      const count = await orm.$count(projects, isNull(projects.deleted_at));
      if (!count) await create();
    });
}
