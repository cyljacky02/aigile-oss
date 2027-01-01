// 專案的代號（卡號 MAIN-12 的 MAIN）和網址英文名（/p/main/messages）：規則、有沒有人用、修改。
// 用過的都登記在 project_identity_claims，換掉以後舊的卡號照樣查得到
import { and, eq, ne, notInArray, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
  type Statement,
} from "../api.ts";
import { readSettingsOf, saveSetting } from "../app-settings.ts";
import { asStatement, type Orm } from "../db/client.ts";
import {
  app_settings,
  project_events,
  project_identity_claims as claims,
  type projects,
} from "../db/schema.ts";
import { CODE_RE, LEGACY_SLUGS, projectCodes } from "./workspace-activation.ts";

const MAX_SLUG = 40;
const SLUG = /^[a-z0-9][a-z0-9-]{1,39}$/;
const RESERVED = ["cross", "p", "api", "hub"];

export type Project = typeof projects.$inferSelect;
type ByText = Record<string, string | undefined>;
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  /** 重讀專案，並標記這個請求會改專案 */
  loadProjects(): Promise<unknown>;
  invalidateProjects(): void;
  /** 目前讀到的專案，含已封存 */
  rows(): Project[];
  /** current：專案 → 代號；former：舊代號 → 專案 */
  codes(): { current: ByText; former: ByText };
  workspaceOf(project: Project): string;
  /** 開了多工作區的站，代號一建立就登記，跨工作區不重複 */
  mustFixCodes: boolean;
  /** 一起寫入；工作區正在還原，或名字同時被搶走，就都不算 */
  saveAll(workspace: string, changes: Statement[]): Promise<unknown>;
  /** 專案頁的完整內容 */
  respond(ctx: RequestScope): Promise<object>;
}

const clean = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG)
    .replace(/-+$/, "");
/** 有人用就往後加 -2、-3 */
export function freeSlug(base: string, used: Set<string>) {
  const isFree = (slug: string) =>
    SLUG.test(slug) && !RESERVED.includes(slug) && !used.has(slug);
  if (isFree(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const slug = `${base.slice(0, MAX_SLUG - String(n).length - 1)}-${n}`;
    if (isFree(slug)) return slug;
  }
  return `${base}-${Date.now().toString(36)}`;
}
/** 沒填時：名稱是英數就用名稱，其他用 project-1、project-2… */
export function autoSlug(name: string, used: Set<string>) {
  const isAscii = /^[A-Za-z0-9 _.-]+$/.test(name.trim());
  const base = isAscii ? clean(name) : "";
  if (base.length >= 2) return freeSlug(base, used);
  for (let n = 1; ; n++) if (!used.has(`project-${n}`)) return `project-${n}`;
}
function slugProblem(slug: string) {
  const bad = slug.match(/[^a-z0-9-]/g);
  if (bad) {
    const shown = [...new Set(bad)].join("").replace(/ /g, "空白").slice(0, 6);
    return `只能用英文小寫、數字和 -，不能有「${shown}」`;
  }
  if (slug.startsWith("-")) return "開頭不能是 -";
  if (slug.length < 2) return "至少 2 個字";
  if (slug.length > MAX_SLUG) return "最多 40 個字";
  return RESERVED.includes(slug) ? `「${slug}」是系統保留字` : null;
}
/** 不合規則就說哪裡不對，並給一個可以用的 */
export function readSlug(value: unknown, name: string, used: Set<string>) {
  const slug = String(value ?? "")
    .trim()
    .toLowerCase();
  const problem = slugProblem(slug);
  if (!problem) return slug;
  const fixed = clean(slug);
  throw new ApiError(400, "INVALID_SLUG", `網址英文名${problem}`, {
    suggestion:
      fixed.length >= 2 ? freeSlug(fixed, used) : autoSlug(name, used),
  });
}
export const slugTaken = (slug: string, used: Set<string>) =>
  new ApiError(409, "SLUG_TAKEN", `「${slug}」已經有專案在用`, {
    suggestion: freeSlug(slug, used),
  });

export function projectNames({
  orm,
  readJson,
  nowIso,
  requireAdmin,
  loadProjects,
  invalidateProjects,
  rows,
  codes,
  workspaceOf,
  mustFixCodes,
  saveAll,
  respond,
}: Deps) {
  /** 每個專案目前的網址英文名 */
  async function readSlugs(): Promise<Record<string, string>> {
    const saved = await readSettingsOf(orm, "slug");
    const legacy: ByText = LEGACY_SLUGS;
    return Object.fromEntries(
      rows().map(({ id }) => [id, saved.get(id) || legacy[id] || id]),
    );
  }
  /** 別的專案用掉的，含以前用過、已刪除的 */
  async function usedSlugs(exceptId: string | null) {
    const slugs = await readSlugs();
    const claimed = await orm
      .select({ value: claims.value })
      .from(claims)
      .where(
        and(eq(claims.kind, "slug"), ne(claims.project_id, exceptId ?? "")),
      );
    const others = rows().filter(({ id }) => id !== exceptId);
    return new Set([
      ...others.flatMap(({ id }) => [slugs[id], id.toLowerCase()]),
      ...claimed.map(({ value }) => value),
    ]);
  }
  function readCode(value: unknown, selfId: string | null) {
    const code = String(value ?? "")
      .trim()
      .toUpperCase();
    if (!CODE_RE.test(code)) throw invalid("專案代號需為 2～5 個英文字母");
    const { current, former } = codes();
    const isTaken = rows().some(
      ({ id }) =>
        id !== selfId && (current[id] === code || former[code] === id),
    );
    if (isTaken)
      throw new ApiError(
        409,
        "CODE_TAKEN",
        `「${code}」已被用作目前或舊專案代號`,
      );
    return code;
  }
  /** 沒用過的代號，從網址英文名來 */
  async function newCode(project: string, slug: string): Promise<string> {
    const claimed = await orm
      .select({ value: claims.value })
      .from(claims)
      .where(eq(claims.kind, "code"));
    const used = Object.fromEntries(claimed.map(({ value }) => [value, true]));
    const slugs = { [project]: slug };
    return projectCodes([{ id: project }], {}, slugs, used)[project];
  }
  /** 建立專案時就要定下來的代號；多數的站不用，代號從網址英文名算 */
  const fixedCode = async (project: string, slug: string) =>
    mustFixCodes ? newCode(project, slug) : null;
  /** 登記給這個專案。別的專案登記過就寫成 null，讓整批失敗 */
  const claim = (kind: "slug" | "code", value: string, project: string) =>
    asStatement(
      orm
        .insert(claims)
        .values({ kind, value, project_id: project })
        .onConflictDoUpdate({
          target: [claims.kind, claims.value],
          set: {
            project_id: sql`CASE WHEN ${claims.project_id} = excluded.project_id THEN excluded.project_id ELSE NULL END`,
          },
        }),
    );
  const save = (key: string, value: string) =>
    asStatement(saveSetting(orm, key, value));
  const record = (project: string, me: Person, text: string) =>
    asStatement(
      orm
        .insert(project_events)
        .values({ project_id: project, at: nowIso(), actor_id: me.id, text }),
    );
  async function open(c: Context<ApiEnv>, what: string) {
    await requireAdmin(c.get("ctx"), c.get("me"), what);
    await loadProjects();
    const project = rows().find(({ id }) => id === c.req.param("id"));
    if (!project) throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
    return project;
  }

  const routes = new Hono<ApiEnv>()
    .put("/api/projects/:id/code", async (c) => {
      const me = c.get("me");
      const project = await open(c, "改專案代號");
      const { id } = project;
      const code = readCode((await readJson(c.req.raw)).code, id);
      const before = codes().current[id];
      if (code !== before) {
        // 舊代號留作別名，舊卡號照樣查得到
        const former = before
          ? [claim("code", before, id), save(`pcodeold:${before}`, id)]
          : [];
        await saveAll(workspaceOf(project), [
          claim("code", code, id),
          ...former,
          save(`pcode:${id}`, code),
          record(id, me, `${me.name} 把專案代號改成 ${code}`),
        ]);
        invalidateProjects();
      }
      return c.json(await respond(c.get("ctx")));
    })
    .put("/api/projects/:id/slug", async (c) => {
      const me = c.get("me");
      const project = await open(c, "改專案的網址英文名");
      const { id, name } = project;
      const given = String((await readJson(c.req.raw)).slug ?? "").trim();
      const used = await usedSlugs(id);
      const slug = given ? readSlug(given, name, used) : autoSlug(name, used);
      if (slug !== (await readSlugs())[id]) {
        if (used.has(slug)) throw slugTaken(slug, used);
        // 沒設過代號的專案，代號是從網址英文名來的：先存下來，卡號才不會跟著變
        const code = codes().current[id];
        const keepCode = code
          ? [
              asStatement(
                orm
                  .insert(app_settings)
                  .values({ key: `pcode:${id}`, value: code })
                  .onConflictDoNothing(),
              ),
            ]
          : [];
        await saveAll(workspaceOf(project), [
          claim("slug", slug, id),
          asStatement(
            orm
              .delete(claims)
              .where(
                and(
                  eq(claims.kind, "slug"),
                  eq(claims.project_id, id),
                  notInArray(claims.value, [slug, id.toLowerCase()]),
                ),
              ),
          ),
          ...keepCode,
          save(`slug:${id}`, slug),
          record(id, me, `${me.name} 把網址英文名改成 ${slug}`),
        ]);
        invalidateProjects();
      }
      return c.json(await respond(c.get("ctx")));
    });
  return {
    routes,
    readSlugs,
    usedSlugs,
    readCode,
    newCode,
    fixedCode,
    claim,
  };
}
