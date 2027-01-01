// 伺服器的設定：多數來自環境變數，所以是文字；沒設或看不懂就用預設
import type { CaptchaConfig } from "./login/captcha.ts";
import type { companyDirectory } from "./login/directory.ts";
import type { ModelFetch } from "./cloud/model-client.ts";
import type { PushConfig } from "./messages/push.ts";
import type { UpdateConfig } from "./update.ts";

const HOUR = 3600_000;
const MINUTE = 60_000;
const MB = 1048576;
const TEAM_CACHE_MS_DEFAULT = 180_000; // 團隊狀態的快取；有寫入時會清掉

type Value = string | number;
type Switch = string | boolean;
export interface AppConfig extends CaptchaConfig, PushConfig, UpdateConfig {
  directory?: Parameters<typeof companyDirectory>[0]["source"] & {
    allowInsecureHttp?: boolean;
  };
  /** 雲端 AI 的金鑰加密用；沒設就自動產生 */
  masterKey?: string;
  /** 對外網址；沒設就用請求的 */
  publicBase?: string;
  roomCode?: string;
  /** 0：要邀請連結才能加入 */
  openJoin?: Switch;
  /** 1：新站自動建預設管理員。server.js 開；直接呼叫 createApp 的測試不開 */
  defaultAdmin?: Switch;
  adminPassword?: string;
  /** 1：比對新舊權限，只記錄差異 */
  accessShadow?: string;
  feedbackRepo?: string;
  localLauncherPackage?: boolean;
  // ---------- 上限和時間 ----------
  aiTokenTtlHours?: Value;
  humanTokenTtlHours?: Value;
  fileTtlHours?: Value;
  fileMaxTotalMb?: Value;
  docMaxFileMb?: Value;
  docMaxTotalMb?: Value;
  kbMaxTotalChars?: Value;
  kbMaxProjectChunks?: Value;
  boardLimit?: Value;
  cardStaleHours?: Value;
  archiveEveryMs?: Value;
  staleMinutes?: Value;
  unansweredMinutes?: Value;
  tokenWarnHours?: Value;
  teamCacheMs?: Value;
  authFailLimit?: Value;
  joinLimitPerHour?: Value;
  rateLimitPerMin?: Value;
  peopleCheckMs?: Value;
  projectsCheckMs?: Value;
  scheduleHeavyMs?: Value;
  // ---------- 連外面；測試換成假的 ----------
  cloudFetch?: ModelFetch;
  /** 0：雲端 AI 排好了不自動執行，測試用 */
  cloudAuto?: string;
  gitFetch?: typeof fetch;
  flowFetch?(url: string, init: RequestInit): Promise<Response>;
  /** 流程可以連哪些網址：cloud、lan、strict */
  flowNet?: string;
  flowTestOrigin?: string;
}

/** 有填才算數，0 也算 */
const given = (value: Value | undefined): value is Value =>
  value !== undefined && value !== "";
const isOn = (value: Switch | undefined) => value === true || value === "1";
/** 沒設、0、看不懂都用預設；沒有預設是 undefined，讓各模組自己決定 */
const positive = (value: Value | undefined) => Number(value) || undefined;
function boardLimitOf(value: Value | undefined) {
  const limit = Number(value);
  const isValid = Number.isInteger(limit) && limit >= 1 && limit <= 10_000;
  return given(value) && isValid ? limit : 200;
}

export function readConfig(config: AppConfig) {
  const { openJoin, cardStaleHours: staleHours, archiveEveryMs } = config;
  const fileHours = Number(config.fileTtlHours);
  const megabytes = (value: Value | undefined) =>
    (Number(value) || 0) * MB || undefined;
  return {
    roomCode: config.roomCode || "",
    openJoin: !(openJoin === false || openJoin === "0"),
    hasDefaultAdmin: isOn(config.defaultAdmin),
    adminPassword: String(config.adminPassword || "admin"),
    aiTokenTtlMs: (positive(config.aiTokenTtlHours) ?? 168) * HOUR,
    loginTtlMs: (positive(config.humanTokenTtlHours) ?? 720) * HOUR,
    /** null：由網頁設定 */
    fileTtlHours: fileHours > 0 ? fileHours : null,
    fileMaxTotalBytes: megabytes(config.fileMaxTotalMb),
    docMaxFileBytes: megabytes(config.docMaxFileMb),
    docMaxTotalBytes: megabytes(config.docMaxTotalMb),
    kbMaxTotalChars: positive(config.kbMaxTotalChars),
    kbMaxProjectChunks: positive(config.kbMaxProjectChunks),
    boardLimit: boardLimitOf(config.boardLimit),
    cardStaleMs:
      (given(staleHours) && Number.isFinite(Number(staleHours))
        ? Number(staleHours)
        : 24) * HOUR,
    archiveEveryMs: given(archiveEveryMs)
      ? Number(archiveEveryMs)
      : 10 * MINUTE,
    team: {
      staleMs: (positive(config.staleMinutes) ?? 20) * MINUTE,
      unansweredMs: (positive(config.unansweredMinutes) ?? 20) * MINUTE,
      tokenWarnMs: (positive(config.tokenWarnHours) ?? 24) * HOUR,
      cacheMs:
        config.teamCacheMs !== undefined
          ? Number(config.teamCacheMs)
          : TEAM_CACHE_MS_DEFAULT,
    },
    maxLoginFails: positive(config.authFailLimit) ?? 10,
    signupsPerHour: positive(config.joinLimitPerHour) ?? 20,
    requestsPerMinute: positive(config.rateLimitPerMin),
    peopleCheckMs: positive(config.peopleCheckMs) ?? 30_000,
    projectsCheckMs: positive(config.projectsCheckMs) ?? 60_000,
  };
}
export type Settings = ReturnType<typeof readConfig>;
