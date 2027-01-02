# 參與開發

謝謝你願意幫忙！這份文件說明怎麼在本機跑起來、怎麼測試、送 PR 前要注意什麼。參與本專案請遵守[行為準則](CODE_OF_CONDUCT.md)。

## 本機開發

需要 Node.js 24 以上（24.11 起，建議 26）和本機的 PostgreSQL（建議 18，[安裝方式](docs/postgresql.md)）。用 Docker 開一個給開發和測試用：

```bash
docker run -d --name aigile-dev-pg -e POSTGRES_PASSWORD=test -e POSTGRES_DB=aigile_test -p 127.0.0.1:5432:5432 postgres:18-alpine -c max_connections=300
docker exec aigile-dev-pg createdb -U postgres aigile
npm install
echo 'DATABASE_URL=postgres://postgres:test@127.0.0.1:5432/aigile' >> .env
npm start      # http://localhost:3000，專案文件存在 ./data
```

第一次打開會自動建好「預設專案」和管理員帳號 admin／admin（第一次登入要先改帳號和密碼）。測試模式（`AIGILE_TEST_PROJECTS=1`，或直接呼叫 `createApp`）不建預設管理員，第一位註冊的人就是管理員。

## 測試

```bash
export AIGILE_TEST_PG_URL=postgres://postgres:test@127.0.0.1:5432/aigile_test   # PowerShell：$env:AIGILE_TEST_PG_URL = '…'
npm test                 # 跑完整測試（伺服器測試、單元測試、Playwright 畫面測試），最後列出失敗與偶發項目
npm test -- skill        # 只跑檔名含 skill 的測試
node scripts/<名稱>-test.js   # 單獨跑一支
```

- 測試會在暫存資料夾開獨立的本機伺服器，不會碰你的 `./data`。
- 依 CPU 核心數同時跑：伺服器測試最多 6 支、畫面測試最多 4 個 worker。用 `TEST_JOBS`、`PW_WORKERS` 調整，例如 `TEST_JOBS=2 PW_WORKERS=2 npm test`。
- 沒過的測試會重跑一次，重跑通過就算通過，另外列為「偶發」。
- 需要兩個專案的測試會設 `AIGILE_TEST_PROJECTS=1`，讓伺服器先建「預設專案」「第二專案」兩個固定代號的專案。
- 檔名結尾是 `-ui-test.js` 的是畫面測試，會用無頭的 Chrome 或 Edge；本機找不到瀏覽器時測試會印出略過原因，並在結尾明確印出「略過 N 支畫面測試」。
- 測試都在真的 PostgreSQL 上跑。`AIGILE_TEST_PG_URL` 只准指到本機，每支測試用自己的資料庫，從範本複製（`src/node/test-database.ts`），跑完刪掉。
- **「偶發」要當成真的問題查。** 先確認不是產品的問題：2026 年底查過的瀏覽器測試裡，好幾支是畫面在資料到齊前就先下了判斷。CI 會留下第一次失敗的錄影（`playwright-…`）。不要靠加長等待或多重跑幾次。
- 等「結果」，不要等固定的時間：畫面用 `until`、Playwright 的 `expect`，日誌用 `logged`。程式常常先寫檔才印日誌。
- 伺服器用 `PORT=0` 啟動，從 `listeningAt` 讀網址；等程序結束用 `stopChild`。
- `node scripts/release-upgrade-check.mjs`：用真的 2.1.1 建站再升級到現在這版，並確認更早的資料庫會被拒絕（要先 `git fetch --tags`）。`node scripts/ci/docker.mjs`：用真的 Docker 走一遍安裝、備份和升級。`node scripts/release-site-check.mjs`：真的執行 2.1.1，用它的 API 填滿一個站，升級後比對每一種人看到的，並接著用；加 `--large` 量大站的時間。改到升級或部署時跑。
- 測試只呼叫測試環境的程式與資料庫。

## 送 PR 前

1. 本機 `npm test` 全部通過。CI 只在 PR 要進 `main`、發佈前或手動觸發時才跑，其他分支以本機結果為準。
2. 新功能或修 bug 附一支測試：修 bug 的測試要在修正前會失敗。
3. 改了給 AI 看的規則或接入設定，請跑 `node scripts/doc-rules-test.js`。規則版最多 7,000 字，各工具的初次接入與重新接上設定各最多 7,500 字。
4. 註解說明程式行為和設計理由。提交訊息用功能或修正的名稱描述改動。
5. 改了 `public/` 底下給 AI 下載的腳本（`watcher.mjs`、`aigile-setup.mjs` 等），雜湊會自動重算，不用手改。動到啟動器或它附的腳本時，跑 `node scripts/launcher-version-guard.mjs` 看要不要升版本；在 `main` 上會跟上一版比，打標籤前也跑一次。
6. 新增或修改網頁上的中文（`web/src`、`web/index.html`、伺服器回的錯誤訊息），要在 `public/i18n/en.js` 補英文，React 文案使用 `L()` 或 `t()`（中文原文當 key，用詞照開頭的用詞表）；`node scripts/i18n-scan.js` 列出還沒翻的，`i18n-test` 會擋。訊息內文、協定標籤（`[接單]`、`[完成]`…）不翻。

## 後端程式

後端是 TypeScript＋Hono＋Drizzle。檔案放哪裡、為什麼這樣做，見[後端架構](docs/backend-architecture.md)。

- 新的 API 用 TypeScript、Hono 和 Drizzle 寫，照 `src/projects/project-templates.ts`：一個檔案一個功能，匯出一個接收相依項目的函式，回傳 `new Hono<ApiEnv>()`，在 `src/core/` 接好相依項目，再加進 `core.ts` 的 API 清單（先註冊的優先）。模組還有功能要給別處用時，回傳 `{ routes, … }`（見 `src/messages/push.ts`）。
- 登入、工作區、專案隔離、還原鎖都由 `src/gate.ts` 處理。模組只做自己的權限（例如 `requireAdmin`），不要自己解析 Token。預設都要登入；不用登入的 API 列在模組匯出的 `OPEN_…_ROUTES`，並加進 `core.ts` 的 `OPEN_ROUTES` 和 `scripts/gate-contract-test.js`。
- 回傳資料一律用 `c.json()`。`src/gate.ts` 會在裡面拿掉其他成員所屬、但看的人不在的專案，並在 AI 讀取時標示人寫的內容；自己 `new Response(JSON.stringify(…))` 會跳過。這不是權限檢查，查詢本身仍要只取看得到的資料。
- 失敗就 `throw new ApiError(狀態, 代碼, 中文訊息)`。模組不要設 `onError`，也不要用 `app.all`：前者會讓失敗的寫入被當成成功；後者可能在 `src/gate.ts` 檢查另一支 API 的權限後執行，沒有其他路徑對得上時則回 404。
- 查詢參數用 `api.ts` 的 `queryOf(c)` 讀，不用 `c.req.query()`，兩者對壞掉的 % 編碼結果不同。
- 輸入有固定格式時用 zod 檢查。大改既有 API 時，預設值、錯誤代碼和檢查順序都要一樣；先寫測試在舊程式上跑過，再改（用 `scripts/contract-kit.mjs`，新舊各跑一次、設 `CONTRACT_LOG` 就能逐字比對）。
- 路徑先註冊的優先，固定路徑（`/api/files/audit`）要寫在參數路徑（`/api/files/:id`）前面。
- `src/` 的功能只用 Web 標準 API（沒有放 Node 的型別）。要用檔案系統、連線、資料庫驅動的放 `src/node/`，由 `server-main.js` 載入後傳給 `createApp`；功能的程式不能 import `src/node/` 或 `node:` 模組，lint 會擋。唯一的例外是 `AsyncLocalStorage`（`src/async-hooks.d.ts`），只給交易和還原鎖用。
- 型別語法要能直接去掉（不用 `enum`、建構子參數屬性），import 要寫副檔名。
- `src/core/` 只接模組，不寫規則。可以把 `shared` 整份傳進去，但各模組意思不同的（`loadProjects`、`cardKey`、`isAdmin`、`access`）一定要寫出來。
- `npm run server:check` 檢查型別、lint 和格式。

## 查詢：Drizzle

所有查詢都用 Drizzle（1.0 候選版，鎖定版本）。

- 模組收 `orm`（`src/db/client.ts`），資料表從 `src/db/schema.ts` import。查詢直接寫在用到的地方。
- **不能用 `db.transaction`**，也沒有開放：請求本身就是交易。Drizzle 的語句自動在裡面，一樣受還原鎖保護。
- 清單可能很長時用 `anyOf(欄位, 清單)`，不用 `inArray`：後者每個值一個參數，超過 65,535 個會失敗。
- 每個查詢都要 `await`，忘了的不會執行；`npm run server:check` 會擋。
- 資料庫的錯誤包了一層，要看代碼（例如 23505）用 `databaseError(error).code`。
- 固定幾種值的欄位在 schema 寫 `text({ enum: … })`，JSON 欄位寫 `json<內容的型別>()`。先確認資料庫裡真的只有這些值。
- 複雜到 Drizzle 寫不清楚的，用 `` sql`…` `` 加測試。算出來的數字要 `.mapWith(Number)`。
- 升級 Drizzle：`drizzle-orm` 和 `drizzle-kit` 一起換成同一版，跑 `npm run db:schema` 看 `schema.sql` 有沒有變，再跑全部測試。

## 交易和 SQL 文字

功能都用 Drizzle，只收 `orm` 和 `db.batch`。下面 `?` 參數的寫法只剩測試和資料庫那一層會用到；交易的規則每個模組都要遵守。

- 直接寫 PostgreSQL，要能在 17 以上跑。參數一律用 `?`，不要把值拼進字串。轉接層（`src/node/db-pg.ts`）只把 `?` 編號，其他原樣送出；因此 jsonb 的 `?` 運算子要改用 `jsonb_exists()`。
- 一串值用一個參數：`id = ANY(?)`、`id <> ALL(?)`，直接傳陣列。一次插入很多列用 `FROM json_array_elements(?::json)`，傳 JSON 文字。
- 不分大小寫比對用 `ILIKE`。它用不到一般索引，資料多的表用 `LIKE` 或範圍條件（`key >= 'a:' AND key < 'a;'`）。
- 已經有就不寫：`ON CONFLICT DO NOTHING`。寫入要拿回資料用 `RETURNING`。
- 要一起成功或一起失敗的寫入放進同一個 `db.batch`。不要自己開連線或 `pool`，那樣會繞過還原鎖和次工作區保護。
- **一個會寫入的請求就是一個資料庫交易**（`src/request-transaction.ts`）。先讀再寫是安全的：交易一開始就拿鎖，一次只有一個請求在寫，兩個伺服器也一樣。GET 裡要這樣做時，把它加進 `QUEUED_READS`（見 `src/themes/theme-jobs.ts`）。
- 丟出 `ApiError` 就整個回復，跟其他錯誤一樣，不用自己補救。一定要留下的（猜錯幾次、稽核、已經轉給負責人），寫完馬上呼叫 `keepSoFar()`：到那裡為止的，之後被拒絕也會留。呼叫前先確認前面沒有別的寫入會一起留下。
- 請求裡再呼叫另一支 API 時，那一支失敗只回復它自己寫的。
- 背景工作在提交後才開始，伺服器剛好當掉就不會做。一定要做的事，要能從資料庫的狀態看出「該做還沒做」，讓排程補上（例如 `cloud-runs.ts` 的 `catchUp`）。
- 要等外部服務（HTTP、目錄、模型、密碼雜湊）時，包在 `outsideTransaction()` 裡，不然會擋住全站的寫入。它會先提交前面寫的，回來再開新的交易，所以要改的資料重新讀一次。超過 30 秒沒離開，資料庫會切斷這個交易。
- 送出去就收不回來的事（即時通知、推播）用 `afterCommit()`。`live`、門鈴和背景工作已經包好了。
- 型別不檢查 SQL 文字，所以每句 SQL 都要有測試跑過。

## 相依套件

原則是**少而且有理由**，不是零相依。

- 平台內建的功能夠用就用內建的，例如 `fetch`、Web Crypto、`node:test`。
- 維護良好的套件能明顯改善可維護性、正確性、安全性或開發效率時，就用套件，不要自己重寫一份。
- PR 要寫清楚為什麼需要這個套件、為什麼內建功能不夠。
- 伺服器執行要用的放 `dependencies`，版本寫死。只有某個功能才用到的放 `optionalDependencies`，沒裝時要說清楚怎麼裝。其餘放 `devDependencies`。
- 例外：`public/*.mjs` 和 `packages/aigile-launcher` 會下載到成員的電腦直接執行，那裡沒有 `npm install`，所以只能用 Node 內建功能。

## 資料表變更

`src/db/schema.ts` 是資料庫結構的唯一來源（函式、觸發器、view 在 `src/db/extras.sql`）。改資料表一定要三件一起做：

1. 改 `src/db/schema.ts`。
2. 執行 `npm run db:draft -- add_nickname`，在 `migrations/` 產生下一個編號的升級檔草稿（053 起，更早的已經併進 `schema.sql`）。它比對 git 上的舊結構；分不出是改名還是新增時會停下來問。**草稿一定要看過**：要搬的資料自己補，不該刪的拿掉。要自己寫也可以，檔名是三位數編號加英文小寫說明。已經發佈的升級檔只增不改；要修就再加一個。
3. 執行 `npm run db:schema`，重新產生 `src/schema.sql`：全新的站直接用它建表，現有升級會標成已套、不重跑。忘了的話 `npm run server:check` 和 CI 會失敗；升級檔跟結構不一致，`migration-safety-test` 會失敗。

- 啟動時自動套沒套過的，全部在一個交易裡；失敗會整個回復、印出檔名與原因、停止啟動。同時啟動兩個伺服器時，第二個會等第一個做完。舊程式不會開比它新的資料庫。已套過的記在資料庫的 `schema_migrations` 表。
- 欄位照現有的寫法：文字 `TEXT COLLATE "C"`，數字和毫秒時間 `BIGINT`，開頭有 `rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE`。
- 用 `ALTER TABLE` 改，不要 `DROP TABLE` 重建。真的要搬資料時，`INSERT` 和 `SELECT` 都列出欄位，**不要用 `SELECT *`**：從舊版升級的站有 13 張表的欄位順序跟 `schema.sql` 不同，資料會放錯欄。
- 有資料的表加 `NOT NULL` 欄位要給預設值，或先補資料再加限制。
- 升級檔裡不能用 `CREATE INDEX CONCURRENTLY`、`VACUUM` 這類不能放在交易裡的指令。
- `migration-safety-test` 會在有資料的站上跑每個新的升級檔，比對資料，再確認結構跟全新安裝一樣。升級檔本來就要刪改資料時，把測試回報的那幾行抄進 `INTENDED` 並寫原因。測試資料是產生的，升級檔有特定的 `WHERE` 條件時，另外寫測試驗證。
- 測試：`migrations-test` 會檢查全新站、從舊版升級、重複啟動不重跑、失敗回復；`schema-test` 檢查 `schema.sql` 有包含升級檔加的每個欄位與索引。新增升級檔時在 `migrations-test` 或另一支測試裡驗一次「舊資料升級後還在、程式讀得到新欄位」。

## 發佈後要人工確認

測試不會真的查 GitHub 的新版本，發佈後看一次：

- 管理頁「有新版本」：在 GitHub 發一個比目前版本新的 release，管理員打開「成員與權限 › 系統」看得到提示（一天查一次，可設 `UPDATE_CHECK=0` 關掉）。

## 授權

送出的貢獻以本專案的 [MIT 授權](LICENSE) 釋出。
