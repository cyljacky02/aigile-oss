import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const dir = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// public/ 原樣複製到 dist/（伺服器也 import 的純函式、接入腳本、字典照舊用固定網址）；index.html 由 web/ 覆蓋
export default defineConfig({
  root: dir('.'),
  publicDir: dir('../public'),
  plugins: [react()],
  build: {
    outDir: dir('../dist'),
    emptyOutDir: true,
    // 第一次開網頁一定要的程式合成兩個檔，不要幾十個小檔（自架 HTTP/1.1 時每個檔都要排隊）：
    // vendor＝套件（很少變，改版後通常還在瀏覽器快取裡）；index＝自己的程式（沿用 index 檔名，測試認這個名字）。
    // 頁面、彈窗照舊各自一包，用到才下載（shared/lazy.tsx）
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor', test: /node_modules/, tags: ['$initial'] },
            { name: 'index', tags: ['$initial'] },
            // 收件匣原本要抓 16 個 JS，HTTP/1.1 下會擋住 /api/me。
            // 先把訊息頁也用到的回覆與附件分出來，避免開訊息就得下載整個看板。
            {
              name: 'board-shared',
              test: /[/\\](auth-reply|attachments)[/\\]|[/\\](reason-modal|flow-qa-modal|undo-reply|motion|card-text|mention-segments|flow-qa-open)\.tsx?$/,
              includeDependenciesRecursively: true,
            },
            {
              name: 'board-pages',
              test: /[/\\]app[/\\]board-pages\.tsx$/,
              includeDependenciesRecursively: true,
            },
          ],
        },
      },
    },
  },
});
