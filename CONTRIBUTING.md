# 參與開發

謝謝你願意幫忙！這份文件說明怎麼在本機跑起來、怎麼測試、送 PR 前要注意什麼。參與本專案請遵守[行為準則](CODE_OF_CONDUCT.md)。

## 本機開發

需要 Node.js 22.13 以上（建議 24）。`npm start` 會自動安裝需要的套件，用 SQLite 可直接啟動。要跑測試、使用 PostgreSQL 或擷取 PDF 的文字，先跑 `npm install`。

```bash
npm start      # http://localhost:3000，資料存在 ./data
```

第一次打開會自動建好「預設專案」和管理員帳號 admin／admin（第一次登入要先改帳號和密碼）。測試模式（`AIGILE_TEST_PROJECTS=1`，或直接呼叫 `createApp`）不建預設管理員，第一位註冊的人就是管理員。

## 測試

```bash
npm test                 # 跑完整測試（scripts 內約 263 支＋單元測試＋Playwright 兩版畫面測試；CI 跑完一輪約 20 分鐘），最後列出失敗項目
npm test -- skill        # 只跑檔名含 skill 的測試
node scripts/<名稱>-test.js   # 單獨跑一支（Node 22.18 以上；較舊的用 npm test -- <名稱>）
```

- 測試會在暫存資料夾開獨立的本機伺服器，不會碰你的 `./data`。
- 需要兩個專案的測試會設 `AIGILE_TEST_PROJECTS=1`，讓伺服器先建「預設專案」「第二專案」兩個固定代號的專案。
- 檔名結尾是 `-ui-test.js` 的是畫面測試，會用無頭的 Chrome 或 Edge；本機找不到瀏覽器時測試會印出略過原因，並在結尾明確印出「略過 N 支畫面測試」。
- SQLite 是預設測試環境。要驗證 PostgreSQL，將 `AIGILE_TEST_PG_URL` 指向本機測試資料庫，再跑 `npm test`。測試會用獨立 schema。
- 測試只呼叫測試環境的程式與資料庫。

## 送 PR 前

1. `npm test` 全部通過。
2. 新功能或修 bug 附一支測試：修 bug 的測試要在修正前會失敗。
3. 改了給 AI 看的規則或接入設定，請跑 `node scripts/doc-rules-test.js`。規則版最多 7,000 字，各工具的初次接入與重新接上設定各最多 7,500 字。
4. 註解說明程式行為和設計理由。提交訊息用功能或修正的名稱描述改動。
5. 改了 `public/` 底下給 AI 下載的腳本（`watcher.mjs`、`aigile-setup.mjs` 等），雜湊會自動重算，不用手改。
6. 新增或修改網頁上的中文（`web/src`、`web/index.html`、伺服器回的錯誤訊息），要在 `public/i18n/en.js` 補英文，React 文案使用 `L()` 或 `t()`（中文原文當 key，用詞照開頭的用詞表）；`node scripts/i18n-scan.js` 列出還沒翻的，`i18n-test` 會擋。訊息內文、協定標籤（`[接單]`、`[完成]`…）不翻。

## 後端程式

後端正在從 JavaScript 逐步換成 TypeScript＋Hono。做法、原因和還沒搬的部分見[後端架構](docs/backend-architecture.md)。

- 新的 API 用 TypeScript 寫，照 `src/audit-log.ts`：一個檔案一個功能，匯出一個接收相依項目的函式，回傳 `new Hono<ApiEnv>()`，在 `core.js` 用 `api.route('/', …)` 掛上。模組還有功能要給別處用時，回傳 `{ routes, … }`（見 `src/push.ts`）。改既有的 JavaScript API 不必順便搬。
- 登入、工作區、專案隔離、還原鎖都由 `core.js` 的 `guard` 處理，兩種寫法共用。模組只做自己的權限（例如 `requireAdmin`），不要自己解析 Token。TypeScript 模組一律要登入；不用登入的 API 目前只能用 `route(…, { open: true })`。
- 回傳資料一律用 `c.json()`。`guard` 會在裡面拿掉其他成員所屬、但看的人不在的專案，並在 AI 讀取時標示人寫的內容；自己 `new Response(JSON.stringify(…))` 會跳過。這不是權限檢查，查詢本身仍要只取看得到的資料。
- 失敗就 `throw new ApiError(狀態, 代碼, 中文訊息)`。模組不要設 `onError`，也不要用 `app.all`：前者會讓失敗的寫入被當成成功；後者可能在 `guard` 檢查另一支 API 的權限後執行，沒有其他路徑對得上時則回 404。
- 查詢參數用 `api.ts` 的 `queryOf(c)` 讀，不用 `c.req.query()`，兩者對壞掉的 % 編碼結果不同。
- 輸入有固定格式時用 zod 檢查。搬既有 API 時，預設值、錯誤代碼和檢查順序都要一樣；先寫測試在舊程式上跑過，再搬（用 `scripts/contract-kit.mjs`，新舊各跑一次、設 `CONTRACT_LOG` 就能逐字比對）。
- 路徑先註冊的優先，固定路徑（`/api/files/audit`）要寫在參數路徑（`/api/files/:id`）前面。
- `src/*.ts` 在 Node 和 Workers 都要能跑，只用 Web 標準 API；型別語法要能直接去掉（不用 `enum`、建構子參數屬性），import 要寫副檔名。
- `/api/response-items` 會直接呼叫另外 8 支 JavaScript API 的 handler（見 `core.js` 的 `source`）。搬其中一支時，把查詢抽成函式給兩邊用（例如 `join.ts` 的 `pendingRequests`）。
- 資料列的型別用 `api.ts` 的 `Row<"表名", "欄位" | …>`，`LEFT JOIN` 過來的欄位加 `Joined<…>`，不要自己寫 interface。它只保證欄位名稱和型別跟 `schema.sql` 一致，不檢查 SQL 有沒有選這些欄位，所以每句 SQL 都要有測試跑過。
- `npm run server:check` 檢查型別、lint 和格式，也會找出 `src/*.js` 裡沒定義的名稱；`node scripts/worker-smoke.mjs` 用本機 workerd 跑一遍 Workers 版。

## 相依套件

原則是**少而且有理由**，不是零相依。

- 平台內建的功能夠用就用內建的，例如 `fetch`、Web Crypto、`node:sqlite`。
- 維護良好的套件能明顯改善可維護性、正確性、安全性或開發效率時，就用套件，不要自己重寫一份。
- PR 要寫清楚為什麼需要這個套件、為什麼內建功能不夠。
- 伺服器執行要用的放 `dependencies`，版本寫死，而且要能在 Node 和 Workers 上跑。只有某個功能才用到的放 `optionalDependencies`，沒裝時要說清楚怎麼裝。其餘放 `devDependencies`。
- 例外：`public/*.mjs` 和 `packages/aigile-launcher` 會下載到成員的電腦直接執行，那裡沒有 `npm install`，所以只能用 Node 內建功能。

## 資料表變更

以 1.0 的 `src/schema.sql` 為基準，改資料表一定要三件一起做：

1. 在 `migrations/` 新增 `NNN_說明.sql`：三位數編號接著最後一個（001 起）、英文小寫說明，例 `001_add_nickname.sql`。已經發佈的升級檔只增不改；要修就再加一個。
2. 把 `src/schema.sql` 改成最新的完整結構（全新的站直接用它建表，現有升級會標成已套、不重跑），全部用 `IF NOT EXISTS`。
3. 執行 `node scripts/db-tables.mjs`，重新產生 TypeScript 用的 `src/db-tables.ts`。忘了的話 `npm run server:check` 和 CI 會失敗。

- Docker／本機（`node server.js`）啟動時自動套沒套過的，每個升級一個交易；失敗會整個回復、印出檔名與原因、停止啟動。已套過的記在資料庫的 `schema_migrations` 表。
- Cloudflare D1：`npm run cf:db:migrate` 一次套完（`npm run deploy` 也會先跑）；`-- --local` 對本機模擬的 D1。
- **不要直接 `DROP TABLE` 重建。** 升級時外鍵是開著的，參照這張表的資料可能連帶被刪掉或清空，而且不一定會報錯。能用 `ALTER TABLE` 就用；SQLite 真的要重建時，照 `scripts/fixtures/rebuild-messages.sql` 和 `rebuild-cards.sql`：
  1. 拿掉用到這張表的 view 和觸發器，升級後 `schema.sql` 會建回來。
  2. 把參照這張表的資料搬到 `keep_…`，原本的清掉，並記下流水號（`sqlite_sequence`）。`PRAGMA defer_foreign_keys` 不夠。
  3. 建 `…_new`、搬資料、`DROP`、改名。`INSERT` 和 `SELECT` 都要列出欄位，**不要用 `SELECT *`**：從舊版升級的站有 13 張表的欄位順序跟 `schema.sql` 不同，資料會放錯欄。
  4. 把資料和流水號放回來，刪掉 `keep_…`。
  5. Postgres 另外寫 `migrations/pg/NNN_說明.sql`，通常一句 `ALTER TABLE` 就夠。
- `migration-safety-test` 會在有資料的站上跑每個新的升級檔，比對資料，再確認結構跟全新安裝一樣。升級檔本來就要刪改資料時，把測試回報的那幾行抄進 `INTENDED` 並寫原因。測試資料是產生的，升級檔有特定的 `WHERE` 條件時，另外寫測試驗證。
- 測試：`migrations-test` 會檢查全新站、從 1.0 升級、重複啟動不重跑、失敗回復；`schema-test` 檢查 `schema.sql` 有包含升級檔加的每個欄位與索引。新增升級檔時在 `migrations-test` 或另一支測試裡驗一次「舊資料升級後還在、程式讀得到新欄位」。

## 發佈後要人工確認

測試沒辦法真的按「部署到 Cloudflare」與連 GitHub，第一次公開 push 或改了 `wrangler.toml`、`package.json` 的 `deploy`／`cloudflare` 後，用一個沒部署過的 Cloudflare 帳號實際走一次：

1. 打開 README 的「Deploy to Cloudflare」按鈕，確認它讀到這個 repo，並列出 D1（`DB`）與 R2（`DOCS`）要新建、說明文字是 `package.json` 的 `cloudflare.bindings`。
2. 確認有要你填 `ADMIN_PASSWORD`、`ROOM_CODE`（來自 `.dev.vars.example`）。
3. 建置紀錄裡 `npm run deploy` 有跑 `node scripts/migrate.js`（印出「全新的 D1：建立資料表」與「完成：資料庫版本 N」），而且成功。
4. 部署完開網址，用 admin 和你填的密碼登入，會要你改帳號密碼，改完出現「第一次設定」。
5. 上傳一份專案文件、下載回來（確認 R2 綁定有效）；發一則訊息、建一張卡。
6. 帳號沒開通 R2 時按鈕會怎樣：照 README 刪掉 `[[r2_buckets]]` 後能部署、其他功能正常。
7. 管理頁「有新版本」：在 GitHub 發一個比目前版本新的 release，管理員打開「成員與權限 › 系統」看得到提示（一天查一次，可設 `UPDATE_CHECK=0` 關掉）。

## 授權

送出的貢獻以本專案的 [MIT 授權](LICENSE) 釋出。
