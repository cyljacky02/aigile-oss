// 備份帶哪些表、哪些欄位、哪些設定。匯出（backup-export.ts）和匯入（backup-load.ts）用同一份
import { KEY_FINGERPRINT } from "../cloud/master-key.ts";
import { and, ilike, notLike } from "drizzle-orm";
import { file_chunks } from "../db/schema.ts";
import * as schema from "../db/schema.ts";
import { RESTORED_DOC_PREFIX } from "./restore-doc-storage.ts";

export const BACKUP_FORMAT = "aigile-backup";
export const BACKUP_FORMAT_VERSION = 1;

/** 匯出的資料表（順序＝匯入順序）。新增資料表時一定要放進 EXPORT_TABLES 或 SKIP_TABLES（backup-test 會檢查） */
export const EXPORT_TABLES = [
  "workspaces",
  "projects",
  "project_statuses",
  "project_templates",
  "project_identity_claims",
  "project_descriptions",
  "project_events",
  "audit_log",
  "app_settings",
  "participants",
  "workspace_members",
  "project_creation_requests",
  "project_preferences",
  "ai_state",
  "messages",
  "message_recipients",
  "notifications",
  "dms",
  "decision_resolutions",
  "cards",
  "card_log",
  "card_msgs",
  "card_links",
  "suggestions",
  "avatars",
  "avatar_proposals",
  "skills",
  "skill_allows",
  "skill_installs",
  "skill_syncs",
  "skill_uses",
  "join_requests",
  "doc_folders",
  "docs",
  "card_attachments",
  "files",
  "file_audit",
  "file_chunks",
  "kb_chunks",
  "kb_pages",
  "human_intro_fields",
  "human_intro_suggestions",
  "human_intro_notices",
  "human_intro_profile_notices",
  "card_reviews",
  "review_change_sets",
  "ai_models",
  "model_connections",
  "cloud_agents",
  "approvals",
  "card_steps",
  "batches",
  "batch_versions",
  "card_exceptions",
  "card_flows",
  "card_step_events",
  "card_sizes",
] as const satisfies (keyof typeof schema)[];
export type ExportTable = (typeof EXPORT_TABLES)[number];

/**
 * 不匯出：登入用的（Token、密碼雜湊、裝置、登入碼、邀請、救援連結、登入通知、失敗次數）、
 * 這個站自己的（套過哪些資料庫升級、啟動器、排隊中的工作）、會過期的程式差異內容。
 * 目錄身分綁定由新站管理員驗證後重新建立；access_grants 由成員資料重新投影
 */
export const SKIP_TABLES = [
  "review_change_parts",
  "devices",
  "invites",
  "pair_codes",
  "credentials",
  "login_fails",
  "rescue_links",
  "account_notices",
  "schema_migrations",
  "cloud_runs",
  "launchers",
  "launcher_pair_codes",
  "launcher_regs",
  "launcher_jobs",
  "launcher_pair_failures",
  "launcher_browser_requests",
  "launcher_folders",
  "launcher_pair_workspaces",
  "launcher_folder_removals",
  "flow_runs",
  "flow_deliveries",
  "directory_identities",
  "push_subscriptions",
  "access_grants",
];

type Columns = Partial<Record<ExportTable, string[]>>;
/** 不含附件時整張不帶（kb_chunks 是文件內容，沒文件就不帶） */
const FILE_TABLES: ExportTable[] = [
  "docs",
  "card_attachments",
  "files",
  "kb_chunks",
];
/** 存位元組的欄位，在備份裡是 { $b64 } */
const BINARY: Columns = {
  avatars: ["data"],
  avatar_proposals: ["data"],
  file_chunks: ["data"],
};
/** 不帶的欄位，匯入時也不收 */
const LEFT_OUT: Columns = {
  participants: ["token", "token_expires_at"], // 匯入時換新：Token 隨機、已過期
  // 金鑰用舊站的主密鑰加密，新站解不開，管理員要重貼（狀態回到「還沒測試」）
  model_connections: [
    "key_enc",
    "key_last4",
    "status",
    "last_test",
    "last_test_at",
    "notified_at",
  ],
  cloud_agents: ["token_enc"], // 雲端 AI 第一次跑時自己重發
};
/** 每頁幾列：大欄位的表少一點（技能一列最多 1 MB、file_chunks 一列 512 KB、知識頁最多 2 萬字、頭像是圖片） */
const PAGE = 500;
const PAGES: Partial<Record<ExportTable, number>> = {
  file_chunks: 1,
  skills: 4,
  avatar_proposals: 5,
  avatars: 20,
  kb_pages: 50,
};
/** 卡片指向別張卡的欄位。那張卡可能還沒匯入，先記在這種設定裡，收尾時再接上 */
export const CARD_POINTERS = {
  parent_seq: "restore_parent",
  release_card_seq: "restore_release",
} as const;
/** 一次性的連結、用舊站主密鑰加密的、鎖、還沒送出的通知、這個站自己的標記 */
const LOCAL_KINDS = [
  RESTORED_DOC_PREFIX,
  ...Object.values(CARD_POINTERS).map((kind) => `${kind}:`),
  "olink:",
  "repokeys:",
  "must_change_cred:",
  "relogin:",
  "unblockq:",
  "lock:",
  "flowExt:",
  "flowExtStat:",
  "launcherScripts:",
  "rescue_scope:",
];
const LOCAL_SETTINGS = [
  "people_ver",
  "restore_state",
  "restore_generation",
  "project_claims_activation",
  "update_check",
  KEY_FINGERPRINT,
];
export const isLocalSetting = (key: string) =>
  LOCAL_SETTINGS.includes(key) ||
  LOCAL_KINDS.some((prefix) => key.startsWith(prefix));

export const isExported = (name: unknown): name is ExportTable =>
  EXPORT_TABLES.some((table) => table === name);
export const isIncluded = (name: ExportTable, withFiles: boolean) =>
  withFiles || !FILE_TABLES.includes(name);
/** 不含附件時，技能包還是要帶。專案文件另外一份一份匯出，不在這裡 */
export function rowsIncluded(name: ExportTable, withFiles: boolean) {
  if (name !== "file_chunks") return undefined;
  const { file_id } = file_chunks;
  return withFiles
    ? and(notLike(file_id, "docs/%"), notLike(file_id, "restore-docs/%"))
    : ilike(file_id, "skillpack\\_%");
}
export const pageOf = (name: ExportTable) => PAGES[name] ?? PAGE;
export const isLeftOut = (name: ExportTable, column: string) =>
  !!LEFT_OUT[name]?.includes(column);
export const isBinary = (name: ExportTable, column: string) =>
  !!BINARY[name]?.includes(column);

const CHUNK = 0x8000;
export function toBase64(bytes: Uint8Array) {
  let text = "";
  for (let i = 0; i < bytes.length; i += CHUNK)
    text += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(text);
}
export function fromBase64(text: string) {
  const found = atob(text);
  const bytes = new Uint8Array(found.length);
  for (let i = 0; i < found.length; i++) bytes[i] = found.charCodeAt(i);
  return bytes;
}
