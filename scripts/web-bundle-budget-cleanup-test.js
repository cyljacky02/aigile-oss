// 網頁程式量檢查（web-bundle-budget.js）：超過上限、建置失敗時也要把暫存的建置資料夾刪掉，
// 不能在 try 裡直接 process.exit（finally 不會跑，每次失敗都留下一份幾 MB 的建置）
// 不跑 Vite：用假的建置寫出最小的 manifest 與 index.html
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkBudget } from './web-bundle-budget.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-budget-cleanup-'));
const leftovers = () => fs.readdirSync(tmpRoot);
const fakeBuild = async outDir => {
  fs.mkdirSync(path.join(outDir, '.vite'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'assets'));
  fs.writeFileSync(path.join(outDir, 'assets/index-a.js'), 'x'.repeat(5000));
  fs.writeFileSync(path.join(outDir, 'assets/page-b.js'), 'y'.repeat(3000));
  fs.writeFileSync(path.join(outDir, 'index.html'), '<script type="module" src="/assets/index-a.js"></script>');
  fs.writeFileSync(
    path.join(outDir, '.vite/manifest.json'),
    JSON.stringify({
      'index.html': { file: 'assets/index-a.js', isEntry: true },
      'src/page.tsx': { file: 'assets/page-b.js', imports: ['index.html'] },
    }),
  );
};

try {
  // 1. 通過：量到兩項，暫存資料夾刪掉
  const ok = await checkBudget({
    budget: { entry: { raw: 10_000, gzip: 10_000 }, 'src/page.tsx': { raw: 10_000, gzip: 10_000 } },
    build: fakeBuild,
    tmpRoot,
  });
  assert.deepEqual(ok.failed, []);
  assert.equal(ok.lines.length, 2);
  assert.match(ok.lines[1], /^src\/page\.tsx：8\.0 kB/, '頁面的量含入口：' + ok.lines[1]);
  assert.deepEqual(leftovers(), [], '通過時不留暫存');

  // 2. 超過上限：回報最大的檔，暫存資料夾照樣刪掉
  const over = await checkBudget({ budget: { entry: { raw: 100, gzip: 100 } }, build: fakeBuild, tmpRoot });
  assert.equal(over.failed.length, 1);
  assert.match(over.failed[0], /entry 超過上限[\s\S]*assets\/index-a\.js/);
  assert.deepEqual(leftovers(), [], '超過上限時也不留暫存');

  // 3. 建置失敗：錯誤往外丟，暫存資料夾照樣刪掉
  await assert.rejects(
    checkBudget({
      budget: { entry: { raw: 1, gzip: 1 } },
      build: async () => {
        throw new Error('build broke');
      },
      tmpRoot,
    }),
    /build broke/,
  );
  assert.deepEqual(leftovers(), [], '建置失敗時也不留暫存');
  console.log('web-bundle-budget-cleanup-test：全部通過');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
