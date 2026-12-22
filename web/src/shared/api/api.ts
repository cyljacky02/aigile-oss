import { errorText, translateResponse, L, t } from '../i18n';
import { workspaceHeaders, workspaceId } from '../auth/store';

export class ApiError extends Error {
  code?: string;
  status?: number;
  /** 伺服器原文（中文）：表單用來對出錯的是哪一欄 */
  raw?: string;
  detail?: Record<string, unknown>;
  field = '';
  suggestion = '';
  captchaRequired = false;
}

interface Hooks {
  token: () => string | null;
  /** Token 失效 */
  expired: () => void;
  /** 敏感操作要再驗證身分；回 true＝通過，重送一次 */
  reauth: () => Promise<boolean>;
  /** 成功寫入後伺服器可能發了訊息 */
  wrote: () => void;
  warn: (message: string) => void;
}
const hooks: Hooks = {
  token: () => null,
  expired: () => {},
  reauth: async () => false,
  wrote: () => {},
  warn: () => {},
};
export const setApiHooks = (next: Partial<Hooks>) => Object.assign(hooks, next);

const WRITES_MSG =
  /^\/api\/(messages|cards|decisions|dm|suggestions)(\/|\?|$)|^\/api\/projects\/[^/]+\/(join-requests|kb\/organize|archive|unarchive)/;

export interface ApiOptions {
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  explicitWorkspace?: boolean;
  reauthed?: boolean;
}

// 管理員打開沒加入的專案時，請伺服器把這個專案也放進「不指定專案」的訊息與卡片清單
let openManaged = '';
/** 回傳有沒有變 */
export function setOpenManaged(project: string) {
  if (openManaged === project) return false;
  openManaged = project;
  return true;
}

function headers(multipart: boolean, token: string | null, explicitWorkspace: boolean) {
  const h: Record<string, string> = multipart ? {} : { 'Content-Type': 'application/json' };
  if (token) {
    Object.assign(h, workspaceHeaders());
    if (explicitWorkspace) h['X-Aigile-Workspace'] = workspaceId || 'default';
    h.Authorization = `Bearer ${token}`;
  }
  if (openManaged) h['X-Aigile-Also'] = encodeURIComponent(openManaged);
  if (document.hidden) h['X-Aigile-Bg'] = '1'; // 背景分頁，伺服器少寫在線時間
  return h;
}

interface Early {
  token: string;
  workspaceId: string;
  reqs: Record<string, Promise<Response>>;
}
declare global {
  interface Window {
    /** public/early.js 在程式下載完之前先發出去的請求 */
    __aigileEarly?: Early;
  }
}
const EARLY_MS = 15_000; // 開頁過這麼久就不接手，免得拿到舊資料
function takeEarly(path: string, token: string | null) {
  const early = window.__aigileEarly;
  if (!early || performance.now() > EARLY_MS) return null;
  if (early.token !== token || (early.workspaceId || '') !== workspaceId || !early.reqs[path]) return null;
  const request = early.reqs[path];
  delete early.reqs[path]; // 每個只用一次，之後照常重發
  return request;
}

async function send(path: string, token: string | null, options: ApiOptions) {
  const { method = 'GET', body, timeoutMs = 0, explicitWorkspace = false } = options;
  const ctl = timeoutMs ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : 0;
  const multipart = body instanceof FormData;
  try {
    const early = method === 'GET' && !openManaged ? takeEarly(path, token) : null;
    if (early) return await early;
    return await fetch(path, {
      method,
      signal: ctl?.signal,
      headers: headers(multipart, token, explicitWorkspace),
      body: multipart ? body : body ? JSON.stringify(body) : undefined,
    });
  } catch {
    const timeout = !!ctl?.signal.aborted;
    const err = new ApiError(timeout ? t('連線逾時') : t('連線失敗'));
    err.code = timeout ? 'TIMEOUT' : 'NETWORK';
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

interface ErrorBody {
  message?: string;
  code?: string;
  captchaRequired?: boolean;
  suggestion?: string;
  field?: string;
}
function toError(status: number, error: ErrorBody | undefined) {
  const message = error?.message || `HTTP ${status}`;
  const err = new ApiError(errorText(error?.code, message));
  err.raw = message;
  err.status = status;
  err.code = error?.code;
  err.detail = error as Record<string, unknown> | undefined;
  err.captchaRequired = !!error?.captchaRequired;
  err.suggestion = error?.suggestion || '';
  err.field = error?.field || '';
  return err;
}

export async function api<T = Record<string, unknown>>(path: string, options: ApiOptions = {}): Promise<T> {
  const token = hooks.token();
  const response = await send(path, token, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = toError(response.status, data?.error);
    if (err.code === 'INVALID_TOKEN' || err.code === 'TOKEN_EXPIRED') hooks.expired();
    if (err.code === 'REAUTH_REQUIRED' && !options.reauthed) {
      if (!(await hooks.reauth()) || hooks.token() !== token)
        throw new ApiError(L('已取消操作', 'Action cancelled'));
      return api<T>(path, { ...options, reauthed: true });
    }
    throw err;
  }
  translateResponse(data);
  const method = options.method ?? 'GET';
  if (method !== 'GET' && WRITES_MSG.test(path)) hooks.wrote();
  if (method === 'POST' && path === '/api/messages' && data.warnings?.length)
    hooks.warn(data.warnings.join('\n'));
  return data as T;
}
