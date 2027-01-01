// 代理期間：存在 app_settings 的 delegation:<成員>，讀出來看現在誰代理誰
import { and, gte, lt } from "drizzle-orm";
import type { RequestScope } from "../../api.ts";
import type { Orm } from "../../db/client.ts";
import { app_settings } from "../../db/schema.ts";
import type { Delegations } from "../flow-card-types.ts";

export const PREFIX = "delegation:";

export interface Delegation {
  id: string;
  toId: string;
  /** null 是所有專案 */
  project: string | null;
  /** all 連平台保護也代理 */
  scope: string;
  from?: string | null;
  until?: string | null;
  endedAt?: string;
  updatedAt?: string;
}
export interface DelegationRow {
  key: string;
  value: string;
}
/** 同一個請求只讀一次 */
type Scope = Partial<RequestScope> & {
  delegationRows?: Promise<DelegationRow[]>;
};

export function readDelegations(value: string | undefined): Delegation[] {
  try {
    const saved = JSON.parse(String(value)) as Delegation | Delegation[] | null;
    if (Array.isArray(saved)) return saved.filter((row) => row?.id && row.toId);
    // 以前一個人只有一段，也沒有範圍
    if (saved?.toId)
      return [{ ...saved, id: "legacy", project: null, scope: "standard" }];
  } catch {
    // 讀不懂的不給代理
  }
  return [];
}

export const starts = ({ from }: Delegation) =>
  from ? Date.parse(from) : -Infinity;
export const ends = ({ until }: Delegation) =>
  until ? Date.parse(until) : Infinity;
export function stateOf(row: Delegation, now: number) {
  if (row.endedAt) return "ended";
  if (!(ends(row) > now && starts(row) < ends(row))) return "expired";
  return starts(row) > now ? "scheduled" : "active";
}
export const isOver = (state: string | null) =>
  state === "ended" || state === "expired";
export const ownerOf = ({ key }: DelegationRow) => key.slice(PREFIX.length);

export const readRows = (orm: Orm): Promise<DelegationRow[]> =>
  orm
    .select()
    .from(app_settings)
    .where(
      and(gte(app_settings.key, PREFIX), lt(app_settings.key, "delegation;")),
    )
    .then((rows) => rows);
const cachedRows = (orm: Orm, ctx: Scope) =>
  (ctx.delegationRows ??= readRows(orm));

/** 現在代理他的，和他代理的：名額本人的 id */
export async function delegationPrincipals(
  orm: Orm,
  ctx: Scope,
  memberId: string,
  now: number,
) {
  return (await cachedRows(orm, ctx)).flatMap((row) => {
    const owner = ownerOf(row);
    const isInvolved = readDelegations(row.value).some(
      (item) =>
        (owner === memberId || item.toId === memberId) &&
        stateOf(item, now) === "active",
    );
    return isInvolved ? [owner] : [];
  });
}

/** 這個專案現在有效的代理：本人 → 代理人。兩邊都要是能操作的人類 */
export async function activeDelegations(
  orm: Orm,
  project: string,
  humans: ReadonlySet<string>,
  now: number,
  ctx?: Scope | null,
): Promise<Delegations> {
  const active = Object.create(null) as Delegations;
  for (const row of await (ctx ? cachedRows(orm, ctx) : readRows(orm))) {
    const owner = ownerOf(row);
    if (!humans.has(owner)) continue;
    const found = readDelegations(row.value).find(
      (item) =>
        item.toId !== owner &&
        humans.has(item.toId) &&
        (!item.project || item.project === project) &&
        stateOf(item, now) === "active",
    );
    if (found) active[owner] = found;
  }
  return active;
}
