// 每支 API 的例外清單，給 gate.ts 用。沒列到的：不在其他工作區提供、全部唯讀的人不能寫、還原備份中不能用
const under =
  (...prefixes: string[]) =>
  (path: string) =>
    prefixes.some((prefix) => path.startsWith(prefix));

const isProjectOrCard = under("/api/projects/:id", "/api/cards/:id");
const IN_WORKSPACES = new Set([
  "/api/audit-log",
  "/api/auth/reauth",
  "/api/cards",
  "/api/decisions/:id/resolve",
  "/api/dm",
  "/api/dm/summary",
  "/api/file-ttl",
  "/api/files",
  "/api/files/:id",
  "/api/files/audit",
  "/api/invites",
  "/api/invites/:id/cancel",
  "/api/invites/:id/regenerate",
  "/api/join/projects",
  "/api/joinable-projects",
  "/api/leave",
  "/api/live",
  "/api/me",
  "/api/me/online",
  "/api/me/reconnect",
  "/api/me/runtime",
  "/api/me/skills",
  "/api/me/skills/:id/files",
  "/api/me/skills/installed",
  "/api/me/skills/sync-status",
  "/api/me/state",
  "/api/me/wake",
  "/api/me/wake-cap",
  "/api/me/wake-check",
  "/api/me/watcher-env",
  "/api/members/matrix",
  "/api/message-clears",
  "/api/message-clears/:id/restore",
  "/api/messages",
  "/api/messages/:id",
  "/api/messages/:id/around",
  "/api/messages/:id/restore",
  "/api/my-ais",
  "/api/my-ais/:id",
  "/api/my-ais/:id/onboarding",
  "/api/my-ais/:id/onboarding-link",
  "/api/my-ais/:id/reissue",
  "/api/my-ais/:id/skills",
  "/api/my-ais/:id/skills/:skillId",
  "/api/my-ais/:id/skills/sync",
  "/api/notifications",
  "/api/notifications/ack",
  "/api/notifications/count",
  "/api/participants/:id/disable",
  "/api/participants/:id/enable",
  "/api/participants/:id/platform-role",
  "/api/participants/:id/remove",
  "/api/participants/:id/reset-login",
  "/api/participants/:id/state",
  "/api/participants/:id/workspace-role",
  "/api/participants/disabled",
  "/api/platform/settings",
  "/api/project-creation-requests",
  "/api/project-creation-requests/:id",
  "/api/project-creation-requests/:id/approve",
  "/api/project-creation-requests/:id/reject",
  "/api/project-creation-requests/:id/withdraw",
  "/api/projects",
  "/api/projects/deleted",
  "/api/response-items",
  "/api/response-items/closed",
  "/api/roster",
  "/api/search",
  "/api/search/messages",
  "/api/skill-sync",
  "/api/skill-templates",
  "/api/skills",
  "/api/skills/:id",
  "/api/skills/:id/review",
  "/api/team-status",
  "/api/workspace/delete-policy",
  "/api/workspace/project-templates",
  "/api/workspace/project-templates/:id",
  "/api/workspace/settings",
  "/api/workspaces",
  "/api/workspaces/:id/member-candidates",
  "/api/workspaces/:id/members",
]);
/** 其他工作區也有的 API；其餘只在預設工作區 */
export const isInWorkspaces = (path: string) =>
  isProjectOrCard(path) || IN_WORKSPACES.has(path);

/** 不在專案裡也能用：申請加入 */
export const JOIN_PATHS = [
  "/api/projects/:id/join",
  "/api/projects/:id/join-requests",
];

export const isRestorePath = under("/api/admin/restore/");
const DURING_RESTORE = [
  "/api/admin/backup/status",
  "/api/auth/logout",
  "/api/auth/:method",
];
/** 還原備份中，不是還原的那個人也能用 */
export const isOpenDuringRestore = (path: string) =>
  isRestorePath(path) || DURING_RESTORE.includes(path);

/** 還在用預設帳號密碼時只能用這些 */
export const CHANGE_PASSWORD = "PUT /api/me/password";
export const WITH_DEFAULT_PASSWORD = [
  "GET /api/me",
  "GET /api/me/password",
  CHANGE_PASSWORD,
  "POST /api/auth/logout",
];

/** 只動到登入本身，不算工作區的寫入 */
export const LOGIN_PATHS = [
  "/api/auth/logout",
  "/api/auth/reauth",
  "/api/devices/:id/logout",
  "/api/me/password",
];

/** AI 自己的身分、設定、工作記憶，不是別人寫的內容 */
export const TRUSTED_PATHS = [
  "/api/me",
  "/api/me/state",
  "/api/me/watcher-env",
];

/** 會改到專案清單、成員資格或角色。成功後請連著的人重讀，不然要重新整理網頁才看得到 */
const CHANGES_PROJECTS = new Set([
  "/api/projects",
  "/api/projects/:id",
  ...[
    "members",
    "members/:pid",
    "visibility",
    "repo",
    "code",
    "slug",
    "dm",
    "roles/:key",
    "archive",
    "unarchive",
    "delete",
    "restore",
    "join",
    "join-settings",
  ].map((action) => `/api/projects/:id/${action}`),
  "/api/members/matrix",
  ...[
    "projects",
    "project-roles",
    "workspace-role",
    "platform-role",
    "remove",
    "disable",
    "enable",
  ].map((action) => `/api/participants/:id/${action}`),
  "/api/leave",
  "/api/join-requests/:id/approve",
  "/api/project-creation-requests/:id/approve",
  "/api/role-proposals/:id/create",
  "/api/admin/demo",
  "/api/admin/transfer",
]);
export const changesProjects = (path: string) => CHANGES_PROJECTS.has(path);
