// 管理頁「有新版本」：管理員打開成員與權限時，查此 fork 的最新 release
// - 一天最多查一次，結果存 app_settings 的 update_check（多台機器共用）；查不到就不顯示，不影響使用
// - 環境變數 UPDATE_CHECK=0 關掉；只有管理員看得到
// - 測試不連 GitHub：createApp 的 config.updateFetch 換成假的 fetch
import { Hono } from "hono";
import type { ApiEnv, Person, RequestScope } from "./api.ts";
import { saveSetting } from "./app-settings.ts";
import type { Orm } from "./db/client.ts";
import { readSetting } from "./access/permission-lists.ts";
import { APP_VERSION, cmpVersion } from "./version.ts";

export const UPDATE_REPO = "cyljacky02/aigile-oss";
const KEY = "update_check";
const DAY_MS = 24 * 3600_000;
const TIMEOUT_MS = 5000;
const MAX_NAME = 120;

interface Release {
  version: string;
  name: string;
  url: string;
}
interface Checked {
  at: number;
  latest: Release | null;
  /** 查不到：畫面寫「查不到」，不寫「已經是最新版」 */
  failed: boolean;
}
export interface UpdateConfig {
  updateCheck?: unknown;
  updateFetch?: typeof fetch;
}
interface Deps {
  orm: Orm;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  requireHuman(me: Person): void;
  config: UpdateConfig;
}

/** 候選版（2.1.0-rc.1）看到同號的正式版（2.1.0）也算有新版 */
export function isNewer(version: string, current: string = APP_VERSION) {
  const order = cmpVersion(version, current);
  const isFinal = current.includes("-") && !version.includes("-");
  return order > 0 || (order === 0 && isFinal);
}

export function updateCheck({ orm, requireAdmin, requireHuman, config }: Deps) {
  const { updateCheck: setting, updateFetch } = config;
  const isOn = !(setting === false || String(setting ?? "") === "0");
  const fetchRelease: typeof fetch =
    updateFetch || ((...args) => fetch(...args));

  async function load() {
    try {
      const saved = await readSetting(orm, KEY);
      return JSON.parse(saved || "null") as Checked | null;
    } catch {
      return null;
    }
  }
  /** 沒有正式的發行版，latest 是 null */
  async function readLatest(): Promise<Omit<Checked, "at">> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      const response = await fetchRelease(
        `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`,
        {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "aigile-switch-update-check",
          },
          signal: abort.signal,
        },
      );
      if (!response.ok) return { latest: null, failed: true };
      const release = (await response.json()) as Record<string, unknown>;
      const version = String(release.tag_name || "").replace(/^v/, "");
      if (
        !/^\d+\.\d+\.\d+/.test(version) ||
        release.draft ||
        release.prerelease
      )
        return { latest: null, failed: false };
      const page = String(release.html_url || "");
      const latest = {
        version,
        name: String(release.name || "").slice(0, MAX_NAME),
        url: page.startsWith("https://github.com/")
          ? page
          : `https://github.com/${UPDATE_REPO}/releases`,
      };
      return { latest, failed: false };
    } catch {
      return { latest: null, failed: true };
    } finally {
      clearTimeout(timer);
    }
  }

  return new Hono<ApiEnv>().get("/api/admin/update-check", async (c) => {
    const me = c.get("me");
    requireHuman(me);
    await requireAdmin(c.get("ctx"), me, "看新版本");
    if (!isOn) return c.json({ enabled: false, current: APP_VERSION });
    let checked = await load();
    if (!checked || !(Date.now() - Number(checked.at) < DAY_MS)) {
      const found = await readLatest();
      checked = { at: Date.now(), ...found }; // 查不到也記下時間：一天內不重查
      await saveSetting(orm, KEY, JSON.stringify(checked));
    }
    const { at, latest, failed } = checked;
    return c.json({
      enabled: true,
      current: APP_VERSION,
      checkedAt: new Date(Number(at)).toISOString(),
      ...(failed ? { failed: true } : {}),
      ...(latest && isNewer(latest.version) ? { newer: latest } : {}),
    });
  });
}
