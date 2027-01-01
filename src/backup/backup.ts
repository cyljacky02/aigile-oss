// 備份匯出與匯入：管理員在「成員與權限 › 系統」下載整個群組的資料，或在空站匯入
// 規則：
//   - 一個 JSON 檔：成員、專案、訊息、卡片、決策、技能、設定…；選填附件（訊息附件、專案文件）
//   - 不含任何登入用的東西：成員 Token、密碼雜湊、裝置登入、登入碼、邀請與救援連結、AI 接入連結
//   - 匯出、匯入都分批（每次一小段），單一請求不會太大、太久；網頁負責組成一個檔、再分批送回
//   - 匯入只在空站可用（只有你一位人類、沒有 AI、訊息、卡片、技能、文件）；先預覽數量再確認
//   - 匯入後你的登入（密碼、這台裝置）改掛到備份裡的管理員身上；其他人要你在「邀請」發重設登入連結，AI 要主人重發 Token
import { Hono, type Context } from "hono";
import type { ApiEnv, Person, RequestScope } from "../api.ts";
import { backupDocs } from "./backup-docs.ts";
import { backupExport } from "./backup-export.ts";
import { backupFinish } from "./backup-finish.ts";
import { backupLoad } from "./backup-load.ts";
import { backupRounds, type BackupDb } from "./backup-round.ts";

type Needs<Part extends (deps: never) => unknown> = Parameters<Part>[0];
interface Deps extends Omit<
  Needs<typeof backupExport> &
    Needs<typeof backupLoad> &
    Needs<typeof backupDocs> &
    Needs<typeof backupFinish>,
  "rounds" | "requireAccess" // 這些由這個檔自己準備
> {
  db: BackupDb;
  /** 管理員，而且整個站都看得到（backup-access.ts） */
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
}

export function siteBackup(deps: Deps) {
  const { orm, requireHuman, requireAdmin } = deps;
  const rounds = backupRounds(orm, requireHuman);
  const requireAccess = async (c: Context<ApiEnv>) => {
    const me = c.get("me");
    requireHuman(me);
    await requireAdmin(c.get("ctx"), me, "備份與匯入");
  };
  const shared = { ...deps, rounds, requireAccess };
  const routes = new Hono<ApiEnv>();
  for (const part of [backupExport, backupLoad, backupDocs, backupFinish])
    routes.route("/", part(shared));
  return { routes, restoring: rounds.current };
}
