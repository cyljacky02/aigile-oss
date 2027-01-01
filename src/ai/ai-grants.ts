// 長期授權：所屬的人先同意 AI 可以自己做的事，不用每次問。存在 app_settings 的 grants:<AI>
import { Hono } from "hono";
import { invalid, type ApiEnv, type Person, type ReadJson } from "../api.ts";

const TAIPEI_MS = 8 * 3600_000;
/** 只有部署可以長期授權 */
const ITEMS = [
  {
    key: "deploy",
    label: "部署到正式環境",
    note: "自測全過才部署；不含資料庫遷移",
  },
];
export const ALWAYS_ASK =
  "git commit（未開審查且流程未免核准時）、push、merge、正式資料庫遷移";
export const NEVER_GRANT = "刪除資料、對外發布、付費、上傳客戶個資、改別人的卡";

export interface SavedGrants {
  items: string[];
  /** 到什麼時候；null 是不限 */
  until: string | null;
  updatedAt: string;
  by: string;
}
interface Deps {
  readJson: ReadJson;
  nowIso(): string;
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  requireHuman(me: Person): void;
  /** 自己名下的 AI；不是就丟錯 */
  myAi(me: Person, id: string): Promise<Person>;
}

export const grantsKey = (aiId: string) => `grants:${aiId}`;
/** 現在有效的授權；過期就是空的 */
export function activeGrants(saved: SavedGrants | null | undefined) {
  const isExpired = !!saved?.until && Date.parse(saved.until) <= Date.now();
  const items = isExpired
    ? []
    : ITEMS.filter(({ key }) => saved?.items?.includes(key));
  return { items, until: items.length ? (saved?.until ?? null) : null };
}
/** 本季底（台灣時間）、30 天、不限 */
function readUntil(value: unknown) {
  const now = Date.now();
  if (value === "none") return null;
  if (value === "30d") return new Date(now + 30 * 86400_000).toISOString();
  if (value === "quarter") {
    const today = new Date(now + TAIPEI_MS);
    const nextQuarter = Math.floor(today.getUTCMonth() / 3) * 3 + 3;
    const start = Date.UTC(today.getUTCFullYear(), nextQuarter, 1);
    return new Date(start - TAIPEI_MS - 1).toISOString();
  }
  throw invalid("until 只能是 quarter（本季底）、30d（30 天）、none（不限）");
}

export function aiGrants({
  readJson,
  nowIso,
  getJson,
  setJson,
  requireHuman,
  myAi,
}: Deps) {
  const readSaved = async ({ id }: Pick<Person, "id">) =>
    (await getJson(grantsKey(id))) as SavedGrants | null;
  const read = async (ai: Pick<Person, "id">) =>
    activeGrants(await readSaved(ai));
  const view = (saved: SavedGrants | null) => ({
    ...activeGrants(saved),
    grantable: true,
    choices: ITEMS,
    alwaysAsk: ALWAYS_ASK,
    never: NEVER_GRANT,
    saved: saved
      ? {
          items: saved.items,
          until: saved.until,
          updatedAt: saved.updatedAt,
        }
      : null,
  });

  const routes = new Hono<ApiEnv>()
    .get("/api/my-ais/:id/grants", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const ai = await myAi(me, c.req.param("id"));
      return c.json(view(await readSaved(ai)));
    })
    .put("/api/my-ais/:id/grants", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const ai = await myAi(me, c.req.param("id"));
      const body = await readJson(c.req.raw);
      const given: unknown = body.items ?? [];
      if (!Array.isArray(given)) throw invalid("items 需為陣列");
      const items = [...new Set(given.map(String))];
      const known = ITEMS.map(({ key }) => key);
      if (items.some((item) => !known.includes(item)))
        throw invalid(
          `items 只能是 ${known.join("、")}；${ALWAYS_ASK}每次問，${NEVER_GRANT}不能長期授權`,
        );
      if (body.other) throw invalid("長期授權不開放自填項目");
      const saved: SavedGrants = {
        items,
        until: readUntil(body.until ?? "quarter"),
        updatedAt: nowIso(),
        by: me.id,
      };
      await setJson(grantsKey(ai.id), saved);
      return c.json(view(saved));
    });
  return { routes, read };
}
