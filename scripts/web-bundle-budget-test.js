// React 網頁第一次打開要下載的程式量（防止頁面、彈窗又被外框直接 import 回第一包）
// 建置到暫存資料夾、讀 Vite 的 manifest，從入口沿著靜態 import 算出一定會下載的 JS（未壓縮與 gzip）；
// 另外算登入後預設首頁（board-pages）與訊息頁要多下載的量。超過上限就列出最大的幾個檔（量法在 web-bundle-budget.js）
// 調整上限：真的需要變大時改下面的數字並在 PR 說明原因
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBudget } from './web-bundle-budget.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const KB = 1000;
// 2026-12 量到：入口 603 kB（gzip 196，3 個檔）、首頁 734（243）、訊息頁 730（243）；上限多留約 8–10%
// 首頁與訊息頁的數字含入口（登入後打開那一頁總共要下載的量）
const BUDGET = {
  entry: { raw: 660 * KB, gzip: 215 * KB },
  'src/app/board-pages.tsx': { raw: 800 * KB, gzip: 265 * KB, files: 7 },
  'src/app/messages-screen.tsx': { raw: 800 * KB, gzip: 265 * KB },
};

let build;
try {
  ({ build } = await import('vite'));
} catch {
  console.log('web-bundle-budget-test：沒有安裝 vite（只裝了伺服器套件），略過');
  process.exit(0);
}

const { lines, failed } = await checkBudget({
  budget: BUDGET,
  build: outDir =>
    build({
      configFile: path.join(root, 'web/vite.config.ts'),
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true, manifest: true, sourcemap: false },
    }),
});
for (const line of lines) console.log(line);
if (failed.length) {
  console.error(`\n${failed.join('\n')}\n多半是外框或首頁直接 import 了頁面、彈窗；改從功能的 index（lazyPage／lazyModal）引用`);
  process.exitCode = 1; // 設結束碼就好：暫存資料夾在 checkBudget 裡一律清掉（web-bundle-budget-cleanup-test.js）
} else {
  console.log('web-bundle-budget-test：全部通過');
}
