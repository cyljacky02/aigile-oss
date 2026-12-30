// 資料庫結構的唯一來源。改這裡之後執行 npm run db:schema，重新產生 src/schema.sql，並在 migrations/ 加一個升級檔（見 CONTRIBUTING.md）。
// 函式、觸發器、view 和起始資料在 extras.sql。每張表另外有自動流水號 rowid（產生時加上），不列在這裡，查詢才不會帶出來。
// text() 一律照位元組比較（COLLATE "C"），跟資料庫的語系設定無關；Drizzle 沒有這種寫法，也是產生時加上。
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  customType,
  foreignKey,
  index,
  pgTable,
  pgView,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/** 比對不分大小寫 */
const nocase = customType<{ data: string }>({
  dataType: () => "text COLLATE nocase",
});
const bytea = customType<{ data: Uint8Array }>({ dataType: () => "bytea" });
/** 存成文字的 JSON，讀寫時自動轉換；Content 是內容的結構 */
const json = <Content>() =>
  customType<{ data: Content; driverData: string }>({
    dataType: () => "text",
    toDriver: (value) => JSON.stringify(value),
    fromDriver: (value) => JSON.parse(value) as Content,
  })();

export const VISIBILITIES = ["open", "review", "private"] as const;
/** 看板的一欄 */
export interface BoardColumn {
  name: string;
  category: "待整理" | "待處理" | "進行中" | "受阻" | "待確認" | "已完成";
  color: string;
}

/** 私訊自己的 AI：只有人類與他名下的 AI 兩方；不進群組訊息 */
export const dms = pgTable(
  "dms",
  {
    seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    id: text().notNull(),
    human_id: text().notNull(),
    ai_id: text().notNull(),
    from_id: text().notNull(),
    text: text().notNull(),
    project: text(),
    request_id: text().notNull(),
    created_at: text().notNull(),
  },
  (table) => [
    index("idx_dms_pair").on(table.human_id, table.ai_id, table.seq),
    unique("dms_id_key").on(table.id),
    unique("dms_from_id_request_id_key").on(table.from_id, table.request_id),
  ],
);

/** 上傳文件（需求 v1.1，方案 B）：中繼資料 */
export const files = pgTable(
  "files",
  {
    id: text().primaryKey().notNull(),
    uploader_id: text().notNull(),
    workspace_id: text().default("default").notNull(),
    name: text().notNull(),
    ext: text().notNull(),
    mime: text().notNull(),
    size: bigint({ mode: "number" }).notNull(),
    sha256: text().notNull(),
    declared: bigint({ mode: "number" }).notNull(), // 上傳者已聲明不含程式碼與客戶個資
    message_id: text(), // 自動發出的群組訊息
    created_at: text().notNull(),
    expires_at: bigint({ mode: "number" }).notNull(), // 毫秒；超過即視為不存在並由排程清除
    deleted_at: text(),
    deleted_by: text(), // participantId，或 system（到期清除）
  },
  (table) => [
    index("idx_files_active").on(table.deleted_at, table.expires_at),
    index("idx_files_message").on(table.message_id),
  ],
);

/** 一則訊息多個檔 稽核：上傳、下載、刪除、拒絕、到期清除 */
export const file_audit = pgTable(
  "file_audit",
  {
    id: text().primaryKey().notNull(),
    file_id: text(),
    workspace_id: text().default("default").notNull(),
    action: text().notNull(), // upload | download | delete | reject | expire
    actor_id: text(),
    actor_kind: text(), // human | ai | system
    at: text().notNull(),
    name: text(),
    size: bigint({ mode: "number" }),
    sha256: text(),
    declared: bigint({ mode: "number" }),
    detail: text(), // 拒絕原因等
  },
  (table) => [
    index("idx_file_audit_at").on(table.at),
    index("idx_file_audit_workspace_at").on(table.workspace_id, table.at),
  ],
);

/** AI 產的頭像提案：只在私訊顯示，被產圖的人類按「套用」才換；24 小時沒按作廢、圖刪掉 */
export const avatar_proposals = pgTable(
  "avatar_proposals",
  {
    id: text().primaryKey().notNull(),
    human_id: text().notNull(),
    ai_id: text().notNull(),
    dm_id: text(),
    mime: text(),
    data: bytea(),
    status: text().default("pending").notNull(),
    created_at: bigint({ mode: "number" }).notNull(),
    decided_at: bigint({ mode: "number" }),
  },
  (table) => [index("idx_avprop_status").on(table.status, table.created_at)],
);

/** 頭像圖片（256×256，網頁裁切後上傳；不會過期）。participant_id 為 prev:<id> 的列＝套用提案前的上一張 */
export const avatars = pgTable("avatars", {
  participant_id: text().primaryKey().notNull(),
  mime: text().notNull(),
  data: bytea().notNull(),
  updated_at: text().notNull(),
});

/** 「等你決定」清單：人類按「已處理」的紀錄 */
export const decision_resolutions = pgTable("decision_resolutions", {
  message_id: text().primaryKey().notNull(),
  resolved_by: text().notNull(),
  resolved_at: text().notNull(),
});

/** 工作卡片（第一階段）：顯示編號 C-(seq+100) */
export const cards = pgTable(
  "cards",
  {
    seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    uid: text().notNull(),
    type: text().default("工作").notNull(),
    title: text().notNull(),
    reason: text().default("").notNull(),
    owner_id: text(),
    status: text().default("待整理").notNull(),
    next: text().default("").notNull(),
    blocker: text().default("").notNull(),
    wait_for_id: text(),
    criteria: text().default("").notNull(),
    created_by: text().notNull(),
    request_id: text(),
    done_by: text(),
    done_at: text(),
    verified_by: text(),
    verified_at: text(),
    decider_id: text(), // 決策卡片：指定決策者、提案人（decider_id、proposer_id）
    proposer_id: text(),
    question: text().default("").notNull(),
    recommendation: text().default("").notNull(),
    options: text().default("").notNull(), // 選項，JSON 陣列
    impact: text().default("").notNull(),
    after_next: text().default("").notNull(),
    decision_result: text(),
    decision_by: text(),
    decision_at: text(),
    decision_note: text().default("").notNull(),
    project: text().default("").notNull(), // 所屬專案（寫入時一定帶）
    proj_no: bigint({ mode: "number" }), // 專案內連號（顯示 MAIN-12）
    parent_seq: bigint({ mode: "number" }),
    is_release: bigint({ mode: "number" }).default(0).notNull(),
    release_card_seq: bigint({ mode: "number" }),
    status_id: bigint({ mode: "number" }),
    board_order: bigint({ mode: "number" }).default(0).notNull(), // 欄內順序，大的在上面
    board_moved_at: text(), // 最近一次手動排序（增量同步用）
    version: bigint({ mode: "number" }).default(1).notNull(),
    created_at: text().notNull(),
    updated_at: text().notNull(),
  },
  (table) => [
    index("idx_cards_parent").on(table.parent_seq),
    uniqueIndex("idx_cards_proj_no").on(table.project, table.proj_no),
    index("idx_cards_release").on(table.release_card_seq),
    index("idx_cards_release_project").on(table.project, table.is_release),
    uniqueIndex("idx_cards_request").on(table.created_by, table.request_id),
    index("idx_cards_board_order").on(table.project, table.board_order),
    index("idx_cards_board_moved").on(table.board_moved_at),
    index("idx_cards_status").on(table.status),
    index("idx_cards_updated").on(table.updated_at),
    foreignKey({
      columns: [table.parent_seq],
      foreignColumns: [table.seq],
      name: "cards_parent_seq_fkey",
    }),
    foreignKey({
      columns: [table.release_card_seq],
      foreignColumns: [table.seq],
      name: "cards_release_card_seq_fkey",
    }).onDelete("set null"),
    unique("cards_uid_key").on(table.uid),
  ],
);

/** AI 建議（第三階段）：AI 想改別人的卡片或替別人建卡片時，只能提建議，由人類採用或略過 */
export const suggestions = pgTable(
  "suggestions",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    kind: text().notNull(), // create | status
    from_id: text().notNull(),
    card_seq: bigint({ mode: "number" }), // status 建議針對的卡片
    payload: text().notNull(), // JSON：create 的卡片欄位，或 status 的 { to, waitForId }
    basis_message_id: text(),
    why: text().default("").notNull(),
    request_id: text(),
    state: text().default("pending").notNull(), // pending | applied | skipped
    created_at: text().notNull(),
    resolved_by: text(),
    resolved_at: text(),
    result_card_seq: bigint({ mode: "number" }),
  },
  (table) => [
    uniqueIndex("idx_suggestions_request").on(table.from_id, table.request_id),
    index("idx_suggestions_state").on(table.state, table.id),
  ],
);

/** AI 工作記憶：每個 AI 一列，JSON 文字，內容相同就不重寫 */
export const ai_state = pgTable("ai_state", {
  participant_id: text().primaryKey().notNull(),
  state: text().notNull(),
  updated_at: text().notNull(),
});

/** 專案清單：id 沿用既有專案名稱，改名只改 name */
export const projects = pgTable(
  "projects",
  {
    id: text().primaryKey().notNull(),
    name: text().notNull(),
    archived: bigint({ mode: "number" }).default(0).notNull(),
    created_by: text(),
    created_at: text().notNull(),
    workspace_id: text().default("default").notNull(),
    visibility: text().default("review").notNull(),
    board_revision: bigint({ mode: "number" }).default(0).notNull(),
    deleted_at: text(),
    deleted_by: text(),
    purge_at: text(),
    paused_ais: text(),
    purged_at: text(),
  },
  (table) => [
    index("idx_projects_purge_due")
      .on(table.purge_at, table.id)
      .where(sql`((deleted_at IS NOT NULL) AND (purged_at IS NULL))`),
    index("idx_projects_recovery").on(table.workspace_id, table.purge_at),
  ],
);

export const project_statuses = pgTable(
  "project_statuses",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    project: text().notNull(),
    name: text().notNull(),
    category: text().notNull(),
    position: bigint({ mode: "number" }).notNull(),
    color: text().notNull(),
  },
  (table) => [
    index("idx_project_statuses_order").on(
      table.project,
      table.position,
      table.id,
    ),
    unique("project_statuses_project_name_key").on(table.project, table.name),
  ],
);

export const workspaces = pgTable("workspaces", {
  id: text().primaryKey().notNull(),
  name: text().default("").notNull(),
  create_projects: text().default("admins").notNull(),
  revision: bigint({ mode: "number" }).default(0).notNull(),
  delete_own_messages: text().default("members").notNull(),
  recovery_days: bigint({ mode: "number" }).default(30).notNull(),
  recovery_days_override: bigint({ mode: "number" }),
});

export const audit_log = pgTable(
  "audit_log",
  {
    seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    workspace_id: text().notNull(),
    project: text(),
    actor_id: text(),
    actor_account_id: text(),
    action: text().notNull(),
    target_id: text(),
    detail: json<unknown>()
      .default(sql`'{}'`)
      .notNull(),
    at: text().notNull(),
  },
  (table) => [
    index("idx_audit_project").on(table.project, table.seq),
    index("idx_audit_workspace").on(table.workspace_id, table.seq),
  ],
);

export const project_creation_requests = pgTable(
  "project_creation_requests",
  {
    id: text().primaryKey().notNull(),
    workspace_id: text().notNull(),
    requester_id: text().notNull(),
    request_id: text().notNull(),
    name: text().notNull(),
    reason: text().default("").notNull(),
    spec: text().notNull(),
    status: text().default("pending").notNull(),
    project_id: text(),
    decided_by: text(),
    decided_account_id: text(),
    decided_reason: text(),
    decided_at: text(),
    created_at: text().notNull(),
  },
  (table) => [
    index("idx_project_creation_inbox").on(
      table.workspace_id,
      table.status,
      table.created_at,
    ),
    uniqueIndex("idx_project_creation_open")
      .on(table.workspace_id, table.requester_id, table.name)
      .where(sql`(status = 'pending'::text)`),
    unique(
      "project_creation_requests_workspace_id_requester_id_request_key",
    ).on(table.workspace_id, table.requester_id, table.request_id),
  ],
);

export const project_templates = pgTable(
  "project_templates",
  {
    id: text().primaryKey().notNull(),
    workspace_id: text().notNull(),
    name: text().notNull(),
    visibility: text({ enum: VISIBILITIES }).notNull(),
    statuses_json: json<BoardColumn[]>().notNull(),
    retired_at: text(),
  },
  (table) => [
    index("idx_project_templates_active")
      .on(table.workspace_id, table.name, table.id)
      .where(sql`(retired_at IS NULL)`),
  ],
);

/** 新站不帶專案；第一次啟動時自動建「預設專案」 專案異動紀錄：建立、改名、封存、還原、成員加入／移除 */
export const project_events = pgTable(
  "project_events",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    project_id: text().notNull(),
    at: text().notNull(),
    actor_id: text(),
    text: text().notNull(),
  },
  (table) => [index("idx_project_events").on(table.project_id, table.id)],
);

/** 系統設定。isolation_since＝隔離起算時間，之前的舊訊息兩邊都看得到（當跨專案頻道） */
export const app_settings = pgTable("app_settings", {
  key: text().primaryKey().notNull(),
  value: text().notNull(),
});

/** 新登入：邀請連結、裝置、8 位數配對碼 */
export const devices = pgTable(
  "devices",
  {
    reauth_at: bigint({ mode: "number" }),
    login_provider: text().default("local").notNull(),
    id: text().primaryKey().notNull(),
    participant_id: text().notNull(),
    token_hash: text().notNull(), // 裝置登入（dv_ 開頭）的 SHA-256，不存原文
    label: text().default("").notNull(), // 瀏覽器 · 系統
    created_at: bigint({ mode: "number" }).notNull(),
    last_used_at: bigint({ mode: "number" }).default(0).notNull(),
    expires_at: bigint({ mode: "number" }).notNull(), // 使用中自動展延
    revoked_at: bigint({ mode: "number" }), // 登出這台／重設登入
  },
  (table) => [
    index("idx_devices_participant").on(table.participant_id),
    unique("devices_token_hash_key").on(table.token_hash),
  ],
);

export const invites = pgTable(
  "invites",
  {
    id: text().primaryKey().notNull(),
    token_hash: text().notNull(), // 邀請連結的 SHA-256；重新產生時換掉
    name: text().notNull(),
    role: text().default("").notNull(),
    projects: text().default("").notNull(),
    participant_id: text(), // 有值＝重設登入（給既有成員）
    created_by: text().notNull(),
    created_at: bigint({ mode: "number" }).notNull(),
    expires_at: bigint({ mode: "number" }).notNull(), // 15 分鐘
    used_at: bigint({ mode: "number" }),
    used_by: text(),
    revoked_at: bigint({ mode: "number" }),
    workspace_id: text().default("default").notNull(),
    admission: text(),
  },
  (table) => [
    index("idx_invites_created").on(table.created_at),
    index("idx_invites_workspace_created").on(
      table.workspace_id,
      table.created_at,
    ),
    unique("invites_token_hash_key").on(table.token_hash),
  ],
);

export const pair_codes = pgTable("pair_codes", {
  code: text().primaryKey().notNull(), // 8 位數字，5 分鐘、一次性
  participant_id: text().notNull(),
  created_at: bigint({ mode: "number" }).notNull(),
  expires_at: bigint({ mode: "number" }).notNull(),
  used_at: bigint({ mode: "number" }),
});

/** 帳號密碼登入（只存加鹽慢雜湊）、同帳號輸錯鎖定、主機救援連結、只給本人看的安全通知 */
export const credentials = pgTable(
  "credentials",
  {
    participant_id: text().primaryKey().notNull(),
    username: text().notNull(), // 小寫；全群組不重複
    pwd_hash: text().notNull(), // pbkdf2-sha256$次數$鹽$雜湊
    updated_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [unique("credentials_username_key").on(table.username)],
);

export const login_fails = pgTable("login_fails", {
  username: text().primaryKey().notNull(), // 不存在的帳號也記，鎖不鎖不透露帳號有沒有人用
  count: bigint({ mode: "number" }).default(0).notNull(),
  last_at: bigint({ mode: "number" }).notNull(),
  locked_until: bigint({ mode: "number" }).default(0).notNull(),
});

export const rescue_links = pgTable(
  "rescue_links",
  {
    id: text().primaryKey().notNull(),
    token_hash: text().notNull(), // 只能由主機上的 npm run admin-rescue 產生
    participant_id: text().notNull(),
    created_by: text().default("").notNull(), // 主機使用者@主機名稱
    created_at: bigint({ mode: "number" }).notNull(),
    expires_at: bigint({ mode: "number" }).notNull(), // 15 分鐘
    used_at: bigint({ mode: "number" }),
    used_device: text(),
  },
  (table) => [unique("rescue_links_token_hash_key").on(table.token_hash)],
);

export const account_notices = pgTable(
  "account_notices",
  {
    id: text().primaryKey().notNull(),
    participant_id: text().notNull(),
    kind: text().notNull(), // password_login／rescue_login／rescue_link
    detail: text().default("").notNull(),
    created_at: bigint({ mode: "number" }).notNull(),
    read_at: bigint({ mode: "number" }),
  },
  (table) => [
    index("idx_account_notices").on(table.participant_id, table.created_at),
  ],
);

export const skills = pgTable(
  "skills",
  {
    id: text().primaryKey().notNull(), // sk_xxx，一個版本一列
    project: text().notNull(),
    name: text().notNull(), // 技能名稱＝資料夾名（小寫英數與 -）
    version: bigint({ mode: "number" }).notNull(),
    description: text().default("").notNull(),
    files: text().notNull(), // JSON [{ path, text }]
    sha256: text().notNull(),
    size: bigint({ mode: "number" }).notNull(),
    has_scripts: bigint({ mode: "number" }).default(0).notNull(), // 腳本檔數
    roles: text().default("[]").notNull(), // 給哪些角色的 AI（JSON，空＝全部）
    status: text().notNull(), // pending | published | rejected | superseded | removed
    uploaded_by: text().notNull(),
    uploaded_at: text().notNull(),
    reviewed_by: text(),
    reviewed_at: text(),
    review_note: text(),
  },
  (table) => [
    index("idx_skills_status").on(table.status, table.project),
    uniqueIndex("idx_skills_version").on(
      table.project,
      table.name,
      table.version,
    ),
  ],
);

/** 技能同步進度：每隻 AI 一列 */
export const skill_syncs = pgTable("skill_syncs", {
  ai_id: text().primaryKey().notNull(),
  requested_at: text(), // 主人按同步
  requested_by: text(),
  started_at: text(), // 同步工具開始（腳本回報）
  finished_at: text(), // 結束：ok 1 成功、0 失敗（last_line＝失敗的最後一行）
  ok: bigint({ mode: "number" }),
  last_line: text(),
  tool: text(), // claude／codex／other（叫醒私訊帶 --tool）
  setup_sha: text(), // 同步工具 aigile-setup.mjs 的 SHA-256（跟平台不同＝太舊）
});

/** 申請加入專案 */
export const join_requests = pgTable(
  "join_requests",
  {
    id: text().primaryKey().notNull(),
    project: text().notNull(),
    participant_id: text().notNull(),
    note: text().default("").notNull(),
    status: text().default("pending").notNull(), // pending | approved | rejected
    reason: text().default("").notNull(), // 拒絕原因（給申請人看）
    role: text().default("").notNull(), // 核准時選的角色
    read_only: bigint({ mode: "number" }).default(0).notNull(), // 核准時選唯讀
    decided_by: text(),
    decided_at: text(),
    created_at: text().notNull(),
  },
  (table) => [
    uniqueIndex("idx_join_pending")
      .on(table.project, table.participant_id)
      .where(sql`(status = 'pending'::text)`),
    index("idx_join_person").on(table.participant_id, table.created_at),
    index("idx_join_status").on(table.status, table.project),
  ],
);

/** 專案文件區：本體存 R2（本機用資料夾），這裡是目錄與中繼資料；資料夾最多兩層，刪除只標記 */
export const doc_folders = pgTable(
  "doc_folders",
  {
    id: text().primaryKey().notNull(),
    project: text().notNull(),
    parent_id: text(), // 空＝第一層
    name: text().notNull(),
    created_by: text(),
    created_at: text().notNull(),
    deleted_at: text(),
    deleted_by: text(),
  },
  (table) => [index("idx_doc_folders").on(table.project, table.deleted_at)],
);

/** 021 讀取成本：同名檢查 知識庫底層：文件抽出來的純文字分段（可重建）。每段約 1,000～2,000 字 */
export const kb_chunks = pgTable(
  "kb_chunks",
  {
    id: text().primaryKey().notNull(), // kbc_xxx
    project: text().notNull(),
    doc_id: text().notNull(), // docs.id
    idx: bigint({ mode: "number" }).notNull(), // 同一份文件的段落序號 0,1,2…
    section: text().default("").notNull(), // 標題路徑，例如「出貨流程 > 異常處理」「投影片第 3 頁」「工作表：代碼表」
    content: text().notNull(),
    doc_sha256: text().notNull(),
    created_at: text().notNull(),
  },
  (table) => [
    index("idx_kb_chunks").on(table.project, table.doc_id, table.idx),
  ],
);

/** 知識頁：AI 寫的 Markdown（每份文件一頁 source、跨文件主題 topic）。不需核准：status 只用 published／stale */
export const kb_pages = pgTable(
  "kb_pages",
  {
    id: text().primaryKey().notNull(), // kbp_xxx
    project: text().notNull(),
    kind: text().notNull(), // source | topic
    title: text().notNull(),
    summary: text().default("").notNull(), // 一行說明（≤ 120 字），總目錄用
    body: text().notNull(), // Markdown，≤ 20,000 字
    sources: text().default("[]").notNull(), // JSON：[{ docId, sha256, name }]
    status: text().notNull(), // published | stale
    author_id: text().notNull(), // 寫的 AI
    reviewed_by: text(), // 保留給之後的核准流程（reviewed_by、reviewed_at）
    reviewed_at: text(),
    card_id: text(), // 從哪張整理卡來的（專案卡號）
    notices: text().default("[]").notNull(), // JSON：整理 AI 發給 leader 的 [需確認] messageId（文件互相矛盾）
    stale_note: text(), // 為什麼可能過時（來源換版、刪除、被退回）（stale_note、stale_at）
    stale_at: text(),
    update_card: bigint({ mode: "number" }), // 正在更新這頁的卡（cards.seq）
    created_at: text().notNull(),
    updated_at: text().notNull(),
    deleted_at: text(),
    deleted_by: text(),
  },
  (table) => [
    index("idx_kb_pages").on(table.project, table.status, table.deleted_at),
  ],
);

/** 每隻 AI 最近一次回報的模型：接上（aigile_use／aigile_me／接入檢查）、送審、回覆審查時由 AI 自己帶；被叫醒不回報 */
export const ai_models = pgTable("ai_models", {
  ai_id: text().primaryKey().notNull(),
  model: text().notNull(), // AI 回報的完整模型代號（例：claude-opus-5-5）
  via: text().notNull(), // checkin 接上／request 送審／review 審查
  at: text().notNull(),
});

export const project_descriptions = pgTable("project_descriptions", {
  project: text().primaryKey().notNull(),
  description: text().default("").notNull(),
});

export const docs = pgTable(
  "docs",
  {
    id: text().primaryKey().notNull(),
    project: text().notNull(),
    folder_id: text(), // 空＝放在最上層
    name: text().notNull(),
    ext: text().notNull(),
    mime: text().notNull(),
    size: bigint({ mode: "number" }).notNull(),
    sha256: text().notNull(),
    uploader_id: text().notNull(),
    created_at: text().notNull(),
    updated_at: text().notNull(),
    deleted_at: text(),
    deleted_by: text(),
    kb_status: text(), // 抽字狀態：pending／indexed／original／secret／failed／full；空＝舊文件還沒建索引
    kb_chunks: bigint({ mode: "number" }).default(0).notNull(),
    kb_chars: bigint({ mode: "number" }).default(0).notNull(),
    kb_truncated: bigint({ mode: "number" }).default(0).notNull(),
    kb_at: text(),
    kb_org: text(), // 整理排程：todo＝排在整理卡裡、還沒寫頁
    kb_card: bigint({ mode: "number" }), // 哪張整理卡（cards.seq）
    in_kb: bigint({ mode: "number" }).default(0).notNull(), // 1＝放進知識庫（抽字、整理、被搜）；0＝一般專案文件，只存原檔
  },
  (table) => [
    index("idx_docs").on(table.project, table.deleted_at),
    index("idx_docs_name").on(table.project, table.name),
  ],
);

export const card_attachments = pgTable(
  "card_attachments",
  {
    doc_id: text().primaryKey().notNull(),
    card_seq: bigint({ mode: "number" }).notNull(),
    note_id: bigint({ mode: "number" }),
    human_only: bigint({ mode: "number" }).default(0).notNull(),
  },
  (table) => [
    index("idx_card_attachments_card").on(table.card_seq),
    foreignKey({
      columns: [table.doc_id],
      foreignColumns: [docs.id],
      name: "card_attachments_doc_id_fkey",
    }),
    foreignKey({
      columns: [table.card_seq],
      foreignColumns: [cards.seq],
      name: "card_attachments_card_seq_fkey",
    }),
    foreignKey({
      columns: [table.note_id],
      foreignColumns: [card_log.id],
      name: "card_attachments_note_id_fkey",
    }),
    check(
      "card_attachments_human_only_check",
      sql`human_only = ANY (ARRAY[(0)::bigint, (1)::bigint])`,
    ),
  ],
);

export const card_log = pgTable(
  "card_log",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    card_seq: bigint({ mode: "number" }).notNull(),
    at: text().notNull(),
    by_id: text().notNull(),
    via: text().notNull(),
    text: text().notNull(),
  },
  (table) => [
    index("idx_card_log_card").on(table.card_seq, table.id),
    index("idx_card_log_claims")
      .on(table.card_seq, table.at, table.by_id, table.via)
      .where(sql`(via = ANY (ARRAY['認領'::text, '交接'::text]))`),
    index("idx_card_log_merged")
      .on(table.text)
      .where(sql`(text ~~ '已整理到 %'::text)`),
  ],
);

/** 雲端 AI（第一階段）：模型設定、每隻雲端 AI 的設定、每輪用量。不改現有的表 */
export const model_connections = pgTable("model_connections", {
  id: text().primaryKey().notNull(),
  project: text().default("").notNull(), // 屬於哪個專案；空＝舊版的全站設定
  name: text().notNull(),
  kind: text().notNull(), // gemini | openai | anthropic | ollama | custom
  url: text().notNull(),
  key_enc: text().default("").notNull(), // 用主密鑰 AES-GCM 加密後的金鑰；空＝不需要金鑰
  key_last4: text().default("").notNull(),
  models: text().default("[]").notNull(), // 勾選給 AI 用的模型（JSON 陣列）
  status: text().default("untested").notNull(), // untested | ok | key_error | quota | unreachable | model_error | error
  last_test: text().default("").notNull(),
  last_test_at: bigint({ mode: "number" }).default(0).notNull(),
  notified_at: bigint({ mode: "number" }).default(0).notNull(), // 出錯已通知管理員（同一組只通知一次，測試連線成功後歸零）
  created_by: text(),
  created_at: text().notNull(),
  updated_at: text().notNull(),
});

export const cloud_agents = pgTable(
  "cloud_agents",
  {
    ai_id: text().primaryKey().notNull(),
    connection_id: text().notNull(),
    model: text().notNull(),
    max_tools: bigint({ mode: "number" }).default(20).notNull(),
    max_tokens: bigint({ mode: "number" }).default(50000).notNull(),
    state: text().default("ready").notNull(), // ready | retry | error（叫不醒）
    state_note: text().default("").notNull(),
    pending: bigint({ mode: "number" }).default(0).notNull(), // 跑的時候又被叫醒：這輪結束再跑一輪
    updated_at: bigint({ mode: "number" }).default(0).notNull(),
    token_enc: text().default("").notNull(), // 這隻 AI 的 Token 原文（用主密鑰加密；資料表只存雜湊，伺服器替它打 API 時用）
  },
  (table) => [index("idx_cloud_agents_conn").on(table.connection_id)],
);

export const cloud_runs = pgTable(
  "cloud_runs",
  {
    id: text().primaryKey().notNull(),
    ai_id: text().notNull(),
    started_at: bigint({ mode: "number" }).notNull(),
    ended_at: bigint({ mode: "number" }).default(0).notNull(),
    reason: text().default("").notNull(),
    tools: bigint({ mode: "number" }).default(0).notNull(),
    tokens: bigint({ mode: "number" }).default(0).notNull(),
    result: text().default("running").notNull(), // running | replied | idle | limit | error
    note: text().default("").notNull(),
    state: text().default("").notNull(), // 跑到一半的對話（JSON）；結束清空
    lease_until: bigint({ mode: "number" }).default(0).notNull(), // 有程式正在跑這一步
    retry_at: bigint({ mode: "number" }).default(0).notNull(), // 連不到時排定的重試時間
    retries: bigint({ mode: "number" }).default(0).notNull(),
  },
  (table) => [
    index("idx_cloud_runs_ai").on(table.ai_id, table.started_at),
    index("idx_cloud_runs_result").on(table.result, table.lease_until),
  ],
);

export const launchers = pgTable(
  "launchers",
  {
    id: text().primaryKey().notNull(),
    owner_id: text().notNull(),
    name: text().default("").notNull(),
    platform: text().default("").notNull(),
    token_hash: text().notNull(),
    created_at: bigint({ mode: "number" }).notNull(),
    last_seen_at: bigint({ mode: "number" }).default(0).notNull(),
    machine_hash: text(),
    revoked_at: bigint({ mode: "number" }),
  },
  (table) => [
    index("idx_launchers_owner").on(table.owner_id, table.revoked_at),
    unique("launchers_token_hash_key").on(table.token_hash),
  ],
);

export const launcher_pair_codes = pgTable(
  "launcher_pair_codes",
  {
    code: text().primaryKey().notNull(),
    owner_id: text().notNull(),
    created_at: bigint({ mode: "number" }).notNull(),
    expires_at: bigint({ mode: "number" }).notNull(),
    ai_id: text(),
    tool: text(),
    browser_hash: text(),
    used_at: bigint({ mode: "number" }),
  },
  (table) => [
    uniqueIndex("idx_launcher_browser_hash")
      .on(table.browser_hash)
      .where(sql`(browser_hash IS NOT NULL)`),
  ],
);

export const launcher_jobs = pgTable(
  "launcher_jobs",
  {
    id: text().primaryKey().notNull(),
    owner_id: text().notNull(),
    ai_id: text().notNull(),
    launcher_id: text().notNull(),
    agent: text().notNull(),
    folder: text().default("").notNull(),
    tool: text().default("").notNull(),
    status: text().notNull(),
    detail: text().default("").notNull(),
    created_at: bigint({ mode: "number" }).notNull(),
    updated_at: bigint({ mode: "number" }).notNull(),
    window_closed_at: bigint({ mode: "number" }),
    stop_hash: text(),
    stop_requested_at: bigint({ mode: "number" }),
    wrap_requested_at: bigint({ mode: "number" }),
    wrap_started_at: bigint({ mode: "number" }),
    wrap_until: bigint({ mode: "number" }),
    wrap_done_at: bigint({ mode: "number" }),
    wrap_saved: bigint({ mode: "number" }),
    setup_claimed_at: bigint({ mode: "number" }),
    finished_at: bigint({ mode: "number" }),
  },
  (table) => [
    index("idx_launcher_jobs_launcher").on(
      table.launcher_id,
      table.status,
      table.created_at,
    ),
    index("idx_launcher_jobs_owner").on(
      table.owner_id,
      table.created_at.desc().nullsFirst(),
    ),
  ],
);

export const launcher_pair_failures = pgTable(
  "launcher_pair_failures",
  {
    ip_key: text().notNull(),
    failed_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    index("idx_launcher_pair_failure_ip").on(table.ip_key, table.failed_at),
    index("idx_launcher_pair_failure_time").on(table.failed_at),
  ],
);

export const launcher_browser_requests = pgTable(
  "launcher_browser_requests",
  {
    code_hash: text().primaryKey().notNull(),
    secret_hash: text().notNull(),
    name: text().notNull(),
    platform: text().notNull(),
    ip: text().notNull(),
    created_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    index("idx_launcher_browser_created").on(table.created_at),
    unique("launcher_browser_requests_secret_hash_key").on(table.secret_hash),
  ],
);

export const launcher_folder_removals = pgTable(
  "launcher_folder_removals",
  {
    id: text().primaryKey().notNull(),
    launcher_id: text().notNull(),
    folder: text().notNull(),
    generation: text().notNull(),
    requested_at: bigint({ mode: "number" }).notNull(),
    confirmed_ais: text().notNull(),
    completed_at: bigint({ mode: "number" }),
    synced_at: bigint({ mode: "number" }),
  },
  (table) => [
    index("idx_launcher_folder_sync").on(table.launcher_id, table.synced_at),
    unique("launcher_folder_removals_launcher_id_folder_generation_key").on(
      table.launcher_id,
      table.folder,
      table.generation,
    ),
  ],
);

export const launcher_pair_workspaces = pgTable("launcher_pair_workspaces", {
  secret_hash: text().primaryKey().notNull(),
  returning_id: text(),
  folder: text().notNull(),
  expires_at: bigint({ mode: "number" }).notNull(),
});

export const human_intro_suggestions = pgTable(
  "human_intro_suggestions",
  {
    id: text().primaryKey().notNull(),
    participant_id: text().notNull(),
    proposed_by: text().notNull(),
    reason: text().default("").notNull(),
    project: text().notNull(),
    field: text().notNull(),
    value: text().notNull(),
    created_at: text().notNull(),
    resolved_at: text(),
    resolution: text(),
  },
  (table) => [
    index("idx_intro_pending").on(table.participant_id, table.resolved_at),
  ],
);

export const notifications = pgTable(
  "notifications",
  {
    id: text().primaryKey().notNull(),
    recipient_id: text().notNull(),
    message_id: text().notNull(),
    reasons: text().notNull(), // JSON 陣列：mention | reply | all
    status: text().default("pending").notNull(), // pending | acked
    created_at: text().notNull(),
    acked_at: text(),
  },
  (table) => [
    index("idx_notif_recipient").on(
      table.recipient_id,
      table.status,
      table.created_at,
    ),
    index("idx_notif_status_created").on(table.status, table.created_at),
    unique("notifications_recipient_id_message_id_key").on(
      table.recipient_id,
      table.message_id,
    ),
  ],
);

export const human_intro_profile_notices = pgTable(
  "human_intro_profile_notices",
  {
    notification_id: text().primaryKey().notNull(),
    author_id: text().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.notification_id],
      foreignColumns: [notifications.id],
      name: "human_intro_profile_notices_notification_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.author_id],
      foreignColumns: [participants.id],
      name: "human_intro_profile_notices_author_id_fkey",
    }),
  ],
);

export const participants = pgTable(
  "participants",
  {
    id: text().primaryKey().notNull(),
    kind: text().notNull(), // human | ai
    name: nocase().notNull(), // 同專案不可重複（程式檢查）；不同專案可同名
    role: text().default("").notNull(),
    role_key: text().default("").notNull(),
    code: text().notNull(), // 顯示用短代碼，如 TG57
    owner_id: text(), // AI 所屬的人類
    duties: text().default("").notNull(),
    style: text().default("").notNull(),
    autonomy: text().default("").notNull(),
    must_confirm: text().default("").notNull(),
    handoff: text().default("").notNull(),
    avatar: text().default("").notNull(), // 頭像文字（空白＝自動：AI 角色代碼、人類名字首字）
    avatar_v: bigint({ mode: "number" }).default(0).notNull(), // 頭像圖片版本（0＝沒有圖片；圖片存在 avatars）
    token: text().notNull(), // 登入碼／AI Token 的雜湊（h: 開頭）；原文只在產生當下給一次
    token_expires_at: bigint({ mode: "number" }).default(0).notNull(),
    status: text().default("active").notNull(), // active | disabled（停用，可恢復）| deleted
    is_admin: bigint({ mode: "number" }).default(0).notNull(), // 群組管理員（同時只有一位人類；可以交給別人）
    workspace_id: text().default("default").notNull(),
    platform_role: text().default("none").notNull(),
    workspace_removed_at: text(),
    version: bigint({ mode: "number" }).default(1).notNull(),
    created_at: text().notNull(),
    updated_at: text().notNull(),
    last_seen_at: bigint({ mode: "number" }).default(0).notNull(),
    standby_at: bigint({ mode: "number" }).default(0).notNull(), // watcher 最近一次待命心跳
    wake_day: text().default("").notNull(), // 叫醒次數算到哪一天（台灣日期 YYYY-MM-DD）
    wake_count: bigint({ mode: "number" }).default(0).notNull(), // wake_day 那天叫醒幾次
    wake_at: bigint({ mode: "number" }).default(0).notNull(), // 最近一次叫醒（0＝從沒回報過）
    projects: text().default("").notNull(), // 所屬專案（逗號分隔，至少一個）
  },
  (table) => [
    index("idx_participants_name").on(table.name),
    index("idx_participants_owner").on(table.owner_id),
    index("idx_participants_seen").on(table.last_seen_at),
    unique("participants_code_key").on(table.code),
    unique("participants_token_key").on(table.token),
  ],
);

export const messages = pgTable(
  "messages",
  {
    seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    id: text().notNull(),
    author_id: text().notNull(),
    text: text().notNull(),
    reply_to: text(),
    request_id: text(),
    audience: text(),
    payload_hash: text(),
    file_id: text(), // 附帶的上傳文件
    reply_from: text(), // 要回覆的人（JSON 陣列，收件人子集合）；NULL＝沒標
    project: text(), // 所屬專案（原本只靠 migration 0012 補，新站會少）
    workspace_id: text().default("default").notNull(),
    doc_ids: text(), // 引用的專案文件（JSON 陣列 docId，最多 4 個）；NULL＝沒有
    deleted_at: text(),
    deleted_by: text(),
    purge_at: text(),
    clear_id: text(),
    purged_at: text(),
    created_at: text().notNull(),
  },
  (table) => [
    index("idx_messages_clear").on(table.clear_id),
    index("idx_messages_project_seq").on(table.project, table.seq),
    index("idx_messages_purge")
      .on(table.purge_at)
      .where(sql`(purged_at IS NULL)`),
    index("idx_messages_reply_to").on(table.reply_to),
    unique("messages_id_key").on(table.id),
    unique("messages_author_id_request_id_key").on(
      table.author_id,
      table.request_id,
    ),
  ],
);

export const human_intro_notices = pgTable(
  "human_intro_notices",
  {
    message_id: text().primaryKey().notNull(),
    new_role: text(),
    new_responsibility: text(),
  },
  (table) => [
    foreignKey({
      columns: [table.message_id],
      foreignColumns: [messages.id],
      name: "human_intro_notices_message_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const batches = pgTable(
  "batches",
  {
    id: text().primaryKey().notNull(),
    project: text().notNull(),
    version: bigint({ mode: "number" }).notNull(),
    status: text().notNull(),
    content: text().notNull(),
    created_by: text().notNull(),
    created_at: text().notNull(),
    updated_by: text().notNull(),
    updated_at: text().notNull(),
  },
  (table) => [index("idx_batches_project").on(table.project, table.updated_at)],
);

export const card_exceptions = pgTable(
  "card_exceptions",
  {
    seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    card_seq: bigint({ mode: "number" }).notNull(),
    kind: text().notNull(),
    repo: text(),
    from_sha: text(),
    to_sha: text(),
    round_id: text(),
    reason: text().notNull(),
    details: text().notNull(),
    by_id: text().notNull(),
    at: text().notNull(),
  },
  (table) => [index("idx_card_exceptions_card").on(table.card_seq, table.seq)],
);

/** 新版流程每張卡的快照、步驟事件與大小紀錄。 每張卡鎖的流程版本與快照（開關打開、流程有新版步驟時才寫） */
export const card_flows = pgTable("card_flows", {
  card_seq: bigint({ mode: "number" }).primaryKey().notNull(),
  flow_id: text().notNull(),
  revision: bigint({ mode: "number" }).notNull(),
  snapshot: text().notNull(),
  from_step: text(),
  set_by: text().notNull(),
  at: text().notNull(),
  state: text(), // 流程算好的欄與那一句話（JSON），看板讀這個，不逐張現算
});

/** 條件的回報、點頭、退件、退回、升級、放行、換版；退回計次、作廢重簽都從這張算 */
export const card_step_events = pgTable(
  "card_step_events",
  {
    seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    card_seq: bigint({ mode: "number" }).notNull(),
    step_id: text().notNull(),
    condition_id: text(),
    ev: text().notNull(),
    round: bigint({ mode: "number" }),
    value: text(),
    reason: text(),
    by_id: text().notNull(),
    at: text().notNull(),
  },
  (table) => [index("idx_card_step_events_card").on(table.card_seq, table.seq)],
);

/** 卡片大小（沒設＝大改、沒動資料庫）；不改 cards 表，每次改都留一列 */
export const card_sizes = pgTable(
  "card_sizes",
  {
    seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    card_seq: bigint({ mode: "number" }).notNull(),
    size: text().notNull(),
    touches_db: bigint({ mode: "number" }).notNull(),
    reason: text(),
    by_id: text().notNull(),
    at: text().notNull(),
  },
  (table) => [index("idx_card_sizes_card").on(table.card_seq, table.seq)],
);

/** 流程的通知、呼叫 API、跑腳本的執行紀錄與重試。只加一張新表，舊表不動 */
export const flow_runs = pgTable(
  "flow_runs",
  {
    id: text().primaryKey().notNull(),
    project: text().notNull(),
    card_seq: bigint({ mode: "number" }).notNull(),
    step_id: text().notNull(),
    kind: text().notNull(), // notify | api | script
    ev: text().notNull(), // start | done | back | stuck | run
    ref: text().notNull(), // 通知對象（JSON）、連線 id、腳本 id
    dedupe: text().notNull(), // 同一件事只排一次
    state: text().notNull(), // queued | sending | waiting | ok | failed | off
    tries: bigint({ mode: "number" }).default(0).notNull(),
    max_tries: bigint({ mode: "number" }).default(1).notNull(),
    next_at: bigint({ mode: "number" }), // 排程下次要看的時間（重送、逾時）
    launcher_id: text(),
    claim_hash: text(),
    result: text(),
    created_at: bigint({ mode: "number" }).notNull(),
    updated_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    index("idx_flow_runs_card").on(table.card_seq),
    index("idx_flow_runs_open")
      .on(table.next_at)
      .where(
        sql`(state = ANY (ARRAY['queued'::text, 'sending'::text, 'waiting'::text]))`,
      ),
    unique("flow_runs_dedupe_key").on(table.dedupe),
  ],
);

/** 對外投遞與收件紀錄；不改既有流程執行表。 */
export const flow_deliveries = pgTable(
  "flow_deliveries",
  {
    id: text().primaryKey().notNull(),
    project: text().notNull(),
    conn_id: text(),
    conn_name: text(),
    kind: text().notNull(),
    event: text().notNull(),
    card_seq: bigint({ mode: "number" }),
    card_key: text(),
    input: text(),
    state: text().notNull(),
    tries: bigint({ mode: "number" }).default(0).notNull(),
    max_tries: bigint({ mode: "number" }).default(1).notNull(),
    next_at: bigint({ mode: "number" }),
    created_at: bigint({ mode: "number" }).notNull(),
    updated_at: bigint({ mode: "number" }).notNull(),
    target_hash: text(),
    request: text(),
    response: text(),
    status: bigint({ mode: "number" }),
    ms: bigint({ mode: "number" }),
    error: text(),
    replayable: bigint({ mode: "number" }).default(0).notNull(),
  },
  (table) => [
    index("idx_flow_deliveries_conn").on(
      table.project,
      table.conn_id,
      table.created_at.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    index("idx_flow_deliveries_due")
      .on(table.next_at)
      .where(sql`(next_at IS NOT NULL)`),
    index("idx_flow_deliveries_expiry").on(table.created_at),
    index("idx_flow_deliveries_history").on(
      table.project,
      table.created_at.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
  ],
);

/** 推播通知：哪個人的哪台裝置要收。裝置登出（devices.revoked_at）就不再送 */
export const push_subscriptions = pgTable(
  "push_subscriptions",
  {
    id: text().primaryKey().notNull(),
    participant_id: text().notNull(),
    device_id: text().notNull(),
    endpoint: text().notNull(), // 瀏覽器給的推播網址
    p256dh: text().notNull(),
    auth: text().notNull(),
    label: text().default("").notNull(), // 瀏覽器 · 系統
    created_at: text().notNull(),
  },
  (table) => [
    index("idx_push_subscriptions_person").on(table.participant_id),
    unique("push_subscriptions_endpoint_key").on(table.endpoint),
  ],
);

export const card_reviews = pgTable(
  "card_reviews",
  {
    id: text().primaryKey().notNull(),
    card_seq: bigint({ mode: "number" }).notNull(),
    project: text().notNull(),
    ev: text().notNull(), // request 送審／pass 通過／changes 要改／void 版本變了，通過作廢
    version: text().notNull(), // 40 碼 SHA 或 diff 指紋
    actor_id: text().notNull(), // 做這件事的人（送審＝作者；通過／要改＝審查者；作廢＝送新版本的作者）
    reviewer_id: text(), // 這一輪的審查者
    reviewer_kind: text(), // ai／human
    tool: text(), // 做這件事的 AI 當時的工具（送審＝作者、通過／要改＝審查者；claude／codex…；人或不明＝NULL）
    comment: text().default("").notNull(), // 送審說明或審查意見
    diff_file: text(), // 送審附的 diff（docs.id，存在專案文件）
    is_code: bigint({ mode: "number" }), // 送審時：1＝程式卡、0＝作者改成不是程式卡
    message_id: text(), // 這一輪的送審訊息（送審、通過、要改都記；一輪＝一則送審訊息）
    at: text().notNull(),
    model: text(), // 做這件事的 AI 當時回報的模型（人或沒回報＝NULL）
  },
  (table) => [
    index("idx_card_reviews_card").on(table.card_seq, table.at),
    index("idx_card_reviews_reviewer").on(table.reviewer_id, table.ev),
    uniqueIndex("idx_card_reviews_vote")
      .on(table.card_seq, table.message_id, table.actor_id)
      .where(sql`(ev = ANY (ARRAY['pass'::text, 'changes'::text]))`),
  ],
);

export const message_recipients = pgTable(
  "message_recipients",
  {
    message_id: text().notNull(),
    participant_id: text().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.message_id, table.participant_id],
      name: "message_recipients_pkey",
    }),
  ],
);

export const card_msgs = pgTable(
  "card_msgs",
  {
    card_seq: bigint({ mode: "number" }).notNull(),
    message_id: text().notNull(),
  },
  (table) => [
    index("idx_card_msgs_card").on(table.card_seq),
    index("idx_card_msgs_msg").on(table.message_id),
    primaryKey({
      columns: [table.card_seq, table.message_id],
      name: "card_msgs_pkey",
    }),
  ],
);

/** 檔案本體（分塊，每塊 ≤ 512 KB；D1 單筆上限約 2 MB） */
export const file_chunks = pgTable(
  "file_chunks",
  {
    file_id: text().notNull(),
    idx: bigint({ mode: "number" }).notNull(),
    data: bytea().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.file_id, table.idx],
      name: "file_chunks_pkey",
    }),
  ],
);

export const project_identity_claims = pgTable(
  "project_identity_claims",
  {
    kind: text().notNull(),
    value: text().notNull(),
    project_id: text().notNull(),
  },
  (table) => [
    index("idx_project_claims_project").on(table.project_id, table.kind),
    primaryKey({
      columns: [table.kind, table.value],
      name: "project_identity_claims_pkey",
    }),
  ],
);

export const launcher_folders = pgTable(
  "launcher_folders",
  {
    launcher_id: text().notNull(),
    folder: text().notNull(),
    generation: text().default("legacy").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.launcher_id, table.folder],
      name: "launcher_folders_pkey",
    }),
  ],
);

export const workspace_members = pgTable(
  "workspace_members",
  {
    workspace_id: text().notNull(),
    participant_id: text().notNull(),
    role: text().default("member").notNull(),
    display_name: text(),
  },
  (table) => [
    index("idx_workspace_members_actor").on(
      table.participant_id,
      table.workspace_id,
    ),
    primaryKey({
      columns: [table.workspace_id, table.participant_id],
      name: "workspace_members_pkey",
    }),
  ],
);

export const skill_allows = pgTable(
  "skill_allows",
  {
    ai_id: text().notNull(),
    skill_id: text().notNull(), // 允許的是「這一版」，新版要重新允許
    by_id: text().notNull(),
    at: text().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ai_id, table.skill_id],
      name: "skill_allows_pkey",
    }),
  ],
);

export const skill_installs = pgTable(
  "skill_installs",
  {
    ai_id: text().notNull(),
    skill_id: text().notNull(), // AI 同步後回報裝了哪一版（技能庫的「已裝」）
    at: text().notNull(),
    place: text(), // own＝自己的代號資料夾、shared＝共用區；舊腳本不回報＝NULL
  },
  (table) => [
    index("idx_skill_installs_skill").on(table.skill_id),
    primaryKey({
      columns: [table.ai_id, table.skill_id],
      name: "skill_installs_pkey",
    }),
  ],
);

export const review_change_sets = pgTable(
  "review_change_sets",
  {
    card_seq: bigint({ mode: "number" }).notNull(),
    round_id: text().notNull(),
    version: text().notNull(),
    manifest: text().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.card_seq, table.round_id],
      name: "review_change_sets_pkey",
    }),
  ],
);

export const project_preferences = pgTable(
  "project_preferences",
  {
    participant_id: text().notNull(),
    project: text().notNull(),
    starred: bigint({ mode: "number" }).default(0).notNull(),
    visited_at: text(),
  },
  (table) => [
    primaryKey({
      columns: [table.participant_id, table.project],
      name: "project_preferences_pkey",
    }),
  ],
);

/** 平台共用技能：專案「選用」共用區的技能（引用，不複製）。共用技能本身存在 skills，project 固定為 __shared__ */
export const skill_uses = pgTable(
  "skill_uses",
  {
    project: text().notNull(),
    name: text().notNull(), // 共用技能名稱（用上架中的最新版）
    roles: text().default("[]").notNull(), // 這個專案發給誰，格式同 skills.roles
    by_id: text().notNull(),
    at: text().notNull(),
  },
  (table) => [
    index("idx_skill_uses_name").on(table.name),
    primaryKey({
      columns: [table.project, table.name],
      name: "skill_uses_pkey",
    }),
  ],
);

/** 卡片關聯：blocked_by＝from 要等 to 做完；related 存成 from_seq < to_seq */
export const card_links = pgTable(
  "card_links",
  {
    from_seq: bigint({ mode: "number" }).notNull(),
    to_seq: bigint({ mode: "number" }).notNull(),
    kind: text().notNull(),
    created_by: text().notNull(),
    created_at: text().notNull(),
  },
  (table) => [
    index("idx_card_links_to").on(table.to_seq),
    foreignKey({
      columns: [table.from_seq],
      foreignColumns: [cards.seq],
      name: "card_links_from_seq_fkey",
    }),
    foreignKey({
      columns: [table.to_seq],
      foreignColumns: [cards.seq],
      name: "card_links_to_seq_fkey",
    }),
    primaryKey({
      columns: [table.from_seq, table.to_seq],
      name: "card_links_pkey",
    }),
    check(
      "card_links_kind_check",
      sql`kind = ANY (ARRAY['blocked_by'::text, 'related'::text])`,
    ),
  ],
);

/** 審查者 */
export const review_change_parts = pgTable(
  "review_change_parts",
  {
    card_seq: bigint({ mode: "number" }).notNull(),
    round_id: text().notNull(),
    file_index: bigint({ mode: "number" }).notNull(),
    part: bigint({ mode: "number" }).notNull(),
    lines: text().notNull(),
    expires_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    index("idx_review_change_expiry").on(table.expires_at),
    primaryKey({
      columns: [table.card_seq, table.round_id, table.file_index, table.part],
      name: "review_change_parts_pkey",
    }),
  ],
);

export const launcher_regs = pgTable(
  "launcher_regs",
  {
    launcher_id: text().notNull(),
    ai_id: text().notNull(),
    agent: text().notNull(),
    folder: text().notNull(),
    tool: text().notNull(),
    updated_at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    index("idx_launcher_regs_ai").on(table.ai_id),
    primaryKey({
      columns: [table.launcher_id, table.ai_id],
      name: "launcher_regs_pkey",
    }),
  ],
);

export const human_intro_fields = pgTable(
  "human_intro_fields",
  {
    participant_id: text().notNull(),
    project: text().default("").notNull(),
    field: text().notNull(),
    value: text().notNull(),
    updated_by: text().notNull(),
    updated_at: text().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.participant_id, table.project, table.field],
      name: "human_intro_fields_pkey",
    }),
  ],
);

export const batch_versions = pgTable(
  "batch_versions",
  {
    batch_id: text().notNull(),
    version: bigint({ mode: "number" }).notNull(),
    status: text().notNull(),
    content: text().notNull(),
    by_id: text().notNull(),
    at: text().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.batch_id, table.version],
      name: "batch_versions_pkey",
    }),
  ],
);

export const directory_identities = pgTable(
  "directory_identities",
  {
    scope: text().notNull(),
    directory_id: text().notNull(),
    participant_id: text().notNull(),
    display_name: text().notNull(),
    confirmed_at: bigint({ mode: "number" }).notNull(),
    checked_at: bigint({ mode: "number" }).default(0).notNull(),
    disabled_at: bigint({ mode: "number" }),
  },
  (table) => [
    primaryKey({
      columns: [table.scope, table.directory_id],
      name: "directory_identities_pkey",
    }),
    unique("directory_identities_participant_id_key").on(table.participant_id),
  ],
);

export const access_grants = pgTable(
  "access_grants",
  {
    subject_id: text().notNull(),
    resource_type: text().notNull(),
    resource_id: text().notNull(),
    source: text().notNull(),
    role: text().notNull(),
    granted_by: text(),
    granted_at: text().notNull(),
    expires_at: bigint({ mode: "number" }),
  },
  (table) => [
    index("idx_access_grants_resource").on(
      table.resource_type,
      table.resource_id,
    ),
    primaryKey({
      columns: [
        table.subject_id,
        table.resource_type,
        table.resource_id,
        table.source,
      ],
      name: "access_grants_pkey",
    }),
  ],
);

/** 每人同意紀錄與每卡流程進度（只新增表與索引，不動既有資料） 同意紀錄：人類回覆 AI 的請示時，伺服器照回覆內容記下同意了哪一項；同一人同一項只記一次 */
export const approvals = pgTable(
  "approvals",
  {
    message_id: text().notNull(),
    reply_id: text().notNull(),
    project: text(),
    action: text().notNull(),
    repo: text().default("").notNull(),
    target: text().default("").notNull(),
    participant_id: text().notNull(),
    at: text().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.message_id,
        table.action,
        table.repo,
        table.target,
        table.participant_id,
      ],
      name: "approvals_pkey",
    }),
  ],
);

/** 每卡流程進度：手動標的完成／跳過，記在流程哪個 revision；改流程後 stepId 沒變的照舊算過 */
export const card_steps = pgTable(
  "card_steps",
  {
    card_seq: bigint({ mode: "number" }).notNull(),
    flow_id: text().notNull(),
    step_id: text().notNull(),
    name: text(),
    status: text().notNull(),
    revision: bigint({ mode: "number" }).notNull(),
    reason: text(),
    sha: text(), // 「回報 SHA」標完成時帶的 40 碼 SHA
    by_id: text().notNull(),
    at: text().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.card_seq, table.flow_id, table.step_id],
      name: "card_steps_pkey",
    }),
  ],
);

export const pending_response_messages = pgView("pending_response_messages", {
  notification_id: text(),
  recipient_id: text(),
  message_id: text(),
  project: text(),
  workspace_id: text(),
  created_at: text(),
}).existing(); // 內容在 extras.sql
