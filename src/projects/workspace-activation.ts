// 伺服器確定沒有別的程序在用同一個資料庫時（db.exclusive），才能寫次工作區。
// 啟用時把每個專案的代號和網址英文名登記起來（project_identity_claims）
import { asc, eq, isNull, sql } from "drizzle-orm";
import type { Statement } from "../api.ts";
import { isSetting, readKindsOf, saveSetting } from "../app-settings.ts";
import { asStatement, openOrm, type Orm } from "../db/client.ts";
import {
  app_settings,
  project_identity_claims as claimed,
  projects,
  workspaces,
} from "../db/schema.ts";

export const CLAIM_ACTIVATION_KEY = "project_claims_activation";
/** 獨占鎖斷了：對不上任何啟用記錄，寫入一律擋下 */
export const LOST_ACTIVATION = "lost";
export const LEGACY_SLUGS: ByText = { 預設專案: "main", 第二專案: "second" };
export const CODE_RE = /^[A-Z]{2,5}$/;
const LETTERS = 26;

type ByText = Record<string, string | undefined>;
type Environment = Record<string, string | undefined>;
type Claim = typeof claimed.$inferInsert;
interface Database {
  /** 拿到獨占鎖的伺服器才有 */
  exclusive?: boolean;
  query: unknown;
  batch(
    statements: Statement[],
    options: { restoreLock: "exclusive" },
  ): Promise<unknown>;
}

const isOne = (value: string | undefined) => (value ?? "").trim() === "1";
export const claimActivationRequested = (env: Environment) =>
  isOne(env.PROJECT_CLAIM_WRITES);
export const workspaceSelectionRequested = (env: Environment) =>
  isOne(env.WORKSPACE_SELECTION);

const letter = (index: number) => String.fromCharCode(65 + (index % LETTERS));
/** 想要的代號有人用時，後面加一個字母；都用完了從 PJAAA 開始找 */
function freeCode(base: string, used: Set<string>) {
  if (!used.has(base)) return base;
  for (let i = 0; i < LETTERS; i++)
    if (!used.has(base + letter(i))) return base + letter(i);
  for (let i = 0; i < LETTERS ** 3; i++) {
    const code = `PJ${letter(Math.floor(i / LETTERS ** 2))}${letter(Math.floor(i / LETTERS))}${letter(i)}`;
    if (!used.has(code)) return code;
  }
  throw new Error("project code namespace exhausted");
}
/** 每個專案的代號：設定過的照舊，其他從網址英文名來。former：舊代號 → 專案，不能再給別人 */
export function projectCodes(
  list: { id: string }[],
  explicit: ByText,
  slugs: ByText,
  former: ByText | Record<string, unknown>,
) {
  const codes: Record<string, string> = Object.create(null);
  const used = new Set([...Object.values(explicit), ...Object.keys(former)]);
  for (const [index, { id }] of list.entries()) {
    const given = explicit[id];
    if (given && CODE_RE.test(given)) {
      codes[id] = given;
      continue;
    }
    const letters = (slugs[id] || LEGACY_SLUGS[id] || "")
      .replace(/[^a-z]/gi, "")
      .toUpperCase();
    const base =
      letters.length >= 2 ? letters.slice(0, 4) : `PJ${letter(index)}`;
    codes[id] = freeCode(base, used as Set<string>);
    used.add(codes[id]);
  }
  return codes;
}

/** 回傳這次的啟用記錄；之後每次寫次工作區都要對得上 */
export async function activateWorkspaceWrites(db: Database) {
  if (!db.exclusive) throw new Error("PROJECT_CLAIM_WRITES: drain-unproven");
  const orm = openOrm(db);
  if (await orm.$count(app_settings, eq(app_settings.key, "restore_state")))
    throw new Error("PROJECT_CLAIM_WRITES: restore-in-progress");
  const kept = await orm
    .select({ id: projects.id })
    .from(projects)
    .where(isNull(projects.purged_at))
    .orderBy(asc(projects.created_at), asc(projects.id));
  const saved = await readKindsOf(orm, ["pcode", "pcodeold", "slug"]);
  const slugs = Object.fromEntries(saved.slug);
  const former = Object.fromEntries(saved.pcodeold);
  const codes = projectCodes(
    kept,
    Object.fromEntries(saved.pcode),
    slugs,
    former,
  );
  const claims = new Map<string, Claim>();
  function claim(kind: string, value: string, project_id: string) {
    const key = `${kind}:${value}`;
    if ((claims.get(key)?.project_id ?? project_id) !== project_id)
      throw new Error("PROJECT_CLAIM_WRITES: reconcile-failed");
    claims.set(key, { kind, value, project_id });
  }
  const ids = new Set(kept.map(({ id }) => id));
  for (const [code, id] of saved.pcodeold)
    if (ids.has(id) && CODE_RE.test(code)) claim("code", code, id);
  for (const { id } of kept) {
    claim("slug", (slugs[id] || LEGACY_SLUGS[id] || id).toLowerCase(), id);
    claim("slug", id.toLowerCase(), id);
    claim("code", codes[id], id);
  }
  const record = JSON.stringify({
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    mode: "postgres-lock",
  });
  await db.batch(
    [
      orm
        .update(workspaces)
        .set({ revision: sql`${workspaces.revision} + 1` })
        .where(eq(workspaces.id, "default")),
      orm.delete(claimed),
      ...[...claims.values()].map((row) => orm.insert(claimed).values(row)),
      ...Object.entries(codes).map(([id, code]) =>
        saveSetting(orm, `pcode:${id}`, code),
      ),
      saveSetting(orm, CLAIM_ACTIVATION_KEY, record),
    ].map(asStatement),
    { restoreLock: "exclusive" }, // 等進行中的寫入結束；之後的寫入都會看到新的啟用記錄
  );
  return record;
}

export async function workspaceActivationMatches(
  orm: Orm,
  record: string | null | undefined,
) {
  if (!record) return false;
  return (
    (await orm.$count(app_settings, isSetting(CLAIM_ACTIVATION_KEY, record))) >
    0
  );
}
