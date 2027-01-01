# 後端架構

後端是 Node.js 24 以上、TypeScript、[Hono](https://hono.dev/)、[Drizzle ORM](https://orm.drizzle.team/) 和 PostgreSQL 17 以上。沒有編譯步驟，Node 直接執行 TypeScript。寫程式的規則在 [CONTRIBUTING.md](../CONTRIBUTING.md#後端程式)，這份說明東西放在哪裡、為什麼這樣做。之後的方向見[目標架構](backend-target.md)。

## 一個請求怎麼走

```text
server.js              檢查 Node 版本和套件，再載入下一個。啟動指令是 node server.js
server-main.js         HTTP：代理標頭、請求大小、即時連線、靜態檔、排程
  └ src/core.ts        把各部分接起來；所有 API 的清單在這裡，先註冊的優先
      ├ MCP、規格文件   先處理（request-handler.ts）
      └ gate.ts        每支 API 都先過：登入、工作區、還原鎖、專案隔離、唯讀、流量限制
          └ 各功能的模組
```

- **會寫入的請求是一個資料庫交易**（`request-transaction.ts`）。一開始就拿資料庫的鎖，一次只有一個請求在寫。失敗或被拒絕都整個回復；猜錯密碼幾次這類一定要留的，寫完呼叫 `keepSoFar()`。
- **權限在每台伺服器馬上生效**（`access/shared-changes.ts`）。成員、專案和權限名單放在記憶體，每個請求開始時用一個查詢比對資料庫的版本，換過才重讀。
- **好幾台伺服器時**，即時通知用 PostgreSQL 的 `NOTIFY` 轉給連在別台的人（`node/live-relay.ts`），排程由每個時段先搶到的那一台做（`schedule.ts`）。
- **通知等提交之後才送**。等外部服務時先放開交易，不然會擋住別人。
- **錯誤只在一個地方變成回應**（`request-handler.ts`）。模組只要丟 `ApiError`。

## 檔案放哪裡

| 位置 | 內容 |
| --- | --- |
| `src/core.ts`、`src/core/` | 接模組，不寫規則 |
| `src/` 最上層 | 每個功能都用得到的：API 型別、關卡、交易、回應、設定 |
| `src/db/` | 資料表（`schema.ts` 是唯一來源，`schema.sql` 由它產生）和 Drizzle 的入口 |
| `src/node/` | 需要 Node 的：資料庫連線、升級、檔案、公司目錄（LDAP） |
| `src/access/`、`login/`、`people/`、`projects/` | 誰能做什麼、登入、成員、專案和工作區 |
| `src/messages/`、`files/`、`cards/`、`reviews/` | 訊息和通知、附件、卡片、審查 |
| `src/flow/` | 流程：`settings/` 設定、`state/` 計算進度、`cards/` 卡片上的操作、`questions/` 問答、`outside/` 外部連線、`text/` 打字版、`ai/` 跟 AI 討論流程 |
| `src/knowledge/`、`ai/`、`cloud/`、`launcher/`、`themes/`、`mcp/` | 文件、知識頁和技能；AI、雲端 AI 和模型、啟動器、配色、MCP 工具 |
| `src/backup/`、`demo/` | 備份和匯入、示範資料 |

`src/node/` 以外只用 Web 標準 API，lint 會擋下其他寫法。這樣功能的程式不會不小心依賴某台伺服器的檔案或連線。

`src/agent-scripts.js` 是唯一的 JavaScript：啟動器打包時讀這個路徑，下次發布啟動器時再刪。

## 三個要知道的 Hono 行為

都有測試（`http-contract-test`）守著，改 `gate.ts` 或 `request-handler.ts` 前先看。

1. **Hono 預設會直接把例外變成回應。** 這樣 `gate.ts` 會以為寫入成功，例如改密碼失敗卻解除「必須改預設密碼」。所以 `onError` 只把錯誤再丟出去。
2. **Hono 會把 `HEAD` 當成 `GET`，也會先解碼網址再比對。** 這裡改成 `HEAD` 回 404、照原始路徑比對。
3. **`gate.ts` 換掉了 `c.json`。** 它會拿掉看的人不在的專案，並在 AI 讀取時標示人寫的內容。用 `c.json` 回傳就會套用，自己 `new Response` 會漏掉。

## 為什麼這樣選

| 選擇 | 原因 |
| --- | --- |
| HTTP 轉接自己寫，不用 `@hono/node-server` | 代理 IP、`Expect: 100-continue`、請求大小、公司登入要 HTTPS、即時連線斷線，都是這個平台的規則，換了還是要自己寫 |
| 不用 `@hono/zod-validator` | 要先檢查權限，再檢查輸入；放在 middleware 會改變錯誤的順序 |
| 自己的升級程式，不用 Drizzle 的 | 好幾台伺服器同時啟動時，Drizzle 的會失敗 |
| 不開放 `db.transaction` | 請求本身就是交易，Drizzle 的會提早提交 |
| 一次只有一個請求在寫 | 很多設定是整份讀出、改一格、整份寫回，兩個請求交錯會互相蓋掉。讀取不受影響 |

負責人的決定記在 [decisions.md](agents/decisions.md)。

## 好幾台伺服器

伺服器不留任何別台需要的東西：專案文件在資料庫（`knowledge/document-storage.ts`），權限、即時通知和排程透過資料庫配合。唯一要自己給的是主密鑰，它加密資料庫裡的金鑰，所以不能放在資料庫；資料庫只記指紋，用來發現哪一台設錯。

- 一次還是只有一個請求在寫，多開幾台不會讓寫入變快。
- 舊版和新版不能同時開，升級要先停掉全部。
