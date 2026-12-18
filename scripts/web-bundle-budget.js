// 量 React 網頁第一次打開要下載的程式量（web-bundle-budget-test.js 用；建置那一步可以換掉，方便測試）
// 建置到暫存資料夾、讀 Vite 的 manifest，從入口沿著靜態 import 算出一定會下載的 JS（未壓縮與 gzip）；
// 另外算 budget 裡列的頁面要多下載的量。不管通過、超過上限還是建置失敗，暫存資料夾都會刪掉
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const KB = 1000;
const kb = n => (n / KB).toFixed(1) + ' kB';

/**
 * budget：{ entry: { raw, gzip }, '<manifest key 結尾>': { raw, gzip } }
 * build(outDir)：把網頁建置到 outDir（要有 index.html 與 .vite/manifest.json）
 * 回 { lines：每項的量測結果, failed：超過上限的說明（空陣列＝全部通過） }
 */
export async function checkBudget({ budget, build, tmpRoot = os.tmpdir() }) {
  const outDir = fs.mkdtempSync(path.join(tmpRoot, 'aigile-budget-'));
  try {
    await build(outDir);
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, '.vite/manifest.json'), 'utf8'));
    const size = new Map();
    const sizeOf = file => {
      if (!size.has(file)) {
        const buf = fs.readFileSync(path.join(outDir, file));
        size.set(file, { raw: buf.length, gzip: zlib.gzipSync(buf, { level: 9 }).length });
      }
      return size.get(file);
    };
    // 一個 manifest 項目與它靜態 import 的全部 JS（不含動態 import）
    const closure = (key, seen = new Set()) => {
      const item = manifest[key];
      if (!item || seen.has(item.file)) return seen;
      seen.add(item.file);
      for (const dep of item.imports ?? []) closure(dep, seen);
      return seen;
    };
    const total = files =>
      [...files].reduce((s, f) => ({ raw: s.raw + sizeOf(f).raw, gzip: s.gzip + sizeOf(f).gzip }), { raw: 0, gzip: 0 });
    // 入口：index.html 實際載入的 /assets/*.js（合併過的 chunk 不一定標 isEntry），再沿著靜態 import 走
    const keyOfFile = Object.fromEntries(Object.entries(manifest).map(([k, v]) => [v.file, k]));
    const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    const entry = new Set();
    for (const [, file] of html.matchAll(/<script[^>]+src="\/(assets\/[^"]+\.js)"/g)) {
      if (keyOfFile[file]) closure(keyOfFile[file], entry);
      else entry.add(file);
    }
    if (!entry.size) throw new Error('index.html 裡找不到 /assets/*.js');
    const report = { entry };
    for (const key of Object.keys(budget)) {
      if (key === 'entry') continue;
      const dynKey = Object.keys(manifest).find(k => k.endsWith(key));
      if (!dynKey) throw new Error(`manifest 裡找不到 ${key}（檔案改名了？請更新 BUDGET）`);
      report[key] = closure(dynKey, new Set(entry)); // 從入口出發：入口已下載的不重算
    }
    const lines = [];
    const failed = [];
    for (const [key, files] of Object.entries(report)) {
      const t = total(files);
      const cap = budget[key];
      lines.push(`${key}：${kb(t.raw)}（gzip ${kb(t.gzip)}），上限 ${kb(cap.raw)}（gzip ${kb(cap.gzip)}），${files.size} 個檔`);
      if (cap.files != null && files.size > cap.files) {
        failed.push(`${key} 需要 ${files.size} 個 JS 檔，超過 ${cap.files} 個的上限。請檢查分包，避免開頁請求排隊。`);
      }
      if (t.raw > cap.raw || t.gzip > cap.gzip) {
        const top = [...files].sort((a, b) => sizeOf(b).raw - sizeOf(a).raw).slice(0, 8);
        failed.push(`${key} 超過上限；最大的檔：\n${top.map(f => `  ${kb(sizeOf(f).raw)}  ${f}`).join('\n')}`);
      }
    }
    return { lines, failed };
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}
