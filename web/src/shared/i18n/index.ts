// 中英文：沿用 /i18n/i18n.js 的比對與 en.js 字典（中文原文當 key）。React 頁面不改 DOM，文字一律經這裡
type Vars = Record<string, string | number>;
interface I18n {
  lang: 'zh' | 'en';
  ready: Promise<unknown>;
  t: (key: string, vars?: Vars) => string;
  err: (code: string | undefined, message: string) => string;
  keep: (list: string[], mine?: string[]) => void;
  autoMsg: (text: string) => string;
}
declare global {
  interface Window {
    aigileI18n?: I18n;
  }
}

const fill = (text: string, vars?: Vars) =>
  vars ? text.replace(/\{(\w+)\}/g, (all, key) => (key in vars ? String(vars[key]) : all)) : text;

const win = typeof window !== 'undefined' ? window : undefined;

export const lang = () => win?.aigileI18n?.lang ?? 'zh';
export const t = (key: string, vars?: Vars) => win?.aigileI18n?.t(key, vars) ?? fill(key, vars);
/** 中英組法不同的短句（舊版 L／uiTxt） */
export const L = (zh: string, en: string) => (lang() === 'en' ? en : zh);

/** 依目前介面語言與 24 小時制格式化日期時間 */
export function formatDateTime(
  value: string | number | Date | null | undefined,
  options?: Intl.DateTimeFormatOptions,
): string {
  if (value === null || value === undefined || value === '') return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const locale = lang() === 'en' ? 'en-US' : 'zh-TW';
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    ...options,
  }).format(d);
}

export const formatShortTime = (value: string | number | Date | null | undefined): string =>
  formatDateTime(value, { year: undefined });

export const formatTimeOnly = (value: string | number | Date | null | undefined): string =>
  formatDateTime(value, { year: undefined, month: undefined, day: undefined });

export const formatMonthDay = (value: string | number | Date | null | undefined): string =>
  formatDateTime(value, { year: undefined, hour: undefined, minute: undefined });
/** 只有系統建的預設帳號「管理員」在英文介面顯示 Admin（舊版 personName），其他人名照原文 */
export const personName = (name: string) => (name === '管理員' && lang() === 'en' ? 'Admin' : name);
/** AI 的內建角色（使用體驗、程式開發…）在英文介面顯示英文名；自訂角色照原文 */
export const aiRoleName = (p: { role?: string; builtinRoleEn?: string }) =>
  (lang() === 'en' && p.builtinRoleEn ? p.builtinRoleEn : p.role) ?? '';
export const errorText = (code: string | undefined, message: string) =>
  win?.aigileI18n?.err(code, message) ?? message;
/** 英文字典載好（最多等 3 秒，照舊） */
export const i18nReady = () =>
  Promise.race([win?.aigileI18n?.ready, new Promise(done => setTimeout(done, 3000))]);

// 使用者打的字：交給翻譯程式記住，混在句子裡也照原文
const USER_KEYS = new Set(
  'name title next criteria blocker question recommendation impact afterNext role responsibility titlePrefix fileName folder folderName progress nextStep changes caution description duties shortName ownerName launcherName projectName byName'.split(
    ' ',
  ),
);
function walk(value: unknown, depth: number, out: string[], own: string[]) {
  if (!value || typeof value !== 'object' || depth > 6) return;
  if (Array.isArray(value)) {
    for (const item of value) walk(item, depth + 1, out, own);
    return;
  }
  const obj = value as Record<string, unknown>;
  const named = obj.cardId || obj.participantId || obj.shortCode || obj.slug;
  for (const [key, item] of Object.entries(obj)) {
    if (typeof item !== 'string') continue;
    if (named && key !== 'role' && USER_KEYS.has(key) && item !== '預設專案') own.push(item);
    if (USER_KEYS.has(key) || (key === 'reason' && obj.title)) out.push(item);
  }
  if (Array.isArray(obj.options)) for (const o of obj.options) if (typeof o === 'string') out.push(o);
  if (obj.auto === true && typeof obj.text === 'string') obj.text = window.aigileI18n?.autoMsg(obj.text);
  for (const item of Object.values(obj)) walk(item, depth + 1, out, own);
}
/** 英文介面：API 回應裡平台自動發的通知換成英文，並記住使用者打的字 */
export function translateResponse(data: unknown) {
  if (lang() !== 'en') return;
  const out: string[] = [];
  const own: string[] = [];
  walk(data, 0, out, own);
  if (out.length) window.aigileI18n?.keep(out, own);
}
