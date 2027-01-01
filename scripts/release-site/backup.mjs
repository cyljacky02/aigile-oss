// 備份：跟網頁一樣一頁一頁匯出、匯入到空站，再逐列比對。
import assert from 'node:assert/strict';
import { PASSWORD } from './fill.mjs';

export async function exportBackup(site, who) {
  const info = await site.ok(who, '/api/admin/backup?files=1'), tables = {}, docs = {};
  for (const { name } of info.tables) {
    tables[name] = [];
    for (let after = 0; after !== null;) { const page = await site.ok(who, `/api/admin/backup/rows?table=${name}&files=1&after=${after}`); tables[name].push(...page.rows); after = page.next; }
  }
  for (const id of info.docs) docs[id] = (await site.call(who, `/api/admin/backup/doc?id=${id}`)).bytes;
  return { info, tables, docs };
}

/** 空站的預設管理員：改好帳密、驗證過 */
export async function firstAdmin(site, adminPassword) {
  const first = await site.ok(null, '/api/auth/password', 'POST', { username: 'admin', password: adminPassword });
  await site.ok(first, '/api/me/password', 'PUT', { username: 'chief', currentPassword: adminPassword, newPassword: PASSWORD, newPasswordAgain: PASSWORD });
  const { token } = await site.ok(null, '/api/auth/password', 'POST', { username: 'chief', password: PASSWORD });
  await site.ok({ token }, '/api/auth/reauth', 'POST', { password: PASSWORD });
  return { name: 'chief', token };
}
const head = ({ info: { format, formatVersion, appVersion } }) => ({ format, formatVersion, appVersion });
export const beginRestore = (site, who, backup) => site.call(who, '/api/admin/restore/begin', 'POST', head(backup));

export async function importBackup(site, who, backup) {
  const { restoreId } = await site.ok(who, '/api/admin/restore/begin', 'POST', head(backup));
  for (const [table, rows] of Object.entries(backup.tables)) for (let i = 0; i < rows.length; i += 200) await site.ok(who, '/api/admin/restore/rows', 'POST', { table, rows: rows.slice(i, i + 200), restoreId });
  for (const [id, bytes] of Object.entries(backup.docs)) await site.ok(who, `/api/admin/restore/doc?id=${id}&restoreId=${restoreId}`, 'POST', new Uint8Array(bytes));
  return site.ok(who, '/api/admin/restore/finish', 'POST', { restoreId });
}

/** 匯入一定會改的：上線狀態歸零、快取的版本號換新、多一筆匯入的紀錄 */
const settledRow = (table, row) => {
  if (table === 'participants') return { ...row, last_seen_at: 0, standby_at: 0 };
  if (table === 'app_settings' && row.key === 'projects_ver') return null;
  return table === 'audit_log' && row.action === 'backup.restore' ? null : row;
};
/** 匯入後再匯出，跟原本的備份逐列比。回傳不同的表，每張一行 */
export function compareBackup(before, after) {
  const key = row => JSON.stringify(row);
  const lines = [];
  for (const [table, rows] of Object.entries(before.tables)) {
    const [was, is] = [rows, after.tables[table]].map(list => list.map(row => settledRow(table, row)).filter(Boolean)), now = new Set(is.map(key)), old = new Set(was.map(key));
    const gone = was.filter(row => !now.has(key(row))), added = is.filter(row => !old.has(key(row)));
    if (gone.length || added.length) lines.push(`${table}：少了 ${gone.length} 列、多了 ${added.length} 列，例如 ${JSON.stringify(gone[0])?.slice(0, 300)} → ${JSON.stringify(added[0])?.slice(0, 300)}`);
  }
  assert.deepEqual(Object.keys(after.docs).sort(), Object.keys(before.docs).sort(), '文件的清單');
  for (const [id, bytes] of Object.entries(before.docs)) assert.ok(bytes.equals(after.docs[id]), `文件 ${id} 的內容`);
  return lines;
}
