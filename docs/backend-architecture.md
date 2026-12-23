# 後端架構：TypeScript 與 Hono

狀態：第一階段已實作（PR #45），第 5 節的第 1、2 組也搬完了。都在 `integrate/backend-modernization`，第二階段（第 6 節）做完、資料庫的做法定案後合進 main，剩下的之後邊開發邊搬。開發規則在 [CONTRIBUTING.md](../CONTRIBUTING.md#後端程式)，這份記錄決定、原因、還沒搬的部分和第二階段的資料庫計畫。

## 1. 決定

**Hono 取代 `core.js` 自製的路由比對，447 支 API 都從同一個 Hono 進來（MCP 入口和規格文件照舊在它前面處理）。原本每支 API 都要過的檢查只留一份，變成 Hono 的 middleware（`guard`）。**

```text
server.js / worker.js          平台差異：代理標頭、請求大小、SSE、靜態檔、排程（不變）
  └ handle → handleInner       MCP、規格文件；所有錯誤在這裡轉成 JSON（不變）
      └ Hono
          ├ guard              登入、工作區、還原鎖、專案隔離、唯讀、預設帳密
          ├ route(…)           既有的 JavaScript API，剩 410 支
          └ api.route('/', …)  TypeScript 模組：audit-log、card-timing、push、project-templates、join、human-intros、force-stop、recovery
```

第一個搬過來的是 `GET /api/audit-log`（管理稽核查詢）。它唯讀、要登入、要管理員權限、受工作區與專案隔離，也有 7 個查詢參數，剛好用到架構的每一部分。網址、參數、錯誤和回應都沒變。

### 為什麼不選其他做法

| 做法 | 結果 |
| --- | --- |
| A. Hono 當入口，沒搬的轉給舊程式 | **採用，但不留舊路由器。** 舊路由器只有一個迴圈和一條正規表示式，直接換掉比兩套並存簡單，也不會有「哪一套先比對」的問題 |
| B. 舊入口不動，只有搬過的走 Hono | 兩套路由並存。`guard` 要抽出來給兩邊用，工作量跟 A 一樣，但舊路由器還在 |
| C. 只上 TypeScript，之後再導入 Hono | 正式環境沒有用到 Hono，驗證不到這個架構能不能用 |

A 的風險是路由行為改變。換之前用 447 支 API、70,347 條路徑比對了 351,735 次，新舊結果完全相同；比對一次從約 12 微秒降到約 1 微秒。

### 換到了什麼，沒換到什麼

- 新功能可以照 Hono 官方文件的寫法寫，有完整型別，權限檢查自動套用。
- 自製的路由比對沒有了。路徑參數仍由 `guard` 解碼，因為壞掉的 % 編碼要照舊回 400。
- `core.js` 沒有變短（多 19 行）。它大的原因是業務規則都在裡面，要靠之後一個一個功能搬出來。

## 2. 三個一定要知道的 Hono 行為

都有測試（`http-contract-test`）守著，改 `core.js` 的路由設定前先看。這支測試也在舊路由器上跑過，結果相同。

1. **Hono 預設會在 handler 那一層就把例外變成回應。** 這樣 `guard` 會以為寫入成功，例如改密碼失敗卻解除「必須改預設密碼」。所以 `onError` 只把錯誤再丟出去，由 `handleInner` 統一處理。
2. **Hono 會把 `HEAD` 當成 `GET`，也會先解碼網址再比對。** 舊行為是 `HEAD` 回 404、照原始路徑比對。`guard` 和 `getPath` 維持舊行為。
3. **`guard` 換掉了 `c.json`。** 平台回應要拿掉其他成員所屬、但看的人不在的專案，並在 AI 讀取時標示人寫的內容。放在 `c.json` 裡，照一般 Hono 寫法就會套用，不會漏。

## 3. TypeScript 怎麼執行

沒有編譯步驟。Node 直接去掉型別執行，Workers 由 wrangler 打包。

| 環境 | 做法 |
| --- | --- |
| Node 22.18 以上、Docker | 內建支援 |
| Node 22.13–22.17 | 伺服器由 `src/ts-loader.js` 補上（用 Node 內建的 `stripTypeScriptTypes`），啟動時會多印一行實驗功能警告。`npm test` 由 `run-all.js` 補上 |
| Workers | wrangler 內建 |

最低版本提高到 22.18 之後，刪掉 `ts-loader.js` 和 `run-all.js` 的那一行，並把 `server.js` 的 `core.js` 改回一般 import。

**安裝方式有一個改變：** `hono` 和 `zod` 是必要套件，負責人已同意（見 [decisions.md](agents/decisions.md)，原則見 [CONTRIBUTING.md](../CONTRIBUTING.md#相依套件)）。`npm start`、Docker 和 `npm run deploy` 的用法不變，`npm start` 發現沒裝或版本不對會自動安裝。沒裝套件就直接 `node server.js`，會印出該執行的指令後停止。開發時單獨跑一支測試也要先 `npm install`。

## 4. 保留與暫時的部分

| 項目 | 處理 | 原因 |
| --- | --- | --- |
| `server.js` 的 HTTP 轉接 | 保留 | 代理 IP、`Expect: 100-continue`、請求大小、公司登入要 HTTPS、SSE 斷線都是平台規則，換成 `@hono/node-server` 還是要自己寫 |
| 登入、權限、流量限制、還原鎖 | 保留 | Aigile 自己的規則 |
| MCP、SSE、Supabase 門鈴、排程 | 保留 | 第一階段不動 |
| 安全標頭 | 保留 | 網頁和 API 共用 `security-headers.js`；Workers 的靜態檔另外用 `public/_headers` |
| `route()` | 暫時 | 讓還沒搬的 JavaScript API 不用改。搬完就刪 |
| `src/ts-loader.js` | 暫時 | 見第 3 節 |
| `@hono/zod-validator` | 不用 | 稽核 API 要先檢查權限和專案，才檢查日期；放在 middleware 會改變錯誤的順序 |

## 5. 還沒搬的部分

還有 410 支 JavaScript API，在 29 個檔案。建議順序如下，每次一個功能，改到那個功能時再搬。

| 順序 | 範圍 | API 數 | 說明 |
| --- | --- | --- | --- |
| 1（完成） | `card-timing`、`push`、`project-templates` | 11 | 用 6,000 次隨機查詢比對過時間統計，新舊回應相同 |
| 2（完成） | `join`、`human-intros`、`force-stop`、`recovery` | 25 | 新舊程式在三種資料庫上用隨機請求比對過，過程記在 [generated-types-log.md](research/generated-types-log.md) |
| 3 | `core.js` 裡的成員、專案、訊息、通知、檔案 | 125 | 最有價值也最難。先把功能搬成獨立檔案，再改成 TypeScript |
| 4 | `skills`、`docs`、`kb-pages`、`reviews`、`cards` | 85 | 彼此互相呼叫，等 `core.js` 的共用函式有型別再搬 |
| 5 | `login`、`launcher`、`cloud-ai`、`flow-*`、`approvals` 等 | 200 | 安全或流程核心，最後搬 |

`GET /api/response-items`（收件匣）會直接呼叫另外 8 支 API 的 handler，分別在 `cards`、`flow-qa-cards`、`flow-v2-cards`、`skills`、`reviews`、`workspace-projects`。搬到這些檔案時，要把查詢抽成一般函式（`join.ts` 的 `pendingRequests` 是例子）。

## 6. 第二階段：資料庫

**保留現在的 SQL、三個轉接器和升級機制，加上從 `src/schema.sql` 產生的 TypeScript 型別。不用 Drizzle。要不要加 Kysely（只用來產生 SQL），在 2.5 由負責人決定。**

現況：80 張表、87 個索引、3 個觸發器、1 個 view；55 個檔案有 1,612 句 SQL，其中 191 句是執行時拼起來的。SQL 一律照 SQLite 寫，連 Postgres 時由 `sql-pg.js` 即時翻譯。51 個升級檔已經在使用者的資料庫裡留下紀錄。

四種做法在 SQLite、D1、Postgres 16／17 上實測過，數據和原因見[資料庫架構評估](research/database-architecture-evaluation.md)，決定見 [decisions.md](agents/decisions.md)。

| 步驟 | 內容 | 完成條件 |
| --- | --- | --- |
| 2.1（完成） | 從 `schema.sql` 產生型別，CI 檢查有沒有同步 | 改了 `schema.sql` 沒重新產生，CI 會失敗 |
| 2.2（完成） | 升級檔的安全測試 | 重建資料表時不小心刪掉關聯資料，測試會擋下 |
| 2.3（完成） | 補上還原鎖和工作區寫入保護漏掉的 `RETURNING` 寫入 | 修正前失敗、修正後通過的測試 |
| 2.4（完成） | 用產生的型別搬第 5 節的第 2 組（25 支 API），邊搬邊記錄 SQL 錯誤是誰抓到的 | SQLite、D1、Postgres 行為不變 |
| 2.5 | 比較「現有 SQL＋型別」和「加上 Kysely」，定下新程式的寫法。數據和建議見[比較報告](research/kysely-comparison.md)。**由負責人決定** | 決定寫進 `decisions.md` 和 `CONTRIBUTING.md` |

2.5 決定之後，這個分支才合進 main。現有的 SQL 不用先全部改寫。

## 7. 驗證結果（2026-12-23）

| 項目 | 改之前（`dfcf27a`） | 改之後（`28fdf9a`） |
| --- | --- | --- |
| 伺服器測試 | 280／280 | 282／282（多 2 支新測試） |
| 單元測試 | 132／132 | 132／132 |
| 瀏覽器測試 | 462 過、28 略過 | 462 過、28 略過 |
| Worker 打包大小（gzip） | 1,246 KiB | 約 1,311 KiB |

- CI 全過：Linux、Windows、macOS、Postgres、Docker（含 Postgres compose、amd64／arm64）、Node 22.13.0、本機 workerd＋D1。
- Docker 用同一份資料從舊版升到新版再換回舊版：資料表結構、升級紀錄和稽核查詢結果都一樣，在新版寫入的資料換回後還在。
- 目前沒有已知的 API 行為差異。

**沒有驗證：** 真正的 Cloudflare 部署（含 Hyperdrive 和一鍵部署按鈕）、真正的 Microsoft AD。

## 8. 回復方式

這次沒有改資料庫、升級檔、Token 或對外介面，所以可以直接換回舊版程式，不用還原資料。

- 程式：revert 這個分支的合併提交，或部署前一個映像。PR #40 自己的升級檔 051 不受影響。
- 只回復稽核 API：把 `d17f40f` 之前 `recovery.js` 的舊寫法放回來，拿掉 `core.js` 的 `api.route('/', auditLog(…))`。
