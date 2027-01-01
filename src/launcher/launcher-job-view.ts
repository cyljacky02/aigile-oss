// 啟動紀錄怎麼給人看：等候中、過期、視窗現在的狀況。只整理讀好的資料，不查資料庫
import type { launcher_jobs, launchers } from "../db/schema.ts";
import { isLauncherOnline } from "./launcher-devices.ts";

export type Job = typeof launcher_jobs.$inferSelect;
type Launcher = typeof launchers.$inferSelect;

/** 多久沒動靜就算過期：電腦上正在問主人的時候，等久一點 */
export const JOB_TIMEOUT_MS = 30_000;
export const CONSENT_TIMEOUT_MS = 120_000;
export const TIMED_OUT = "電腦沒回應";
/** 開不到這麼久就關，多半是沒開成功 */
const SHORT_MS = 3 * 60_000;

/** 認得的原因才給人看：啟動器送來的文字可能有電腦上的路徑 */
const DETAILS = new Set<unknown>([
  "illegal_request",
  "illegal_action",
  "illegal_payload",
  "folder not registered",
  "folder missing",
  "window_still_open",
  "launcher_update_required",
  "tool not allowed",
  "spawn_failed",
  "awaiting_local_confirmation",
  "local_confirmed",
  "local_consent_required",
  "consent_denied",
  "dialog_unavailable",
  "confirmation_timeout",
  "request_expired",
  "folder_changed",
  TIMED_OUT,
  "電腦已停用",
  "電腦不在線",
]);
export function safeDetail(value: unknown) {
  if (DETAILS.has(value)) return value as string;
  return value ? "launch_failed" : "";
}
export const iso = (ms: number) => new Date(ms).toISOString();
export const isoOrNull = (ms: number | null | undefined) =>
  ms ? iso(ms) : null;

/** 還沒開好，或開好了還沒拿設定 */
export const isWaiting = ({ status, setup_claimed_at }: Job) =>
  status === "pending" || (status === "opened" && setup_claimed_at === null);
export function isLate(job: Job, now: number) {
  if (!isWaiting(job)) return false;
  const { status, detail, created_at, updated_at } = job;
  if (status === "pending" && detail === "awaiting_local_confirmation")
    return updated_at < now - CONSENT_TIMEOUT_MS;
  const isConfirmed = status === "pending" && detail === "local_confirmed";
  return (isConfirmed ? updated_at : created_at) < now - JOB_TIMEOUT_MS;
}
export const isWindowOpen = ({ status, window_closed_at }: Job) =>
  status === "opened" && window_closed_at === null;

export const pendingView = (job: Job) => ({
  id: job.id,
  launcherId: job.launcher_id,
  folder: job.folder,
  tool: job.tool,
  status: job.status,
  detail: safeDetail(job.detail),
  createdAt: iso(job.created_at),
  updatedAt: iso(job.updated_at),
});

/** 最後關掉的視窗 */
export function lastClosedOf(jobs: Job[]) {
  let last: Job | undefined;
  for (const job of jobs)
    if ((job.window_closed_at ?? -1) > (last?.window_closed_at ?? -1))
      last = job;
  if (!last) return null;
  const closedAt = last.window_closed_at as number;
  return {
    at: iso(closedAt),
    createdAt: iso(last.created_at),
    short: closedAt - last.created_at < SHORT_MS,
    /** 從網頁停的 */
    byWeb: last.wrap_requested_at !== null,
  };
}

/** 從網頁停好了，AI 有沒有收尾 */
export const stoppedView = (job: Job | undefined) =>
  job
    ? {
        at: iso(job.window_closed_at as number),
        wrapped: job.wrap_done_at !== null,
        saved: job.wrap_saved === 1,
      }
    : null;

/** 開著的視窗。電腦離線時也列得出來，可以先排著停止；舊版啟動器開的沒有 stop_hash，網頁停不了 */
export function windowView(
  open: Job[],
  launchers: Map<string, Launcher>,
  now: number,
) {
  const launcherOf = (job: Job) => launchers.get(job.launcher_id) as Launcher;
  const isOnline = (job: Job) => isLauncherOnline(launcherOf(job), now);
  const known = open.filter((job) => launchers.has(job.launcher_id));
  const online = known.filter(isOnline);
  const shown = online.length ? online : known.filter((job) => job.stop_hash);
  if (!shown.length) return null;
  const [first] = shown;
  const until = Math.max(...shown.map((job) => job.wrap_until ?? 0));
  return {
    jobIds: shown.map(({ id }) => id),
    launcherName: launcherOf(first).name,
    folder: first.folder,
    tool: first.tool,
    online: isOnline(first),
    windows: shown.map((job) => ({
      launcherName: launcherOf(job).name,
      folder: job.folder,
    })),
    canStop: shown.every((job) => !!job.stop_hash),
    stopping: shown.some((job) => job.wrap_requested_at !== null),
    /** 已經按了立刻關 */
    now: shown.some(
      (job) => job.stop_requested_at !== null && job.wrap_done_at === null,
    ),
    done: shown.every((job) => job.wrap_done_at !== null),
    until: isoOrNull(until),
  };
}
