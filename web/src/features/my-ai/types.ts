export interface LauncherWindow {
  online?: boolean;
  stopping?: boolean;
  now?: boolean;
  done?: boolean;
  until?: string;
  canStop?: boolean;
  launcherName?: string;
  jobIds?: string[];
  /** 同一隻 AI 開了好幾個視窗時，各自在哪 */
  windows?: { launcherName?: string; folder?: string }[];
}
export interface PendingJob {
  id: string;
  launcherId?: string;
  folder?: string;
  tool?: string;
  status?: string;
  /** awaiting_local_confirmation＝等電腦本人按允許；其他是白名單代號 */
  detail?: string;
  createdAt?: string;
  updatedAt?: string;
}
export interface AiLauncher {
  registered?: boolean;
  launcherId?: string;
  launcherOnline?: boolean;
  launcherName?: string;
  folder?: string;
  tool?: string;
  runningSince?: string;
  pendingJob?: PendingJob;
  /** 啟動器自動更新失敗（725）：有值就提示更新 */
  upgradeFailure?: { error?: string; at?: string; current?: string; required?: string } | null;
  running?: boolean;
  window?: LauncherWindow;
  computerRemoved?: boolean;
  stopped?: { at: string; wrapped?: boolean; saved?: boolean };
  lastClosed?: { at: string; createdAt: string; byWeb?: boolean; short?: boolean };
}
export interface ForceStop {
  state?: 'stopping' | 'stopped' | 'ignored';
  waitMin?: number;
  at?: string;
  byName?: string;
  beats?: number;
  reconnectedAt?: string;
}
export interface AiRuntime {
  stale?: boolean;
  session?: string;
  transport?: string;
  wakeCapUntil?: string;
  circuitOpen?: boolean;
}
/** /api/my-ais 的一隻 AI，加上網頁用啟動器資料補的欄位 */
export interface MyAi {
  participantId: string;
  name: string;
  status: string;
  expiresAt?: string;
  lastSeenAt?: string;
  reissuedAt?: string;
  working?: string;
  cloud?: {
    kindLabel?: string;
    model?: string;
    private?: boolean;
    connectionName?: string;
    state?: string;
    stateNote?: string;
    today?: { runs?: number; tokens?: number };
    maxTools?: number;
    maxTokens?: number;
    runs?: {
      startedAt: string;
      reason?: string;
      tools: number;
      tokens: number;
      result: string;
      note?: string;
    }[];
  };
  grants?: { items: { key: string; label: string }[]; until?: string | null };
  grantable?: boolean;
  forceStop?: ForceStop;
  runtime?: AiRuntime;
  launcher?: AiLauncher;
  launcherLoading?: boolean;
  launcherFailed?: boolean;
  launchError?: string;
  /** 最近一次失敗的狀態與時間，複製診斷用 */
  launchErrorStatus?: string;
  launchErrorAt?: string;
  openedAt: number;
  removalPending?: boolean;
  otherComputers?: number;
}
export type Dot = 'on' | 'off' | 'warn' | 'bad' | 'spin';
export type Action = [act: string, label: string];
export interface Row {
  dot: Dot;
  text: string;
  sub: string;
  btn: Action | null;
  secondaryBtn?: Action | null;
  extraBtn?: Action | null;
  btnDisabled?: boolean;
  until?: string;
  since?: number;
}
/** 狀態判斷要用到、但跟瀏覽器有關的東西由外面給 */
export interface RowContext {
  now: number;
  L: (zh: string, en: string) => string;
  when: (iso: string) => string;
  tool: string; // 這隻 AI 目前選的工具代號，沒選＝''
  closedTool: string; // 上次用的工具被管理員關了＝那個代號
  copiedAt: number; // 這台瀏覽器複製過接入文字的時間（15 分鐘內），沒有＝0
}
/** /api/my-ais 回來、清單與設定分頁要用的欄位 */
export interface MyAiItem extends MyAi {
  external?: {
    connection: 'disconnected' | 'connected' | 'unverified' | 'unavailable';
    tunnelId?: string;
    diagnostics?: {
      checkedAt: string;
      tunnel: 'polling' | 'not_ready';
      oauth: 'reachable' | 'unreachable';
      callback: 'verified' | 'not_configured' | 'unreachable' | 'refused';
      eventTracking: 'unverified' | 'not_ready';
    } | null;
    /** 真實回呼的結果（不論有無隧道）：最近一次驗證或投遞 */
    eventTracking?: {
      ready: boolean;
      reason:
        'scope_missing' | 'never_verified' | 'verification_failed' | 'outbound_refused' | 'restoring' | null;
      detail: string | number | null;
      checkedAt: string | null;
    };
    serverUrl?: string;
    verifiedAt?: string;
    /** 這個連接目前服務的專案，第一個是未指定專案時使用的 */
    projects?: string[];
    cardId?: string;
  };
  ownerName?: string;
  workspaceId?: string;
  shortCode?: string;
  role?: string;
  builtinRoleEn?: string;
  roleKey?: string;
  avatar?: string;
  imgUrl?: string;
  /** 上傳過的頭像版本號 */
  avatarImg?: number;
  projects?: string[];
  isOnline?: boolean;
  standby?: boolean;
  tool?: string;
  skillsWaiting?: number;
  waitingYou?: number;
  pendingCount?: number;
  version?: number;
  updatedAt?: string;
  duties?: string;
  style?: string;
  autonomy?: string;
  mustConfirm?: string;
  handoff?: string;
}
export interface MyAiResponse {
  items: MyAiItem[];
  toolsOff?: string[];
}
export interface LaunchJob {
  id: string;
  aiId: string;
  status: string;
  detail?: string;
  finishedAt?: string;
  createdAt?: string;
  launcherName?: string;
  launcherId?: string;
  connected?: boolean;
  windowClosed?: boolean;
  /** 視窗裡的啟動程式已領到接入設定（Token 已換新） */
  setupClaimed?: boolean;
}
export interface LauncherInfo {
  ais: Record<string, AiLauncher & { runningSince?: string; window?: LauncherWindow }>;
  launchers: Computer[];
  logs: LaunchJob[];
}
export interface Computer {
  id: string;
  name: string;
  platform: string;
  online?: boolean;
  /** 含 local-consent-v1 才能在網頁選新資料夾、新增綁定 */
  capabilities?: string[];
  launcherVersion?: string | null;
  upgradeFailure?: { error?: string; current?: string; required?: string } | null;
  lastSeenAt?: string | null;
  ais?: {
    aiId: string;
    name?: string;
    folder?: string;
    running?: boolean;
    canStop?: boolean;
    sessionIds?: string[];
  }[];
  folders?: string[];
  folderUsage?: { folder: string; lastUsedAt?: string | null; removalId?: string; generation?: string }[];
  openSessions?: { aiId: string; name?: string; folder?: string; sessionId?: string }[];
}
