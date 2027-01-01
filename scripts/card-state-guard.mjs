// 測試用：伺服器程式（src/）寫 cards.status／status_id 時，SQL 不是 src/cards/card-state.ts 組的就丟錯。
// import 這個檔就生效，並經 NODE_OPTIONS 帶進之後開的子程序（測試起的伺服器）。測試自己直接塞資料不受限。
import fs from 'node:fs';

export const appRoots = [new URL('../src/', import.meta.url).href];
export const BYPASS = 'CARD_STATE_BYPASS';

// 這句 SQL 有沒有寫到 cards 的 status／status_id
export function writesCardState(sql) {
  const s = sql.replace(/'(?:[^']|'')*'/g, "''"); // 字串內容不算
  for (const m of s.matchAll(/\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+"?cards"?(?![\w"])\s*(\(([^)]*)\))?/gi)) {
    if (!m[1] || m[2].split(',').some(c => /^\s*"?status(_id)?"?\s*$/i.test(c))) return true;
  }
  for (const m of s.matchAll(/\bUPDATE\s+(?:OR\s+\w+\s+)?"?cards"?(?![\w"])(?:\s+AS\s+\w+)?\s+SET\s/gi)) {
    // 只看這個 UPDATE 最外層的 SET 清單（子查詢裡的比較不算）
    let depth = 0, top = '';
    for (let i = m.index + m[0].length; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') depth--;
      else if (!depth) {
        if (/^\sWHERE\b/i.test(s.slice(i, i + 7))) break;
        top += s[i];
      }
    }
    if (/(^|,)\s*"?status(_id)?"?\s*=/i.test(top)) return true;
  }
  return false;
}

function fromApp() {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const frames = new Error().stack.split('\n').slice(1);
  Error.stackTraceLimit = limit;
  return frames.some(line => appRoots.some(root => line.includes(root) && !line.includes(root + 'node/db-')));
}

globalThis[Symbol.for('aigile.sqlCheck')] = sql => {
  if (!writesCardState(sql) || globalThis[Symbol.for('aigile.cardStateSql')]?.has(sql) || !fromApp()) return;
  const message = `${BYPASS}：卡片狀態要經 src/cards/card-state.ts 寫入：${sql.replace(/\s+/g, ' ').slice(0, 200)}`;
  // 呼叫端可能把錯誤吞掉，所以另外記一筆給 run-all 檢查
  if (process.env.AIGILE_CARD_STATE_REPORT) fs.appendFileSync(process.env.AIGILE_CARD_STATE_REPORT, message + '\n');
  console.error(message);
  throw new Error(message);
};

const self = `--import=${import.meta.url}`;
if (!process.env.NODE_OPTIONS?.includes('card-state-guard.mjs')) process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, self].filter(Boolean).join(' ');
