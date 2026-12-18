-- Aigile-Switch 資料表（本機 node:sqlite 與 Cloudflare D1 共用）
CREATE TABLE IF NOT EXISTS participants (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                      -- human | ai
  name TEXT NOT NULL COLLATE NOCASE,       -- 同專案不可重複（程式檢查）；不同專案可同名
  role TEXT NOT NULL DEFAULT '',
  role_key TEXT NOT NULL DEFAULT '',
  code TEXT NOT NULL UNIQUE,               -- 顯示用短代碼，如 TG57
  owner_id TEXT,                           -- AI 所屬的人類
  is_external INTEGER NOT NULL DEFAULT 0, -- 外部代理（不使用本機 Token）
  duties TEXT NOT NULL DEFAULT '',
  style TEXT NOT NULL DEFAULT '',
  autonomy TEXT NOT NULL DEFAULT '',
  must_confirm TEXT NOT NULL DEFAULT '',
  handoff TEXT NOT NULL DEFAULT '',
  avatar TEXT NOT NULL DEFAULT '',         -- 頭像文字（空白＝自動：AI 角色代碼、人類名字首字）
  avatar_v INTEGER NOT NULL DEFAULT 0,     -- 頭像圖片版本（0＝沒有圖片；圖片存在 avatars）
  token TEXT NOT NULL UNIQUE,              -- 登入碼／AI Token 的雜湊（h: 開頭）；原文只在產生當下給一次
  token_expires_at INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',   -- active | disconnected（外部代理未連接）| disabled | paused | deleted
  is_admin INTEGER NOT NULL DEFAULT 0,     -- 群組管理員（同時只有一位人類；可以交給別人）
  workspace_id TEXT NOT NULL DEFAULT 'default',
  platform_role TEXT NOT NULL DEFAULT 'none',
  workspace_removed_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  standby_at INTEGER NOT NULL DEFAULT 0,  -- watcher 最近一次待命心跳
  wake_day TEXT NOT NULL DEFAULT '',       -- 叫醒次數算到哪一天（台灣日期 YYYY-MM-DD；migrations/002）
  wake_count INTEGER NOT NULL DEFAULT 0,   -- wake_day 那天叫醒幾次
  wake_at INTEGER NOT NULL DEFAULT 0,      -- 最近一次叫醒（0＝從沒回報過）
  projects TEXT NOT NULL DEFAULT ''  -- 所屬專案（逗號分隔，至少一個）
);
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  author_id TEXT NOT NULL,
  text TEXT NOT NULL,
  reply_to TEXT,
  request_id TEXT,
  audience TEXT,
  payload_hash TEXT,
  file_id TEXT,                            -- 附帶的上傳文件
  reply_from TEXT,                         -- 要回覆的人（JSON 陣列，收件人子集合）；NULL＝沒標
  project TEXT,                            -- 所屬專案（原本只靠 migration 0012 補，新站會少）
  workspace_id TEXT NOT NULL DEFAULT 'default',
  doc_ids TEXT,                            -- 引用的專案文件（JSON 陣列 docId，最多 4 個）；NULL＝沒有
  deleted_at TEXT,
  deleted_by TEXT,
  purge_at TEXT,
  clear_id TEXT,
  purged_at TEXT,
  created_at TEXT NOT NULL,
  human_text INTEGER,                      -- 人類成員自己在訊息路由打的開頭字數（整則或附件說明前的附註）；其他（平台通知、AI、舊資料）為 NULL
  UNIQUE (author_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_purge ON messages (purge_at) WHERE purged_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_clear ON messages (clear_id);
-- 私訊自己的 AI：只有人類與他名下的 AI 兩方；不進群組訊息
CREATE TABLE IF NOT EXISTS dms (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  human_id TEXT NOT NULL,
  ai_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  text TEXT NOT NULL,
  project TEXT,
  request_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (from_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_dms_pair ON dms (human_id, ai_id, seq);
CREATE TABLE IF NOT EXISTS message_recipients (
  message_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  PRIMARY KEY (message_id, participant_id)
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  recipient_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  reasons TEXT NOT NULL,                   -- JSON 陣列：mention | reply | all
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | acked
  created_at TEXT NOT NULL,
  acked_at TEXT,
  UNIQUE (recipient_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_notif_recipient ON notifications (recipient_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_participants_seen ON participants (last_seen_at); -- 在線狀態只讀最近有活動的人
CREATE INDEX IF NOT EXISTS idx_participants_name ON participants (name);
-- 上傳文件（需求 v1.1，方案 B）：中繼資料
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  uploader_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  ext TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  declared INTEGER NOT NULL,               -- 上傳者已聲明不含程式碼與客戶個資
  message_id TEXT,                         -- 自動發出的群組訊息
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,             -- 毫秒；超過即視為不存在並由排程清除
  deleted_at TEXT,
  deleted_by TEXT                          -- participantId，或 system（到期清除）
);
CREATE INDEX IF NOT EXISTS idx_files_active ON files (deleted_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_files_message ON files (message_id); -- 一則訊息多個檔
-- 稽核：上傳、下載、刪除、拒絕、到期清除
CREATE TABLE IF NOT EXISTS file_audit (
  id TEXT PRIMARY KEY,
  file_id TEXT,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  action TEXT NOT NULL,                    -- upload | download | delete | reject | expire
  actor_id TEXT,
  actor_kind TEXT,                         -- human | ai | system
  at TEXT NOT NULL,
  name TEXT,
  size INTEGER,
  sha256 TEXT,
  declared INTEGER,
  detail TEXT                              -- 拒絕原因等
);
CREATE INDEX IF NOT EXISTS idx_file_audit_at ON file_audit (at);
CREATE INDEX IF NOT EXISTS idx_file_audit_workspace_at ON file_audit (workspace_id, at);
-- 檔案本體（分塊，每塊 ≤ 512 KB；D1 單筆上限約 2 MB）
CREATE TABLE IF NOT EXISTS file_chunks (
  file_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (file_id, idx)
);

CREATE INDEX IF NOT EXISTS idx_participants_owner ON participants (owner_id);
-- AI 產的頭像提案：只在私訊顯示，被產圖的人類按「套用」才換；24 小時沒按作廢、圖刪掉
CREATE TABLE IF NOT EXISTS avatar_proposals (
  id TEXT PRIMARY KEY,
  human_id TEXT NOT NULL,
  ai_id TEXT NOT NULL,
  dm_id TEXT,
  mime TEXT,
  data BLOB,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_avprop_status ON avatar_proposals (status, created_at);
-- 頭像圖片（256×256，網頁裁切後上傳；不會過期）。participant_id 為 prev:<id> 的列＝套用提案前的上一張
CREATE TABLE IF NOT EXISTS avatars (
  participant_id TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  updated_at TEXT NOT NULL
);

-- 查詢效能索引（降低 D1 讀取量）
CREATE INDEX IF NOT EXISTS idx_notif_status_created ON notifications (status, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON messages (reply_to);
CREATE INDEX IF NOT EXISTS idx_messages_project_seq ON messages (project, seq);

-- 「等你決定」清單：人類按「已處理」的紀錄
CREATE TABLE IF NOT EXISTS decision_resolutions (
  message_id TEXT PRIMARY KEY,
  resolved_by TEXT NOT NULL,
  resolved_at TEXT NOT NULL
);
-- 工作卡片（第一階段）：顯示編號 C-(seq+100)
CREATE TABLE IF NOT EXISTS cards (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL DEFAULT '工作',
  title TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  owner_id TEXT,
  status TEXT NOT NULL DEFAULT '待整理',
  next TEXT NOT NULL DEFAULT '',
  blocker TEXT NOT NULL DEFAULT '',
  wait_for_id TEXT,
  criteria TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  request_id TEXT,
  done_by TEXT, done_at TEXT,
  verified_by TEXT, verified_at TEXT,
  decider_id TEXT, proposer_id TEXT,        -- 決策卡片：指定決策者、提案人
  question TEXT NOT NULL DEFAULT '', recommendation TEXT NOT NULL DEFAULT '',
  options TEXT NOT NULL DEFAULT '',         -- 選項，JSON 陣列
  impact TEXT NOT NULL DEFAULT '', after_next TEXT NOT NULL DEFAULT '',
  decision_result TEXT, decision_by TEXT, decision_at TEXT, decision_note TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL DEFAULT '',    -- 所屬專案（寫入時一定帶）
  proj_no INTEGER,                         -- 專案內連號（顯示 MAIN-12）
  parent_seq INTEGER REFERENCES cards(seq),
  is_release INTEGER NOT NULL DEFAULT 0,
  release_card_seq INTEGER REFERENCES cards(seq) ON DELETE SET NULL,
  status_id INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cards_updated ON cards (updated_at);
CREATE INDEX IF NOT EXISTS idx_cards_status ON cards (status);
CREATE INDEX IF NOT EXISTS idx_cards_parent ON cards (parent_seq);
CREATE INDEX IF NOT EXISTS idx_cards_release ON cards (release_card_seq);
CREATE INDEX IF NOT EXISTS idx_cards_release_project ON cards (project, is_release);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_proj_no ON cards (project, proj_no);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_request ON cards (created_by, request_id);
CREATE TABLE IF NOT EXISTS card_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  by_id TEXT NOT NULL,
  via TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_log_card ON card_log (card_seq, id);
CREATE TABLE IF NOT EXISTS card_msgs (
  card_seq INTEGER NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (card_seq, message_id)
);
-- AI 建議（第三階段）：AI 想改別人的卡片或替別人建卡片時，只能提建議，由人類採用或略過
CREATE TABLE IF NOT EXISTS suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                 -- create | status
  from_id TEXT NOT NULL,
  card_seq INTEGER,                   -- status 建議針對的卡片
  payload TEXT NOT NULL,              -- JSON：create 的卡片欄位，或 status 的 { to, waitForId }
  basis_message_id TEXT,
  why TEXT NOT NULL DEFAULT '',
  request_id TEXT,
  state TEXT NOT NULL DEFAULT 'pending',   -- pending | applied | skipped
  created_at TEXT NOT NULL,
  resolved_by TEXT, resolved_at TEXT, result_card_seq INTEGER
);
CREATE INDEX IF NOT EXISTS idx_suggestions_state ON suggestions (state, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_suggestions_request ON suggestions (from_id, request_id);

CREATE TABLE IF NOT EXISTS standing_grants (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  work_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  ended_at TEXT,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_standing_agent ON standing_grants (agent_id, owner_id, workspace_id);
CREATE INDEX IF NOT EXISTS idx_standing_scope ON standing_grants (project, ended_at);
-- 持續授權內的派工：保留原授權編號，每次執行重查；授權失效即永久停止
CREATE TABLE IF NOT EXISTS standing_dispatches (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  work_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  title TEXT NOT NULL,
  payload TEXT NOT NULL,
  not_before TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  card_seq INTEGER,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_standing_dispatch_request ON standing_dispatches (agent_id, request_id);
CREATE INDEX IF NOT EXISTS idx_standing_dispatch_due ON standing_dispatches (state, not_before);
CREATE INDEX IF NOT EXISTS idx_standing_dispatch_grant ON standing_dispatches (grant_id, title);
-- 長期管理規則：只決定何時檢查、通知誰，不授權；每次執行重查委託與分享設定
CREATE TABLE IF NOT EXISTS secretary_rules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  trigger_spec TEXT NOT NULL,
  timezone TEXT NOT NULL,
  action TEXT NOT NULL,
  notify TEXT NOT NULL,
  timeout_minutes INTEGER NOT NULL,
  on_timeout TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  source TEXT NOT NULL,
  request_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  active_since TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rules_request ON secretary_rules (agent_id, owner_id, request_id);
CREATE INDEX IF NOT EXISTS idx_rules_status ON secretary_rules (status);
CREATE TABLE IF NOT EXISTS secretary_rule_runs (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  slot_at TEXT NOT NULL,
  subject TEXT,
  state TEXT NOT NULL,
  digest TEXT,
  due_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  notified_at TEXT,
  closed_at TEXT,
  cleared_at TEXT,
  wake_round INTEGER NOT NULL DEFAULT 0,
  UNIQUE (rule_id, slot)
);
CREATE INDEX IF NOT EXISTS idx_rule_runs_state ON secretary_rule_runs (rule_id, state);

-- AI 工作記憶：每個 AI 一列，JSON 文字，內容相同就不重寫
CREATE TABLE IF NOT EXISTS ai_state (
  participant_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- 專案清單：id 沿用既有專案名稱，改名只改 name
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  visibility TEXT NOT NULL DEFAULT 'review',
  board_revision INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  deleted_by TEXT,
  purge_at TEXT,
  paused_ais TEXT,
  purged_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_projects_recovery ON projects (workspace_id, purge_at);
CREATE INDEX IF NOT EXISTS idx_projects_purge_due ON projects (purge_at, id) WHERE deleted_at IS NOT NULL AND purged_at IS NULL;
CREATE TABLE IF NOT EXISTS project_statuses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  position INTEGER NOT NULL,
  color TEXT NOT NULL,
  UNIQUE (project, name)
);
CREATE INDEX IF NOT EXISTS idx_project_statuses_order ON project_statuses (project, position, id);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  create_projects TEXT NOT NULL DEFAULT 'admins',
  secretary_enabled INTEGER NOT NULL DEFAULT 1,
  external_sharing TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  delete_own_messages TEXT NOT NULL DEFAULT 'members',
  recovery_days INTEGER NOT NULL DEFAULT 30,
  recovery_days_override INTEGER
);
INSERT INTO workspaces (id) VALUES ('default') ON CONFLICT (id) DO NOTHING;
CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  project TEXT,
  actor_id TEXT,
  actor_account_id TEXT,
  action TEXT NOT NULL,
  target_id TEXT,
  detail TEXT NOT NULL DEFAULT '{}',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_workspace ON audit_log (workspace_id, seq);
CREATE INDEX IF NOT EXISTS idx_audit_project ON audit_log (project, seq);
CREATE TABLE IF NOT EXISTS chatgpt_grants (
  ai_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  project TEXT NOT NULL,
  card_uid TEXT NOT NULL,
  card_number TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'local',
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  challenge TEXT NOT NULL,
  code_hash TEXT UNIQUE,
  code_until BIGINT NOT NULL,
  access_hash TEXT UNIQUE,
  refresh_hash TEXT UNIQUE,
  access_until BIGINT,
  expires_at BIGINT NOT NULL,
  verified_at TEXT,
  test_events TEXT NOT NULL DEFAULT '{}',
  callback_check TEXT
);
CREATE TABLE IF NOT EXISTS chatgpt_used_refresh (
  token_hash TEXT PRIMARY KEY,
  grant_hash TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chatgpt_refresh_expiry ON chatgpt_used_refresh (expires_at);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log (workspace_id, target_id, seq);
CREATE TABLE IF NOT EXISTS secretary_work (
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  work_id TEXT NOT NULL,
  project TEXT,
  card_uid TEXT,
  card_number TEXT,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, agent_id, owner_id, work_id)
);
CREATE TABLE IF NOT EXISTS secretary_requests (
  agent_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  result TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, request_id)
);
CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  display_name TEXT,
  PRIMARY KEY (workspace_id, participant_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_members_actor ON workspace_members (participant_id, workspace_id);
CREATE TABLE IF NOT EXISTS project_creation_requests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  name TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  spec TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  project_id TEXT,
  decided_by TEXT,
  decided_account_id TEXT,
  decided_reason TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, requester_id, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_creation_open ON project_creation_requests (workspace_id, requester_id, name) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_project_creation_inbox ON project_creation_requests (workspace_id, status, created_at);
CREATE TABLE IF NOT EXISTS project_identity_claims (
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  project_id TEXT NOT NULL,
  PRIMARY KEY (kind, value)
);
CREATE INDEX IF NOT EXISTS idx_project_claims_project ON project_identity_claims (project_id, kind);
CREATE TABLE IF NOT EXISTS directory_identities (
  scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  participant_id TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  confirmed_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL DEFAULT 0,
  disabled_at INTEGER,
  PRIMARY KEY (scope, directory_id)
);
CREATE TABLE IF NOT EXISTS project_templates (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  visibility TEXT NOT NULL,
  statuses_json TEXT NOT NULL,
  retired_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_project_templates_active ON project_templates (workspace_id, name, id) WHERE retired_at IS NULL;
-- 新站不帶專案；第一次啟動時自動建「預設專案」
-- 專案異動紀錄：建立、改名、封存、還原、成員加入／移除
CREATE TABLE IF NOT EXISTS project_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  at TEXT NOT NULL,
  actor_id TEXT,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_events ON project_events (project_id, id);
-- 系統設定。isolation_since＝隔離起算時間，之前的舊訊息兩邊都看得到（當跨專案頻道）
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO app_settings (key, value) VALUES ('isolation_since', '1970-01-01T00:00:00.000Z');

-- 新登入：邀請連結、裝置、8 位數配對碼
CREATE TABLE IF NOT EXISTS devices (
  reauth_at INTEGER,
  login_provider TEXT NOT NULL DEFAULT 'local',
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,         -- 裝置登入（dv_ 開頭）的 SHA-256，不存原文
  label TEXT NOT NULL DEFAULT '',          -- 瀏覽器 · 系統
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,             -- 使用中自動展延
  revoked_at INTEGER                       -- 登出這台／重設登入
);
CREATE INDEX IF NOT EXISTS idx_devices_participant ON devices (participant_id);
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,         -- 邀請連結的 SHA-256；重新產生時換掉
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  projects TEXT NOT NULL DEFAULT '',
  participant_id TEXT,                     -- 有值＝重設登入（給既有成員）
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,             -- 15 分鐘
  used_at INTEGER,
  used_by TEXT,
  revoked_at INTEGER,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  admission TEXT
);
CREATE INDEX IF NOT EXISTS idx_invites_created ON invites (created_at);
CREATE INDEX IF NOT EXISTS idx_invites_workspace_created ON invites (workspace_id, created_at);
CREATE TABLE IF NOT EXISTS pair_codes (
  code TEXT PRIMARY KEY,                   -- 8 位數字，5 分鐘、一次性
  participant_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

-- 帳號密碼登入（只存加鹽慢雜湊）、同帳號輸錯鎖定、主機救援連結、只給本人看的安全通知
CREATE TABLE IF NOT EXISTS credentials (
  participant_id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,           -- 小寫；全群組不重複
  pwd_hash TEXT NOT NULL,                  -- pbkdf2-sha256$次數$鹽$雜湊
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS login_fails (
  username TEXT PRIMARY KEY,               -- 不存在的帳號也記，鎖不鎖不透露帳號有沒有人用
  count INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS rescue_links (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,         -- 只能由主機上的 npm run admin-rescue 產生
  participant_id TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',     -- 主機使用者@主機名稱
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,             -- 15 分鐘
  used_at INTEGER,
  used_device TEXT
);
CREATE TABLE IF NOT EXISTS account_notices (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL,
  kind TEXT NOT NULL,                      -- password_login／rescue_login／rescue_link
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_account_notices ON account_notices (participant_id, created_at);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,                 -- sk_xxx，一個版本一列
  project TEXT NOT NULL,
  name TEXT NOT NULL,                  -- 技能名稱＝資料夾名（小寫英數與 -）
  version INTEGER NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  files TEXT NOT NULL,                 -- JSON [{ path, text }]
  sha256 TEXT NOT NULL,                -- 整包雜湊（依路徑排序的 [路徑, 內容]）
  size INTEGER NOT NULL,
  has_scripts INTEGER NOT NULL DEFAULT 0,  -- 腳本檔數
  roles TEXT NOT NULL DEFAULT '[]',    -- 給哪些角色的 AI（JSON，空＝全部）
  status TEXT NOT NULL,                -- pending | published | rejected | superseded | removed
  uploaded_by TEXT NOT NULL,
  uploaded_at TEXT NOT NULL,
  reviewed_by TEXT,
  reviewed_at TEXT,
  review_note TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_version ON skills (project, name, version); -- 版本號唯一（取代 idx_skills_project）
CREATE INDEX IF NOT EXISTS idx_skills_status ON skills (status, project);
CREATE TABLE IF NOT EXISTS skill_allows (
  ai_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,              -- 允許的是「這一版」，新版要重新允許
  by_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (ai_id, skill_id)
);
CREATE TABLE IF NOT EXISTS skill_installs (
  ai_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,              -- AI 同步後回報裝了哪一版（技能庫的「已裝」）
  at TEXT NOT NULL,
  place TEXT,                          -- own＝自己的代號資料夾、shared＝共用區；舊腳本不回報＝NULL
  PRIMARY KEY (ai_id, skill_id)
);
CREATE INDEX IF NOT EXISTS idx_skill_installs_skill ON skill_installs (skill_id);
-- 平台共用技能：專案「選用」共用區的技能（引用，不複製）。共用技能本身存在 skills，project 固定為 __shared__
CREATE TABLE IF NOT EXISTS skill_uses (
  project TEXT NOT NULL,
  name TEXT NOT NULL,                  -- 共用技能名稱（用上架中的最新版）
  roles TEXT NOT NULL DEFAULT '[]',    -- 這個專案發給誰，格式同 skills.roles
  by_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (project, name)
);
CREATE INDEX IF NOT EXISTS idx_skill_uses_name ON skill_uses (name);
-- 技能同步進度：每隻 AI 一列
CREATE TABLE IF NOT EXISTS skill_syncs (
  ai_id TEXT PRIMARY KEY,
  requested_at TEXT,                   -- 主人按同步
  requested_by TEXT,
  started_at TEXT,                     -- 同步工具開始（腳本回報）
  finished_at TEXT,                    -- 結束：ok 1 成功、0 失敗（last_line＝失敗的最後一行）
  ok INTEGER,
  last_line TEXT,
  tool TEXT,                           -- claude／codex／other（叫醒私訊帶 --tool）
  setup_sha TEXT                       -- 同步工具 aigile-setup.mjs 的 SHA-256（跟平台不同＝太舊）
);

-- 申請加入專案
CREATE TABLE IF NOT EXISTS join_requests (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | rejected
  reason TEXT NOT NULL DEFAULT '',          -- 拒絕原因（給申請人看）
  role TEXT NOT NULL DEFAULT '',            -- 核准時選的角色
  read_only INTEGER NOT NULL DEFAULT 0,     -- 核准時選唯讀
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_join_pending ON join_requests (project, participant_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_join_status ON join_requests (status, project);
CREATE INDEX IF NOT EXISTS idx_join_person ON join_requests (participant_id, created_at);
-- 專案文件區：本體存 R2（本機用資料夾），這裡是目錄與中繼資料；資料夾最多兩層，刪除只標記
CREATE TABLE IF NOT EXISTS doc_folders (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  parent_id TEXT,                      -- 空＝第一層
  name TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  deleted_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_doc_folders ON doc_folders (project, deleted_at);
CREATE TABLE IF NOT EXISTS docs (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  folder_id TEXT,                      -- 空＝放在最上層
  name TEXT NOT NULL,
  ext TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  uploader_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  deleted_by TEXT,
  kb_status TEXT,                      -- 抽字狀態：pending／indexed／original／secret／failed／full；空＝舊文件還沒建索引
  kb_chunks INTEGER NOT NULL DEFAULT 0,
  kb_chars INTEGER NOT NULL DEFAULT 0,
  kb_truncated INTEGER NOT NULL DEFAULT 0,
  kb_at TEXT,
  kb_org TEXT,                         -- 整理排程：todo＝排在整理卡裡、還沒寫頁
  kb_card INTEGER,                     -- 哪張整理卡（cards.seq）
  in_kb INTEGER NOT NULL DEFAULT 0     -- 1＝放進知識庫（抽字、整理、被搜）；0＝一般專案文件，只存原檔
);
CREATE INDEX IF NOT EXISTS idx_docs ON docs (project, deleted_at);
CREATE INDEX IF NOT EXISTS idx_docs_name ON docs (project, name); -- 021 讀取成本：同名檢查
-- 知識庫底層：文件抽出來的純文字分段（可重建）。每段約 1,000～2,000 字
CREATE TABLE IF NOT EXISTS kb_chunks (
  id TEXT PRIMARY KEY,                 -- kbc_xxx
  project TEXT NOT NULL,
  doc_id TEXT NOT NULL,                -- docs.id
  idx INTEGER NOT NULL,                -- 同一份文件的段落序號 0,1,2…
  section TEXT NOT NULL DEFAULT '',    -- 標題路徑，例如「出貨流程 > 異常處理」「投影片第 3 頁」「工作表：代碼表」
  content TEXT NOT NULL,
  doc_sha256 TEXT NOT NULL,            -- 抽字時的文件雜湊
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_chunks ON kb_chunks (project, doc_id, idx);
-- 知識頁：AI 寫的 Markdown（每份文件一頁 source、跨文件主題 topic）。不需核准：status 只用 published／stale
CREATE TABLE IF NOT EXISTS kb_pages (
  id TEXT PRIMARY KEY,                 -- kbp_xxx
  project TEXT NOT NULL,
  kind TEXT NOT NULL,                  -- source | topic
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',    -- 一行說明（≤ 120 字），總目錄用
  body TEXT NOT NULL,                  -- Markdown，≤ 20,000 字
  sources TEXT NOT NULL DEFAULT '[]',  -- JSON：[{ docId, sha256, name }]
  status TEXT NOT NULL,                -- published | stale
  author_id TEXT NOT NULL,             -- 寫的 AI
  reviewed_by TEXT, reviewed_at TEXT,  -- 保留給之後的核准流程
  card_id TEXT,                        -- 從哪張整理卡來的（專案卡號）
  notices TEXT NOT NULL DEFAULT '[]',  -- JSON：整理 AI 發給 leader 的 [需確認] messageId（文件互相矛盾）
  stale_note TEXT, stale_at TEXT,      -- 為什麼可能過時（來源換版、刪除、被退回）
  update_card INTEGER,                 -- 正在更新這頁的卡（cards.seq）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  deleted_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_kb_pages ON kb_pages (project, status, deleted_at);
-- 審查者（migrations/007_card_reviews.sql）
CREATE TABLE IF NOT EXISTS review_change_parts (
  card_seq INTEGER NOT NULL,
  round_id TEXT NOT NULL,
  file_index INTEGER NOT NULL,
  part INTEGER NOT NULL,
  lines TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (card_seq, round_id, file_index, part)
);
CREATE INDEX IF NOT EXISTS idx_review_change_expiry ON review_change_parts (expires_at);
CREATE TABLE IF NOT EXISTS review_change_sets (
  card_seq INTEGER NOT NULL,
  round_id TEXT NOT NULL,
  version TEXT NOT NULL,
  manifest TEXT NOT NULL,
  PRIMARY KEY (card_seq, round_id)
);

CREATE TABLE IF NOT EXISTS card_reviews (
  id TEXT PRIMARY KEY,
  card_seq INTEGER NOT NULL,
  project TEXT NOT NULL,
  ev TEXT NOT NULL,                    -- request 送審／pass 通過／changes 要改／void 版本變了，通過作廢
  version TEXT NOT NULL,               -- 40 碼 SHA 或 diff 指紋
  actor_id TEXT NOT NULL,              -- 做這件事的人（送審＝作者；通過／要改＝審查者；作廢＝送新版本的作者）
  reviewer_id TEXT,                    -- 這一輪的審查者
  reviewer_kind TEXT,                  -- ai／human
  tool TEXT,                           -- 做這件事的 AI 當時的工具（送審＝作者、通過／要改＝審查者；claude／codex…；人或不明＝NULL）
  comment TEXT NOT NULL DEFAULT '',    -- 送審說明或審查意見
  diff_file TEXT,                      -- 送審附的 diff（docs.id，存在專案文件）
  is_code INTEGER,                     -- 送審時：1＝程式卡、0＝作者改成不是程式卡
  message_id TEXT,                     -- 這一輪的送審訊息（送審、通過、要改都記；一輪＝一則送審訊息）
  at TEXT NOT NULL,
  model TEXT                           -- 做這件事的 AI 當時回報的模型（migrations/009_review_models.sql；人或沒回報＝NULL）
);
CREATE INDEX IF NOT EXISTS idx_card_reviews_card ON card_reviews (card_seq, at);
CREATE INDEX IF NOT EXISTS idx_card_reviews_reviewer ON card_reviews (reviewer_id, ev);
-- 每一輪（送審訊息）每位審查者只算一次：併發重送的回覆也擋得住
CREATE UNIQUE INDEX IF NOT EXISTS idx_card_reviews_vote ON card_reviews (card_seq, message_id, actor_id) WHERE ev IN ('pass', 'changes');
-- 每隻 AI 最近一次回報的模型：接上（aigile_use／aigile_me／接入檢查）、送審、回覆審查時由 AI 自己帶；被叫醒不回報
CREATE TABLE IF NOT EXISTS ai_models (
  ai_id TEXT PRIMARY KEY,
  model TEXT NOT NULL,                 -- AI 回報的完整模型代號（例：claude-opus-5-5）
  via TEXT NOT NULL,                   -- checkin 接上／request 送審／review 審查
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_descriptions (
  project TEXT PRIMARY KEY, description TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS project_preferences (
  participant_id TEXT NOT NULL, project TEXT NOT NULL,
  starred INTEGER NOT NULL DEFAULT 0, visited_at TEXT,
  PRIMARY KEY (participant_id, project)
);
CREATE TABLE IF NOT EXISTS card_attachments (
  doc_id TEXT PRIMARY KEY REFERENCES docs(id),
  card_seq INTEGER NOT NULL REFERENCES cards(seq),
  note_id INTEGER REFERENCES card_log(id),
  human_only INTEGER NOT NULL DEFAULT 0 CHECK (human_only IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_card_attachments_card ON card_attachments(card_seq);
-- 021 讀取成本：每張卡最新關聯訊息、誰正在做、整理自（部分索引的條件要跟 src/cards.js 的查詢一字不差）
CREATE INDEX IF NOT EXISTS idx_card_msgs_card ON card_msgs (card_seq);
CREATE INDEX IF NOT EXISTS idx_card_log_claims ON card_log (card_seq, at, by_id, via) WHERE via IN ('認領', '交接');
CREATE INDEX IF NOT EXISTS idx_card_log_merged ON card_log (text) WHERE text LIKE '已整理到 %';
-- 卡片關聯（migrations/015_card_links.sql）：blocked_by＝from 要等 to 做完；related 存成 from_seq < to_seq
CREATE TABLE IF NOT EXISTS card_links (
  from_seq INTEGER NOT NULL REFERENCES cards(seq),
  to_seq INTEGER NOT NULL REFERENCES cards(seq),
  kind TEXT NOT NULL CHECK (kind IN ('blocked_by', 'related')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (from_seq, to_seq)
);
CREATE INDEX IF NOT EXISTS idx_card_links_to ON card_links (to_seq);

-- 雲端 AI（第一階段）：模型設定、每隻雲端 AI 的設定、每輪用量。不改現有的表
CREATE TABLE IF NOT EXISTS model_connections (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL DEFAULT '',            -- 屬於哪個專案；空＝舊版的全站設定
  name TEXT NOT NULL,
  kind TEXT NOT NULL,                       -- gemini | openai | anthropic | ollama | custom
  url TEXT NOT NULL,
  key_enc TEXT NOT NULL DEFAULT '',         -- 用主密鑰 AES-GCM 加密後的金鑰；空＝不需要金鑰
  key_last4 TEXT NOT NULL DEFAULT '',
  models TEXT NOT NULL DEFAULT '[]',        -- 勾選給 AI 用的模型（JSON 陣列）
  status TEXT NOT NULL DEFAULT 'untested',  -- untested | ok | key_error | quota | unreachable | model_error | error
  last_test TEXT NOT NULL DEFAULT '',
  last_test_at INTEGER NOT NULL DEFAULT 0,
  notified_at INTEGER NOT NULL DEFAULT 0,   -- 出錯已通知管理員（同一組只通知一次，測試連線成功後歸零）
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cloud_agents (
  ai_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  model TEXT NOT NULL,
  max_tools INTEGER NOT NULL DEFAULT 20,
  max_tokens INTEGER NOT NULL DEFAULT 50000,
  state TEXT NOT NULL DEFAULT 'ready',      -- ready | retry | error（叫不醒）
  state_note TEXT NOT NULL DEFAULT '',
  pending INTEGER NOT NULL DEFAULT 0,       -- 跑的時候又被叫醒：這輪結束再跑一輪
  updated_at INTEGER NOT NULL DEFAULT 0,
  token_enc TEXT NOT NULL DEFAULT ''           -- 這隻 AI 的 Token 原文（用主密鑰加密；資料表只存雜湊，伺服器替它打 API 時用）
);
CREATE INDEX IF NOT EXISTS idx_cloud_agents_conn ON cloud_agents (connection_id);
CREATE TABLE IF NOT EXISTS cloud_runs (
  id TEXT PRIMARY KEY,
  ai_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  tools INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  result TEXT NOT NULL DEFAULT 'running',   -- running | replied | idle | limit | error
  note TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',           -- 跑到一半的對話（JSON）；結束清空
  lease_until INTEGER NOT NULL DEFAULT 0,   -- 有程式正在跑這一步
  retry_at INTEGER NOT NULL DEFAULT 0,      -- 連不到時排定的重試時間
  retries INTEGER NOT NULL DEFAULT 0,
  takeover_id TEXT                          -- 備援接手祕書逾時工作的那一輪（secretary_takeovers）
);
CREATE INDEX IF NOT EXISTS idx_cloud_runs_ai ON cloud_runs (ai_id, started_at);
CREATE INDEX IF NOT EXISTS idx_cloud_runs_result ON cloud_runs (result, lease_until);

CREATE TABLE IF NOT EXISTS launchers (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  machine_hash TEXT,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_launchers_owner ON launchers (owner_id, revoked_at);
CREATE TABLE IF NOT EXISTS launcher_pair_codes (
  code TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ai_id TEXT,
  tool TEXT,
  browser_hash TEXT,
  used_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_launcher_browser_hash ON launcher_pair_codes(browser_hash) WHERE browser_hash IS NOT NULL;
CREATE TABLE IF NOT EXISTS launcher_regs (
  launcher_id TEXT NOT NULL,
  ai_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  folder TEXT NOT NULL,
  tool TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (launcher_id, ai_id)
);
CREATE INDEX IF NOT EXISTS idx_launcher_regs_ai ON launcher_regs (ai_id);
CREATE TABLE IF NOT EXISTS launcher_jobs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  ai_id TEXT NOT NULL,
  launcher_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  folder TEXT NOT NULL DEFAULT '',
  tool TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  window_closed_at INTEGER,
  stop_hash TEXT,
  stop_requested_at INTEGER,
  wrap_requested_at INTEGER,
  wrap_started_at INTEGER,
  wrap_until INTEGER,
  wrap_done_at INTEGER,
  wrap_saved INTEGER,
  setup_claimed_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_launcher_jobs_owner ON launcher_jobs (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_launcher_jobs_launcher ON launcher_jobs (launcher_id, status, created_at);

CREATE TABLE IF NOT EXISTS launcher_pair_failures (
  ip_key TEXT NOT NULL,
  failed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_launcher_pair_failure_time ON launcher_pair_failures(failed_at);
CREATE INDEX IF NOT EXISTS idx_launcher_pair_failure_ip ON launcher_pair_failures(ip_key, failed_at);
CREATE TABLE IF NOT EXISTS launcher_browser_requests (
  code_hash TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  ip TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_launcher_browser_created ON launcher_browser_requests(created_at);
CREATE TABLE IF NOT EXISTS launcher_folders (
  launcher_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  generation TEXT NOT NULL DEFAULT 'legacy',
  PRIMARY KEY (launcher_id, folder)
);

CREATE TABLE IF NOT EXISTS launcher_folder_removals (
  id TEXT PRIMARY KEY,
  launcher_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  generation TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  confirmed_ais TEXT NOT NULL,
  completed_at INTEGER,
  synced_at INTEGER,
  UNIQUE (launcher_id, folder, generation)
);
CREATE INDEX IF NOT EXISTS idx_launcher_folder_sync ON launcher_folder_removals (launcher_id, synced_at);

CREATE TABLE IF NOT EXISTS launcher_pair_workspaces (
  secret_hash TEXT PRIMARY KEY,
  returning_id TEXT,
  folder TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS human_intro_fields (
  participant_id TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (participant_id, project, field)
);

CREATE TABLE IF NOT EXISTS human_intro_suggestions (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution TEXT
);
CREATE INDEX IF NOT EXISTS idx_intro_pending ON human_intro_suggestions (participant_id, resolved_at);

CREATE TABLE IF NOT EXISTS human_intro_profile_notices (
  notification_id TEXT PRIMARY KEY REFERENCES notifications(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES participants(id)
);

CREATE TABLE IF NOT EXISTS human_intro_notices (
  message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  new_role TEXT,
  new_responsibility TEXT
);

-- 每人同意紀錄與每卡流程進度（只新增表與索引，不動既有資料）
-- 同意紀錄：人類回覆 AI 的請示時，伺服器照回覆內容記下同意了哪一項；同一人同一項只記一次
CREATE TABLE IF NOT EXISTS approvals (
  message_id TEXT NOT NULL,
  reply_id TEXT NOT NULL,
  project TEXT,
  action TEXT NOT NULL,
  repo TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT '',
  participant_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (message_id, action, repo, target, participant_id)
);
-- 每卡流程進度：手動標的完成／跳過，記在流程哪個 revision；改流程後 stepId 沒變的照舊算過
CREATE TABLE IF NOT EXISTS card_steps (
  card_seq INTEGER NOT NULL,
  flow_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  name TEXT,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL,
  reason TEXT,
  sha TEXT,                            -- 「回報 SHA」標完成時帶的 40 碼 SHA（migrations/023）
  by_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (card_seq, flow_id, step_id)
);
-- 請示掛在哪張卡：讀請示時用訊息找卡
CREATE INDEX IF NOT EXISTS idx_card_msgs_msg ON card_msgs (message_id);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  content TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_batches_project ON batches (project, updated_at);

CREATE TABLE IF NOT EXISTS batch_versions (
  batch_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  content TEXT NOT NULL,
  by_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (batch_id, version)
);

CREATE TABLE IF NOT EXISTS card_exceptions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  card_seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  repo TEXT,
  from_sha TEXT,
  to_sha TEXT,
  round_id TEXT,
  reason TEXT NOT NULL,
  details TEXT NOT NULL,
  by_id TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_exceptions_card ON card_exceptions (card_seq, seq);

-- 新版流程每張卡的快照、步驟事件與大小紀錄。
-- 每張卡鎖的流程版本與快照（開關打開、流程有新版步驟時才寫）
CREATE TABLE IF NOT EXISTS card_flows (
  card_seq INTEGER PRIMARY KEY,
  flow_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  from_step TEXT,
  set_by TEXT NOT NULL,
  at TEXT NOT NULL,
  state TEXT -- 流程算好的欄與那一句話（JSON），看板讀這個，不逐張現算
);
-- 條件的回報、點頭、退件、退回、升級、放行、換版；退回計次、作廢重簽都從這張算
CREATE TABLE IF NOT EXISTS card_step_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  card_seq INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  condition_id TEXT,
  ev TEXT NOT NULL,
  round INTEGER,
  value TEXT,
  reason TEXT,
  by_id TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_step_events_card ON card_step_events (card_seq, seq);
-- 卡片大小（沒設＝大改、沒動資料庫）；不改 cards 表，每次改都留一列
CREATE TABLE IF NOT EXISTS card_sizes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  card_seq INTEGER NOT NULL,
  size TEXT NOT NULL,
  touches_db INTEGER NOT NULL,
  reason TEXT,
  by_id TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_sizes_card ON card_sizes (card_seq, seq);

-- 流程的通知、呼叫 API、跑腳本的執行紀錄與重試。只加一張新表，舊表不動
CREATE TABLE IF NOT EXISTS flow_runs (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  card_seq INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  kind TEXT NOT NULL,              -- notify | api | script
  ev TEXT NOT NULL,                -- start | done | back | stuck | run
  ref TEXT NOT NULL,               -- 通知對象（JSON）、連線 id、腳本 id
  dedupe TEXT NOT NULL UNIQUE,     -- 同一件事只排一次
  state TEXT NOT NULL,             -- queued | sending | waiting | ok | failed | off
  tries INTEGER NOT NULL DEFAULT 0,
  max_tries INTEGER NOT NULL DEFAULT 1,
  next_at INTEGER,                 -- 排程下次要看的時間（重送、逾時）
  launcher_id TEXT,
  claim_hash TEXT,
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_flow_runs_card ON flow_runs (card_seq);
CREATE INDEX IF NOT EXISTS idx_flow_runs_open ON flow_runs (next_at) WHERE state IN ('queued', 'sending', 'waiting');

-- 對外投遞與收件紀錄；不改既有流程執行表。
CREATE TABLE IF NOT EXISTS flow_deliveries (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  conn_id TEXT,
  conn_name TEXT,
  kind TEXT NOT NULL,
  event TEXT NOT NULL,
  card_seq INTEGER,
  card_key TEXT,
  input TEXT,
  state TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  max_tries INTEGER NOT NULL DEFAULT 1,
  next_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  target_hash TEXT,
  request TEXT,
  response TEXT,
  status INTEGER,
  ms INTEGER,
  error TEXT,
  replayable INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_history ON flow_deliveries (project, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_conn ON flow_deliveries (project, conn_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_due ON flow_deliveries (next_at) WHERE next_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_expiry ON flow_deliveries (created_at);

-- BEGIN SQLITE DELIVERY TRIGGERS
-- 跟著卡片、審查交易排入。直接 SQL、流程自動轉狀態、人工操作都走同一個出口。
CREATE TRIGGER IF NOT EXISTS flow_deliver_card_created AFTER INSERT ON cards BEGIN
  INSERT INTO flow_deliveries (id, project, conn_id, conn_name, kind, event, card_seq, input, state, max_tries, next_at, created_at, updated_at)
  SELECT 'dlv_' || lower(hex(randomblob(16))), NEW.project, json_extract(j.value, '$.id'),
    json_extract(j.value, '$.name'), 'event', e.name, NEW.seq,
    json_object('title', NEW.title, 'status', NEW.status, 'ownerId', NEW.owner_id, 'endpoint', json_extract(j.value, '$.urlEnc'), 'at', NEW.created_at),
    'queued', 1 + coalesce(json_extract(j.value, '$.retry'), 2), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM app_settings a, json_each(a.value, '$.conns') j, (SELECT 'card.created' AS name) e
  WHERE a.key = 'flowExt:' || NEW.project AND json_extract(a.value, '$.on') = 1
    AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
    AND coalesce(json_extract(j.value, '$.enabled'), 1) = 1
    AND coalesce(json_extract(j.value, '$.kind'), 'notify') <> 'act'
    AND e.name IN (SELECT value FROM json_each(j.value, '$.subscriptions'))
    AND ((coalesce(json_array_length(j.value, '$.cardTypes'), 0) = 0 AND NEW.type <> '人類紀錄')
      OR NEW.type IN (SELECT value FROM json_each(j.value, '$.cardTypes')));
END;

CREATE TRIGGER IF NOT EXISTS flow_deliver_card_updated AFTER UPDATE OF status, owner_id ON cards
WHEN OLD.status IS NOT NEW.status OR OLD.owner_id IS NOT NEW.owner_id
BEGIN
  INSERT INTO flow_deliveries (id, project, conn_id, conn_name, kind, event, card_seq, input, state, max_tries, next_at, created_at, updated_at)
  SELECT 'dlv_' || lower(hex(randomblob(16))), NEW.project, json_extract(j.value, '$.id'),
    json_extract(j.value, '$.name'), 'event', e.name, NEW.seq,
    json_object('title', NEW.title, 'status', NEW.status, 'ownerId', NEW.owner_id, 'endpoint', json_extract(j.value, '$.urlEnc'), 'at', NEW.updated_at),
    'queued', 1 + coalesce(json_extract(j.value, '$.retry'), 2), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM app_settings a, json_each(a.value, '$.conns') j, (SELECT 'card.status' AS name WHERE OLD.status IS NOT NEW.status
    UNION ALL SELECT 'card.owner' WHERE OLD.owner_id IS NOT NEW.owner_id
    UNION ALL SELECT 'card.closed' WHERE NEW.status = '已完成' AND OLD.status IS NOT NEW.status) e
  WHERE a.key = 'flowExt:' || NEW.project AND json_extract(a.value, '$.on') = 1
    AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
    AND coalesce(json_extract(j.value, '$.enabled'), 1) = 1
    AND coalesce(json_extract(j.value, '$.kind'), 'notify') <> 'act'
    AND e.name IN (SELECT value FROM json_each(j.value, '$.subscriptions'))
    AND ((coalesce(json_array_length(j.value, '$.cardTypes'), 0) = 0 AND NEW.type <> '人類紀錄')
      OR NEW.type IN (SELECT value FROM json_each(j.value, '$.cardTypes')));
END;

CREATE TRIGGER IF NOT EXISTS flow_deliver_review AFTER INSERT ON card_reviews
WHEN NEW.ev IN ('request', 'pass', 'changes')
BEGIN
  INSERT INTO flow_deliveries (id, project, conn_id, conn_name, kind, event, card_seq, input, state, max_tries, next_at, created_at, updated_at)
  SELECT 'dlv_' || lower(hex(randomblob(16))), NEW.project, json_extract(j.value, '$.id'),
    json_extract(j.value, '$.name'), 'event', e.name, c.seq,
    json_object('title', c.title, 'status', c.status, 'ownerId', c.owner_id, 'endpoint', json_extract(j.value, '$.urlEnc'), 'at', NEW.at),
    'queued', 1 + coalesce(json_extract(j.value, '$.retry'), 2), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM cards c, app_settings a, json_each(a.value, '$.conns') j, (SELECT 'review.' || NEW.ev AS name) e
  WHERE c.seq = NEW.card_seq AND c.project = NEW.project AND a.key = 'flowExt:' || NEW.project AND json_extract(a.value, '$.on') = 1
    AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
    AND coalesce(json_extract(j.value, '$.enabled'), 1) = 1
    AND coalesce(json_extract(j.value, '$.kind'), 'notify') <> 'act'
    AND e.name IN (SELECT value FROM json_each(j.value, '$.subscriptions'))
    AND ((coalesce(json_array_length(j.value, '$.cardTypes'), 0) = 0 AND c.type <> '人類紀錄')
      OR c.type IN (SELECT value FROM json_each(j.value, '$.cardTypes')));
END;
-- END SQLITE DELIVERY TRIGGERS

-- 推播通知：哪個人的哪台裝置要收。裝置登出（devices.revoked_at）就不再送
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,       -- 瀏覽器給的推播網址
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',      -- 瀏覽器 · 系統
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_person ON push_subscriptions (participant_id);

CREATE TABLE IF NOT EXISTS secretary_approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload TEXT NOT NULL,
  version INTEGER NOT NULL,
  state TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_by TEXT,
  decided_at TEXT,
  receipt TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (agent_id, action, request_id)
);
CREATE INDEX IF NOT EXISTS idx_secretary_approvals_owner ON secretary_approvals (workspace_id, owner_id, state);
-- Blocked-card tracking for external secretaries: webhook subscriptions and per-block reminders.
CREATE TABLE IF NOT EXISTS secretary_subscriptions (
  id TEXT PRIMARY KEY,
  grant_hash TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  event TEXT NOT NULL,
  projects TEXT NOT NULL,
  work TEXT NOT NULL,
  sealed TEXT NOT NULL,
  started_at TEXT NOT NULL,
  renewed_at TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  ended_at TEXT,
  end_reason TEXT,
  last_sent_at TEXT,
  last_status INTEGER,
  surface TEXT NOT NULL DEFAULT 'unknown'
);
CREATE INDEX IF NOT EXISTS idx_secretary_subscriptions_live ON secretary_subscriptions (ended_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_secretary_subscriptions_agent ON secretary_subscriptions (workspace_id, agent_id, owner_id);
CREATE TABLE IF NOT EXISTS secretary_alerts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  card_uid TEXT NOT NULL,
  card_number TEXT NOT NULL,
  blocked_since TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  event_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  accepted_at TEXT,
  last_status INTEGER,
  read_at TEXT,
  resolved_at TEXT,
  resolution TEXT,
  task_state TEXT NOT NULL DEFAULT 'pending',
  task_version INTEGER NOT NULL DEFAULT 0,
  task_surface TEXT,
  task_position TEXT,
  task_note TEXT,
  task_at TEXT,
  claim_until TEXT,
  wake_round INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_secretary_alerts_open ON secretary_alerts (agent_id, card_uid) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_secretary_alerts_agent ON secretary_alerts (workspace_id, agent_id, owner_id, detected_at);
CREATE TABLE IF NOT EXISTS secretary_rule_wakes (
  run_id TEXT PRIMARY KEY,
  event_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  accepted_at TEXT,
  last_status INTEGER
);
-- Shared tasks: delivery per subscription and read progress per reader; the task state lives on the alert.
CREATE TABLE IF NOT EXISTS secretary_deliveries (
  subscription_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  event_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  accepted_at TEXT,
  last_status INTEGER,
  wake_round INTEGER NOT NULL DEFAULT 0,
  first_accepted_at TEXT,
  retry_at TEXT,
  PRIMARY KEY (subscription_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_secretary_deliveries_event ON secretary_deliveries (event_id);
CREATE INDEX IF NOT EXISTS idx_secretary_deliveries_item ON secretary_deliveries (item_id);
CREATE TABLE IF NOT EXISTS secretary_reads (
  item_id TEXT NOT NULL,
  position TEXT NOT NULL,
  surface TEXT NOT NULL,
  read_at TEXT NOT NULL,
  PRIMARY KEY (item_id, position)
);
-- Catch-up: Aigile's clock and the chase per reminder; a re-notification is a new wake round.
CREATE TABLE IF NOT EXISTS secretary_followups (
  item_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  since TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  evidence TEXT,
  owner_reminded_at TEXT,
  closed_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_secretary_followups_agent ON secretary_followups (workspace_id, agent_id, owner_id, closed_at);
-- Cloud-agent backup: off unless the owner designated one of their cloud agents for a project
-- and authorized the extra model cost on the terms recorded here.
CREATE TABLE IF NOT EXISTS secretary_backups (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  backup_id TEXT NOT NULL,
  terms TEXT NOT NULL,
  daily_limit INTEGER NOT NULL,
  authorized_at TEXT NOT NULL,
  ended_at TEXT,
  end_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_secretary_backups_active ON secretary_backups (agent_id, owner_id, project) WHERE ended_at IS NULL;
-- At most one takeover per reminder, whatever retries, processes or late executors do.
CREATE TABLE IF NOT EXISTS secretary_takeovers (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL UNIQUE,
  backup_config TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  backup_id TEXT NOT NULL,
  card_number TEXT NOT NULL,
  reason TEXT,
  basis TEXT NOT NULL,
  task_version INTEGER NOT NULL,
  run_id TEXT,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_secretary_takeovers_agent ON secretary_takeovers (workspace_id, agent_id, owner_id, created_at);

-- Questions an external secretary asked about anomalies (work not accepted,
-- blocked work, stalled decisions, card and message contradictions), with the
-- reply, acceptance, owner approval and owner reminder tracked apart.
CREATE TABLE IF NOT EXISTS secretary_asks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  card_uid TEXT NOT NULL,
  card_number TEXT NOT NULL,
  monitor TEXT NOT NULL,
  anomaly_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  evidence TEXT NOT NULL,
  stage TEXT NOT NULL,
  message_id TEXT,
  asked_at TEXT,
  due_at TEXT,
  replied_at TEXT,
  reply_message_id TEXT,
  accepted_at TEXT,
  approval_id TEXT,
  reminded_at TEXT,
  closed_at TEXT,
  close_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_secretary_asks_agent ON secretary_asks (workspace_id, agent_id, owner_id, stage);

CREATE VIEW IF NOT EXISTS pending_response_messages AS
SELECT n.id AS notification_id, n.recipient_id, n.message_id, m.project, m.workspace_id, m.created_at
FROM notifications n
JOIN messages m ON m.id = n.message_id
WHERE n.status = 'pending'
  AND m.deleted_at IS NULL
  AND instr(m.reply_from, '"' || n.recipient_id || '"') > 0
  AND NOT EXISTS (SELECT 1 FROM decision_resolutions r WHERE r.message_id = m.id)
  AND (LTRIM(m.text) NOT LIKE '[需確認]%' OR NOT EXISTS (
    SELECT 1 FROM participants recipient WHERE recipient.kind = 'human'
      AND instr(m.reply_from, '"' || recipient.id || '"') > 0
  ) OR NOT EXISTS (
    SELECT 1 FROM messages r JOIN participants p ON p.id = r.author_id
    WHERE r.reply_to = m.id AND r.deleted_at IS NULL
      AND (p.kind = 'human' OR (p.kind = 'ai' AND p.role_key = 'PO' AND LTRIM(r.text) LIKE '[決策紀錄%'))
  ));
