# live30d：面板錯誤狀態（缺陷 C）重驗

slot A 執行整合分支 `1daa0ee`（07:36:43Z 部署，含缺陷 C 修正 `2239994`／合併 `7f8e5d3`），本次未重新部署。時間 2026-12-13 08:09–08:19 UTC。介面：ChatGPT **Chat**（未用 dots、未用 Work）。執行者鎖 `aigile-live lock A live-30d`（08:09:26），08:18:55 解鎖。開始時 audit 最大 seq 426，結束時 469。

## 步驟與後端證據（seq＝slot A `audit_log.seq`）

| 時間（UTC） | 動作 | 後端 |
| --- | --- | --- |
| 08:09:57 | Plugin 設定頁 `zz30-secretary` 按 **Refresh tools**（按鈕變 disabled 約 15 s 後恢復） | 伺服器無逐請求紀錄 |
| 08:10:41.423 | `seed-live.mjs sharing cards-off`（`actions/live30d-sharing-cards-off.json`：projects、workflows、messages） | seq 427 `secretary.sharing` |
| 08:10:59 | 新 Chat，`@zz30-secretary` 要求只用 `aigile_project_panel` 開甲的面板 | seq 428 `secretary.summary` allowed（甲，祕書）；seq 429 `secretary.read` **refused**（卡片未分享） |
| 08:11 | 截圖 `f18b-panel-error-cards-off.png`（裁切至面板） | — |
| 08:13:11 | 伺服器端回應抓取：zz30-probe（同委託，分享複製祕書當下的 cards-off）呼叫 `aigile_project_panel` 甲 | seq 442–448（delegate、sharing、consent、summary allowed、read refused、disconnect） |
| 08:13:32.882 | `seed-live.mjs sharing restore`（`actions/live30d-sharing-restore.json`） | seq 449 |
| 08:13:48 | 同一 Chat 再開甲的面板 | seq 450 summary allowed、451 read **allowed** |
| 08:15:31 | 伺服器端回應抓取（恢復後，甲） | seq 452–458 |
| 08:15:43 | 同一 Chat 開乙的面板（主人在乙為唯讀） | seq 459–460 allowed |
| 08:16:33 | 伺服器端回應抓取（乙） | seq 461–467 |
| 08:17:03 | 同一 Chat 開戊的面板（空專案） | seq 468–469 allowed |
| 08:18 | 刪除本次 Chat（重新整理後側欄不在，舊網址回首頁）；關閉分頁；解鎖 | — |

seq 430–441 是兩次未成功的抓取：`seed-live.mjs probe` 在 cards-off 時同意頁回 403（同意需要測試卡可分享）；第二次以帶測試卡的同意取得 token，改分享後 token 失效（帶測試卡的連線在卡片不可分享時不服務任何專案，`src/chatgpt-oauth.js` `servedNow`）。第三次起改用不帶測試卡的同意（與 ChatGPT 實際連線相同），成功。這些都是 zz30-probe 的連線，不影響祕書；每次結束都 disconnect 並停用 zz30-probe。

## 面板（ChatGPT 實際畫面）

| 情境 | 畫面 | 判定 |
| --- | --- | --- |
| 甲，卡片未分享 | `f18b-panel-error-cards-off.png`：標題 `zz30-甲`（不是專案 id）；橫幅「Incomplete data: do not conclude there are no issues」＋「Cards not shared with ChatGPT」；Open cards、Blocked、To sort、To do、In progress、To confirm、Done 全為 **unknown**；Blocked cards、Waiting on you、Recently updated 皆為「Cards not shared with ChatGPT」，沒有「None」；沒有任何卡號或卡片標題 | PASS |
| 甲，恢復分享 | `f18b-panel-restored.png`：Complete data；Open 168、Blocked 10、To sort 1、To do 102、In progress 55、To confirm 0、Done 51；受阻清單 10 張 | PASS（與 DB 一致：工作卡 受阻 10、待整理 1、待處理 102、進行中 55、已完成 51，未完成 168；人類紀錄卡 1 張不計） |
| 乙，唯讀 | `f18c-panel-readonly-Y.png`：Complete data；Open 10、Blocked 1（ZZY-1）、In progress 9；Waiting on you「None」 | PASS（DB：受阻 1、進行中 9）。伺服器 `can`：create／update／comment 皆 false（甲恢復後皆 true） |
| 戊，空專案 | `f18a-panel-empty-E.png`：Complete data；Open 1、To sort 1，其餘 0；Blocked cards、Waiting on you 為「None」；只有 ZZE-1 | PASS（DB：待整理 1）。修正後，資料完整時仍顯示 0 與 None，未被誤改成 unknown |

Cards／Workflows 分頁：Orca 無法點進 MCP Apps 的跨來源 iframe（座標點擊也無效），未切換。

## 伺服器回應（`panel-replies.json`）

抓取方式：`/tmp` 下的一次性腳本（不入庫，未改產品碼），以公開 OAuth（同意＋PKCE 換 token）取得 zz30-probe 的連線，委託與祕書相同；分享在呼叫前複製祕書當下的設定；呼叫 `tools/call aigile_project_panel {project}`；之後 disconnect、停用。訊息全文、成員 id、分頁游標已移除，只留結構與計數。

- 甲 cards-off：`complete false`、`gaps [{cards, not_shared}]`、`blockedCount null`、`cards []`（0 張）、`coverage` 只有 messages、`projectName "zz30-甲"`、`can` 寫入全 false。`isError false`。
- 甲恢復：`complete true`、`gaps []`、`blockedCount 10`、卡片 219（受阻 10、待處理 102、進行中 55、待整理 1、已完成 51），與面板及 DB 一致。
- 乙：`can.create/update/comment false`、`blockedCount 1`、10 張卡。

## 觀察（非缺陷，供判斷）

1. cards-off 時 `summary.waitingOnOwner` 回空陣列 `[]`，不是 `null`。面板正確顯示「Cards not shared」，但純文字讀者可能把 `[]` 看成「沒有等待」；回應同時帶 `complete false` 與 note「when complete is false, say the data is incomplete」。可考慮改回 `null` 與 `blockedCount` 一致。
2. cards-off 時群組訊息（messages 分類仍分享）照常送出：20 則中 16 則帶 `cardIds`，`[通知]` 訊息的文字含卡號與卡片標題。這屬於訊息分類，不是卡片串流；面板不顯示訊息。是否應在卡片未分享時遮蔽訊息中的卡片資訊，留給主人判斷（類似 C-24 的附件中繼資料）。

## 祕密掃描

提交前以腳本比對：管理員密碼、測試使用者密碼（state 檔）、6 個 canary、Bearer token 形狀（43 字元 base64url）、OAuth 回應中的 token 欄位名稱、分頁游標欄位，命中 0（全部 12 個祕密值、9 個檔案）。截圖只含面板，不含對話文字。
