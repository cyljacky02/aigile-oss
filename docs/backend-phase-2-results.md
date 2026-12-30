# 後端第二階段：結果

比較 `main` 合併進來之後、第二階段的 SQL 改動之前（`7865f30`，2026-12-23）和現在。決定見 [decisions.md](agents/decisions.md)，架構見 [backend-architecture.md](backend-architecture.md)。

## 1. 狀態

| | 狀態 |
| --- | --- |
| 實作 | 只剩資料庫工具（步驟 2.8），等負責人決定 ADR 1 |
| 可以合進 `main` | 還不行：等 2.8 |
| 可以發布 | 還不行：見第 6 節 |

## 2. 簡化了什麼

### 量到的

| 項目 | 之前 | 現在 |
| --- | --- | --- |
| 後端執行環境 | 2（Node.js、Cloudflare Workers） | 1（Node.js） |
| 資料庫 | 3（SQLite、D1、PostgreSQL） | 1（PostgreSQL 16 以上） |
| SQL 寫法 | SQLite 寫法，執行時翻譯成 PostgreSQL | PostgreSQL |
| 連資料庫的路徑 | 4（`node:sqlite`、D1、`pg`、`pg` 加 Hyperdrive） | 1（`pg`） |
| 資料庫轉接層、升級程式、翻譯器 | 8 個檔案，432 行 | 2 個檔案，186 行 |
| 寫入保護（還原鎖、工作區、伺服器鎖、寫入排隊） | 4 個檔案，143 行 | 6 個檔案，265 行 |
| 進入點 | 2 個檔案，331 行 | 1 個檔案，239 行 |
| 其他後端程式 | 27,090 行 | 27,014 行 |
| **手寫的後端程式合計** | **28,056 行** | **27,755 行** |
| `schema.sql` | 1,027 行，SQLite 寫法 | 1,122 行，PostgreSQL 寫法 |
| 升級檔 | 55 個檔案，797 行 | 51 個檔案，707 行 |
| 升級流程 | 3 套（啟動時的 SQLite、啟動時的 PostgreSQL、D1 指令） | 1 套（啟動時） |
| 部署設定 | 6 個檔案，147 行 | 5 個檔案，127 行 |
| 必要套件 | `hono`、`zod`；用 PostgreSQL 才裝 `pg` | `hono`、`zod`、`pg` |
| 選用套件 | `ldapts`、`pg`、`unpdf` | `ldapts`、`unpdf` |
| 開發套件 | 19 | 19 |
| `package.json` 指令 | 17 | 11 |
| CI 工作 | 8 個，合計約 121 分鐘，最久 44 分鐘 | 10 個，合計約 108 分鐘，最久 35 分鐘 |

行數不含空行和註解。CI 各量一次，而且測試比以前多：每個發布過的版本都升級一次、照文件在 Windows 安裝一次、五種 Docker 情境。時間變短主要是因為拿掉 macOS，不是測試變快。

自動產生的，另外算：`src/db-tables.ts` 870 行，沒有變。

只有舊站搬家才用，另外算：

| | 之前 | 現在 |
| --- | --- | --- |
| 搬家和升級指令 | 232 行 | 237 行 |
| 凍結的 SQLite 和 2.1.0 的 SQL（`scripts/legacy-sqlite/`） | – | 2,894 行 |

### 估計的，沒有量

- 新功能只要寫一種 SQL、測一種資料庫，不用再想 SQLite 和 PostgreSQL 哪裡不同。
- 程式變少不多。省下的主要是要維護和測試的組合，不是行數。

## 3. 留下的自製部分

| 部分 | 為什麼留著 |
| --- | --- |
| `src/db-pg.js` | 把 `?` 編號、把一批寫入包成交易、連線斷掉時的處理。`pg` 沒有這些 |
| `src/migrations.js` | 啟動時升級：鎖、一次交易、不開比自己新的資料庫。舊站的升級紀錄也靠它 |
| 還原鎖、工作區保護 | Aigile 自己的規則：還原備份時不能寫入，別的工作區不能寫進來 |
| `src/server-lock.js` | 知道有沒有另一個伺服器在用同一個資料庫 |
| `src/write-turns.js` | 很多設定是整份讀出、改一格、整份寫回。同時改會互相蓋掉，所以輪流寫 |
| `scripts/db-tables.mjs` | 從資料庫產生型別 |
| `scripts/legacy-sqlite/`、`sqlite-to-pg.js`、`d1-to-pg.js` | 舊站搬家。負責人決定不再支援從 2.1.0 以前的 SQLite 或 D1 搬過來時，才能刪 |

## 4. 驗證

狀態：PASS、FAIL、BLOCKED（現在做不到）、NOT RUN。CI 是 [PR #58](https://github.com/cyljacky02/aigile-oss/pull/58) 的 `b795279`。

| 項目 | 環境 | 指令 | 結果 |
| --- | --- | --- | --- |
| 伺服器測試 | Linux：PostgreSQL 16、18；Windows：18 | `npm test` | PASS，291／291 |
| 瀏覽器測試 | 同上 | `npm test` | PASS，462 過、28 略過；Linux 18 和 Windows 各有 1 支重跑才過（記在 [#44](https://github.com/cyljacky02/aigile-oss/issues/44)） |
| 前端、後端型別檢查 | 同上 | `npm run web:check`、`npm run server:check` | PASS |
| 從每個發布過的版本（1.0.0 到 2.1.0，共 15 個）升級，或從 SQLite 搬過來 | PostgreSQL 16、17、18 | `node scripts/release-upgrade-check.mjs` | PASS |
| 升級檢查抓得到壞掉的升級 | 本機 | 故意改壞升級檔再跑 | PASS |
| Docker：沒設密碼、全新安裝加備份還原、2.1.0 的 SQLite 站、PostgreSQL 17 站、外部資料庫 | Linux，也在 Mac 上跑過 | `node scripts/ci/docker.mjs` | PASS |
| Docker 映像檔 | amd64、arm64 | CI `docker-multiarch` | PASS |
| Windows 直接安裝：服務、重開、備份還原 | Windows，PostgreSQL 18 | `scripts/ci/native-windows.ps1` | PASS |
| 最低 Node 版本 | Node 22.13.0 | CI `oldest-node` | PASS |
| 同時寫入不遺失、伺服器鎖、寫入排隊 | PostgreSQL 16、17、18 | `node scripts/run-all.js concurrent- server-lock write-` | PASS |
| Mac 上的伺服器測試 | macOS，PostgreSQL 18 | `TEST_JOBS=4 node scripts/run-all.js` | PASS，291／291 |
| Wrangler 從本機 D1 匯出的檔案 | 本機 | `node scripts/d1-to-pg.js` | PASS |
| 雲端上真的 D1 和 R2 | Cloudflare | – | NOT RUN，沒有可以用的測試站 |
| 代管的 PostgreSQL、PgBouncer | Supabase、Neon 等 | – | NOT RUN |
| 真的使用中的站 | – | – | NOT RUN，要負責人提供備份的複本 |
| 真的 Microsoft AD | – | – | NOT RUN |

## 5. 已知限制

- **一個資料庫只能開一個伺服器。** 開第二個只會提醒。兩個同時改成員或設定會互相蓋掉，收回權限也會晚最多 10 秒生效（[#41](https://github.com/cyljacky02/aigile-oss/issues/41)）。
- **很多人同一刻寫入時比較慢。** 寫入改成輪流，換來不會互相蓋掉。

  20 個人同時連續操作，每秒完成幾次（同一台 Mac，PostgreSQL 17，各量三次。資料庫在同一台的 PostgreSQL 數字取電腦較閒的兩次，忙的那次大約只有三分之一到一半）：

  | | 2.1.0，SQLite | 2.1.0，PostgreSQL | 現在 |
  | --- | --- | --- | --- |
  | 發訊息，資料庫在同一台 | 約 4,100 | 約 1,380 | 約 380 |
  | 發訊息，每次連資料庫多 5 毫秒 | – | 約 125 | 約 14，每則等 1.6 到 1.9 秒 |
  | 讀卡片，資料庫在同一台 | 約 3,200 | 約 690 | 約 690 |
  | 讀卡片，每次連資料庫多 5 毫秒 | – | 約 65 | 約 65 |

  平常很少這麼多人同一刻寫入，一次只有一個人寫的時候不用排隊。資料庫離伺服器越遠影響越大，所以要放在同一台或同一個機房。
- **2.1.0 以前的伺服器不會拿伺服器鎖。** 更新前要先停掉舊的。
- **操作中途停掉會卡住的七種情況**（[#59](https://github.com/cyljacky02/aigile-oss/issues/59)）。讀程式碼找到的，還沒重現；2.1.0 也是同樣的寫入順序。

### 還沒清掉的

- 成員、角色、唯讀是逗號清單和整份 JSON。改成一列一筆之後，寫入就不用全部排隊。
- 還有約 410 支 JavaScript API。照 [backend-architecture.md](backend-architecture.md) 第 5 節，邊開發邊搬。
- 型別不檢查 SQL 文字。ADR 1 建議加的檢查工具就是補這一塊。
- `src/ts-loader.js`：最低版本提高到 Node 22.18 之後可以刪。

## 6. 發布前要做的

1. 負責人決定 [ADR 1](https://github.com/cyljacky02/aigile-oss/pull/56)，做完步驟 2.8。
2. 負責人核准，把 `integrate/backend-modernization` 合進 `main`。
3. 發布說明要寫：這是不相容的更新。SQLite 和 D1 站更新前要先搬資料，Docker 站要在 `.env` 加 `POSTGRES_PASSWORD`。
4. 找一個真的站，用備份的複本走一次搬家步驟。目前都是用測試資料。

## 7. 退回舊版

- **還沒合進 `main`**：不用做事。
- **SQLite 站搬家之後**：原本的檔案沒有被改，用 2.1.0 開就能回去，但搬家之後寫入的資料不會在裡面。
- **PostgreSQL 站**：更新前先備份，見 [postgresql.md](postgresql.md)。
