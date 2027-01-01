// 專案的程式庫：網址、分支、讀取金鑰。
// 金鑰加密後另外存，跟著網址走；任何回應都只說「有沒有設定」，只有伺服器去讀程式庫時才解開
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import { readJsonOf } from "../app-settings.ts";
import type { Orm } from "../db/client.ts";
import { app_settings } from "../db/schema.ts";

const MAX_REPOSITORIES = 5;
const NO_SECRETS =
  "連結裡不要放帳號密碼或 Token，只放網址；私有庫的唯讀金鑰請填在「讀取金鑰」欄";

export interface Repository {
  name: string;
  url: string;
  branch: string;
  primary: boolean;
}
/** 主要的那個，加上全部 */
export type Repositories = Partial<Repository> & { items: Repository[] };
/** repo:<專案>。舊資料只有一個，沒有 items */
type Saved = Partial<Repository> & { items?: Repository[] };
/** repokeys:<專案>：正規化的網址 → 加密的金鑰 */
type Keys = Record<string, { enc: string; at: string; by: string } | undefined>;
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  /** 管理員或這個專案的負責人；denied：不是的時候要說的話 */
  openForLead(
    ctx: RequestScope,
    me: Person,
    id: string,
    denied: (projectName: string) => string,
  ): Promise<{ id: string }>;
  projectsOf(person: Person): string[];
  record(project: string, me: Person, text: string): Promise<void>;
  encrypt(text: string): Promise<string>;
  decrypt(text: string): Promise<string>;
  respond(ctx: RequestScope): Promise<object>;
}

/** 同一個程式庫的不同寫法 */
const canonical = (url: string) =>
  url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();

function readLocation(body: Record<string, unknown>) {
  const url = String(body.url ?? "").trim();
  const branch = String(body.branch ?? "").trim();
  if (!url) {
    if (branch) throw invalid("有分支就要填程式庫連結");
    return { url, branch };
  }
  if (url.length > 300) throw invalid("程式庫連結最多 300 字");
  const parsed = URL.parse(url);
  if (!parsed)
    throw invalid("程式庫連結要是完整網址，例如 https://github.com/帳號/專案");
  if (!["https:", "http:"].includes(parsed.protocol))
    throw invalid("程式庫連結要用 https:// 開頭");
  if (
    parsed.username ||
    parsed.password ||
    url.includes("@") ||
    /(token|key|secret|pass(word|wd)?|auth|sig)=/i.test(parsed.search) ||
    /(ghp_|gho_|ghs_|ghu_|github_pat_|glpat-)/i.test(url)
  )
    throw invalid(NO_SECRETS);
  if (branch && !/^[\w./-]{1,100}$/.test(branch))
    throw invalid("分支只能用英文、數字、. _ / -（最多 100 字）");
  return { url, branch };
}
function readKey(value: unknown) {
  if (value === undefined || value === null || value === "") return "";
  const key = typeof value === "string" ? value.trim() : "";
  if (key.length > 255 || !/^[!-~]+$/.test(key))
    throw invalid("讀取金鑰格式不對（不能有空白或中文，最多 255 字）");
  return key;
}
/** 對金鑰做什麼：填了＝設定或換新；clear＝清除；都沒有＝照舊 */
interface KeyChange {
  set: string;
  clear: boolean;
}
function readItems(given: unknown) {
  if (!Array.isArray(given) || given.length > MAX_REPOSITORIES)
    throw invalid("最多 5 個程式庫");
  const names = new Set<string>();
  const items = given.map((item): Repository & { key: KeyChange } => {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.url !== "string" ||
      typeof item.primary !== "boolean"
    )
      throw invalid("程式庫格式錯誤");
    const location = readLocation(item);
    if (!location.url) throw invalid("請填程式庫連結");
    if (item.name != null && typeof item.name !== "string")
      throw invalid("請填程式庫名稱");
    const name = (item.name || "").trim();
    if (given.length > 1 && !name) throw invalid("多個程式庫都需要名稱");
    if (names.has(name)) throw invalid("程式庫名稱不能重複");
    names.add(name);
    const { clearReadKey: clear } = item;
    if (clear !== undefined && typeof clear !== "boolean")
      throw invalid("clearReadKey 要是 true 或 false");
    const key = { set: readKey(item.readKey), clear: clear === true };
    return { ...location, name, primary: item.primary, key };
  });
  if (items.length && items.filter(({ primary }) => primary).length !== 1)
    throw invalid("請選一個主要程式庫");
  return items;
}
/** 同一個程式庫可以列好幾次（不同分支），金鑰只有一把：先合併，互相衝突就擋 */
function mergeKeyChanges(items: (Repository & { key?: KeyChange })[]) {
  const merged = new Map<string, KeyChange & { label: string }>();
  for (const { name, url, key } of items) {
    const id = canonical(url);
    const change = merged.get(id) ?? {
      label: name || url,
      set: "",
      clear: false,
    };
    if (key?.set) {
      if (change.set && change.set !== key.set)
        throw invalid(
          `「${change.label}」同一個程式庫的幾列填了不同的讀取金鑰，請只填一把`,
        );
      change.set = key.set;
    }
    if (key?.clear) change.clear = true;
    if (change.set && change.clear)
      throw invalid(
        `「${change.label}」同一個程式庫不能一列設定、另一列清除讀取金鑰`,
      );
    merged.set(id, change);
  }
  return merged;
}
function listed(saved: Saved): Repositories | null {
  const { url, branch } = saved;
  const items =
    saved.items ||
    (url ? [{ name: "", url, branch: branch || "", primary: true }] : []);
  return items.length
    ? { ...items.find(({ primary }) => primary), items }
    : null;
}

export function projectRepositories({
  orm,
  readJson,
  nowIso,
  getJson,
  setJson,
  openForLead,
  projectsOf,
  record,
  encrypt,
  decrypt,
  respond,
}: Deps) {
  /** 有程式庫的專案 */
  async function readAll(): Promise<Record<string, Repositories>> {
    const saved = [...(await readJsonOf<Saved>(orm, "repo"))];
    return Object.fromEntries(
      saved.flatMap(([project, value]) => {
        const found = listed(value);
        return found ? [[project, found]] : [];
      }),
    );
  }
  async function readFor(person: Person) {
    const all = await readAll();
    return Object.fromEntries(
      projectsOf(person)
        .filter((project) => all[project])
        .map((project) => [project, all[project]]),
    );
  }
  const keysKey = (project: string) => `repokeys:${project}`;
  async function readKeys(project: string): Promise<Keys> {
    const saved = await getJson(keysKey(project));
    return saved && typeof saved === "object" && !Array.isArray(saved)
      ? (saved as Keys)
      : {};
  }
  /** 解開的讀取金鑰；沒設是空字串 */
  async function keyOf(project: string, url: string) {
    const saved = (await readKeys(project))[canonical(url)];
    if (!saved?.enc) return "";
    try {
      return await decrypt(saved.enc);
    } catch {
      throw new Error("讀取金鑰解不開（主密鑰換過或遺失），請到程式庫設定重填");
    }
  }
  /** 這個專案的這個網址有沒有設金鑰 */
  async function keyLookup() {
    const all = await readJsonOf<Keys>(orm, "repokeys");
    return (project: string, url: string) =>
      Object.hasOwn(all.get(project) ?? {}, canonical(url));
  }
  /** 沒列到的程式庫，金鑰一起丟掉，不會被送到別的程式庫 */
  async function saveKeys(
    me: Person,
    project: string,
    changes: ReturnType<typeof mergeKeyChanges>,
  ) {
    const before = await readKeys(project);
    const next: Keys = {};
    const notes: string[] = [];
    for (const [url, { label, set, clear }] of changes) {
      const had = before[url];
      if (set) {
        next[url] = { enc: await encrypt(set), at: nowIso(), by: me.id };
        notes.push(`${me.name} ${had ? "更換" : "設定"}「${label}」的讀取金鑰`);
      } else if (clear) {
        if (had) notes.push(`${me.name} 清除「${label}」的讀取金鑰`);
      } else if (had) next[url] = had;
    }
    if (Object.keys(next).length) await setJson(keysKey(project), next);
    else
      await orm
        .delete(app_settings)
        .where(eq(app_settings.key, keysKey(project)));
    return notes;
  }

  const routes = new Hono<ApiEnv>().put("/api/projects/:id/repo", async (c) => {
    const me = c.get("me");
    const ctx = c.get("ctx");
    const { id } = await openForLead(
      ctx,
      me,
      c.req.param("id"),
      (name) => `只有群組管理員或「${name}」的專案負責人能改程式庫設定。`,
    );
    const body = await readJson(c.req.raw);
    let given: (Repository & { key?: KeyChange })[];
    if (body.items === undefined) {
      const only = readLocation(body);
      given = only.url ? [{ ...only, name: "", primary: true }] : [];
      if (((await readAll())[id]?.items.length ?? 0) > 1)
        throw invalid("這個專案有多個程式庫，請以清單更新");
    } else given = readItems(body.items);
    const changes = mergeKeyChanges(given);
    const items = given.map(({ url, branch, name, primary }) => ({
      url,
      branch,
      name,
      primary,
    }));
    const main = items.find(({ primary }) => primary);
    const notes = await saveKeys(me, id, changes);
    await setJson(`repo:${id}`, {
      ...(main ?? { url: "", branch: "" }),
      items,
      updatedAt: nowIso(),
      by: me.id,
    });
    const branch = main?.branch ? `（分支 ${main.branch}）` : "";
    await record(
      id,
      me,
      main
        ? `${me.name} 設定程式庫：${main.url}${branch}`
        : `${me.name} 清除程式庫連結`,
    );
    for (const note of notes) await record(id, me, note);
    return c.json(await respond(ctx));
  });
  return { routes, readAll, readFor, keyOf, keyLookup };
}
