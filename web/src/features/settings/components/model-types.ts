// 模型設定的型別與小格式（舊版 MC_STATUS、mcTime、mcLogText、fmtK）
import { L } from '../../../shared/i18n/index.ts';

export interface ModelKind {
  key: string;
  label: string;
  url: string;
  official?: boolean;
}

export interface ModelConn {
  id: string;
  name: string;
  kind: string;
  kindLabel: string;
  url: string;
  hasKey?: boolean;
  keyLast4?: string;
  models: string[];
  official?: boolean;
  insecure?: boolean;
  status?: string;
  usedBy?: number;
  today?: { runs: number; tokens: number };
  lastTest?: string;
  lastTestAt?: string;
}

export interface ModelLogEntry {
  at: string;
  byName?: string;
  text?: string;
  moved?: { name: string; last4?: string };
}

export interface ProjectModelsRes {
  canEdit: boolean;
  masterKey?: string;
  leaders?: string[];
  kinds: ModelKind[];
  connections: ModelConn[];
  log?: ModelLogEntry[];
}

export const STATUS: Record<string, [string, string]> = {
  ok: ['green', '✓ 可以用'],
  key_error: ['red', '⚠ 金鑰錯'],
  quota: ['red', '⚠ 額度用完'],
  unreachable: ['red', '⚠ 連不到'],
  model_error: ['red', '⚠ 模型不存在'],
  error: ['red', '⚠ 出錯'],
  untested: ['grey', '還沒測試'],
};

export const fmtK = (n: number) =>
  n >= 1000 ? `${Math.round(n / 100) / 10}k`.replace('.0k', 'k') : String(n || 0);

const two = (n: number) => String(n).padStart(2, '0');
/** 模型設定的時間不顯示秒數 */
export function mcTime(iso?: string) {
  const d = new Date(iso ?? '');
  return Number.isNaN(d.getTime())
    ? ''
    : `${d.getMonth() + 1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** 搬家紀錄照語言組字；舊紀錄只有中文全文，從文字拆回名稱與末 4 碼 */
export function mcLogText(entry: ModelLogEntry) {
  const found = /^從全站設定搬過來：(.+?)(?:（••••(.+)）)?$/.exec(entry.text ?? '');
  const moved = entry.moved ?? (found ? { name: found[1]!, last4: found[2] } : null);
  if (!moved) return entry.text ?? '';
  const tail = moved.last4 ? `••••${moved.last4}` : '';
  return L(
    `從全站設定搬過來：${moved.name}${tail ? `（${tail}）` : ''}`,
    `Moved from site-wide settings: ${moved.name}${tail ? ` (${tail})` : ''}`,
  );
}
