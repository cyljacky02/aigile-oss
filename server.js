// 本機啟動：node server.js。先檢查 Node 版本和套件，再載入伺服器本體（server-main.js）。
// 要分兩個檔：import 會在執行任何一行之前全部載入，寫在同一個檔就來不及說明缺了什麼
import './scripts/node-version.mjs';

await import('./server-main.js').catch(e => {
  if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e;
  console.error(`缺少執行需要的套件，請先執行 npm ci --omit=dev，或改用 npm start（會自動安裝）。\n${e.message}`);
  process.exit(1);
});
