# ChatGPT 外部代理（個人專案管理祕書）真實平台驗收：結果

票：cyljacky02/aigile-oss-alansid#30（母票 #2）。受測版本：整合分支 `cyljacky02/chatgpt-plugin` @ `b4caa24`（slot A，自 2026-12-13T02:30:46Z 起執行；slot B 全新安裝同一版）。實跑時間：2026-12-13 02:33–04:50 UTC（台北 10:33–12:50）。執行者：#30 實機驗收代理。

**第二次實跑（live30b）**：slot A 以升級路徑（保留資料，不 `--fresh`）部署 `20e7763`（含缺陷 A 修正 `72264bf`、面板修正 `7f8e5d3`、附件中繼資料修正 `7ad9f9d`；缺陷 B 修正當時尚未合併），2026-12-13 05:45–06:08 UTC（台北 13:45–14:08）。只重跑第 7 步（含第 8 步）與附件扣留兩列，見 §3.1；其餘列沿用第一次結果。

**第三次實跑（live30c）**：缺陷 B 修正已合併（`afb2cbd`：暫停時連線不斷；每次送出前依資料來源重新判定可否放行；連線失去的專案在新同意前永久排除；過期授權即終止）。slot A 以升級路徑部署整合分支 `1daa0ee`，2026-12-13 07:36–08:02 UTC（台北 15:36–16:02）。只重跑因缺陷 B 失敗的列（D-07、L-04 暫停），並加跑「失權專案維持失效」，見 §3.2；其餘列沿用前兩次結果。

**第四次實跑（live30d）**：缺陷 C 修正（`2239994`，合併 `7f8e5d3`）已在 `1daa0ee` 內，slot A 未重新部署，2026-12-13 08:09–08:19 UTC（台北 16:09–16:19）。只重跑面板列（C-09／F18b 錯誤狀態與恢復，並順帶重看乙唯讀、戊空狀態），只用 Chat，見 §3.3。

範圍依 `docs/agents/decisions.md`〈2026-12-13｜第一版範圍調整：Chat + dots，Tunnel 延後〉：接入＝公開 HTTPS＋OAuth＋私人 MCP Plugin；介面＝一般 ChatGPT **Chat**＋**dots**；**全程未使用 ChatGPT Work**；Secure MCP Tunnel 列「延後（主人決定）」。

本版相對於 `4dfb78a` 的計畫調整（整合審查修正已落地）：一個連線服務委託中的全部專案（不再以 Reconnect 切專案，C-06 不適用）；測試工具 `aigile_test_card` 預設隱藏（C-03 改以 C-07 的真實讀取取代）；跨專案發布須主人在 Aigile 核准（C-19 依此執行）；失權時作廢核准、規則、持續授權（L-01、L-04 依此判定）；解除連線停止排程派工。

## 0. 判定規則（與計畫相同）

1. 證據只取 Aigile 後端：資料庫（唯讀 SQL）、Aigile API、`collect-evidence.mjs`。ChatGPT／dot 的文字只當「敘述」補充，不單獨判定。
2. HTTP 200 只算「已送達」；「已讀回」要有讀取紀錄（訂閱位置或 session 位置）；「已處理」要有任務狀態、派工、詢問或規則結果。
3. 分母＝時間窗內所有符合條件的事件（受阻提醒＋交給代理的規則執行），含未讀回、逾時者。
4. 狀態：**PASS**／**FAIL**（含部分失敗，寫明哪一項）／**NOT RUN**（附原因）／**DEFERRED**（範圍外，主人決定）／**N/A**（本版設計已不適用）。

## 1. 結論摘要

| 項目 | 結果 |
| --- | --- |
| 主線閉環 8 步（不用 Work） | **8 PASS**（第二次實跑後）：第 7 步第一次 FAIL（缺陷 A），修正合併後於 live30b 重跑 **PASS**：dot 設的 awaiting_owner 在規則執行完成後與主人逾時提醒後都保留（§3.1）。第 8 步重跑 PASS。 |
| 附件扣留（附件分享關閉） | **PASS**（live30b）：成員在甲發的附件訊息，送到 ChatGPT 時只剩 `[attachment withheld]`，沒有檔名、大小、雜湊、檔案 id 或下載路徑（§3.1 第 2 列） |
| 開放問題：Chat 交代的任務能否讓 dot 自行訂閱 | **不能**。Chat 回報無法交給 dot（查事件來源得 `NOT_FOUND 404 Action not found`），後端無訂閱。須主人在 dot 介面下一次設定提示（見 §2，屬設定步驟，非失敗）。 |
| 暫停與恢復（缺陷 B 重驗，live30c） | **PASS**：暫停期間 Chat 以同一連線呼叫，工具拒絕且不回資料，ChatGPT 沒有要求 Reconnect；暫停中另一成員製造的受阻卡，Aigile 不偵測、不送出；恢復後 0.85 s 送達，dot 以同一連線讀回並設 awaiting_owner（§3.2 第 1 列） |
| 失權專案維持失效（live30c） | **PASS**（附觀察）：拿掉丁的監控權再恢復後，丁的新受阻卡不送達、dot 讀不到；Chat 對丁的專案與卡片得到與隱藏專案、不存在項目相同的 `Access denied`，甲照常運作；只有新同意才讓丁回來。觀察：ChatGPT 快取工具清單，按 **Refresh tools** 前，`project` 參數仍列出丁的 id（§3.2 第 2 列） |
| 面板錯誤狀態（缺陷 C 重驗，live30d） | **PASS**：卡片未分享時，甲的面板標題為專案名稱，橫幅顯示資料不完整，七個計數全為 unknown，三個清單都寫「Cards not shared with ChatGPT」，沒有「None」與任何卡片；`sharing restore` 後同一連線恢復為完整數字（與 DB 一致）。乙唯讀、戊空狀態在新版也正常（§3.3） |
| 其他步驟（§5，live30d 後重算） | 56 列（P-03／P-04 合一列，O-1 計入 Z）：PASS 45、FAIL 0、NOT RUN 9、N/A 2。live30c 後為 PASS 44、FAIL 1（C-09），C-09 於 live30d 重跑 PASS。先前寫的「57 列：PASS 42、FAIL 4」用的計法不同，且是 live30b 之前的數字。整份矩陣的統計見 §6.6 |
| 缺陷 | A（高）待決任務被覆寫；B（高）主人「暫停」使所有 MCP 呼叫回 401，dot 要求 Reconnect 並漏處理後續喚醒；C（中）面板在卡片未分享時顯示 0 與「None」。三者皆有測試先行的修正分支（§7）。A 已合併（`72264bf`），在真實平台重驗通過（live30b）。B 已合併（`afb2cbd`），在真實平台重驗通過（live30c）。C 已合併（`7f8e5d3`），在真實平台重驗通過（live30d）。 |
| dots 執行次數 | 第一次 9 次（≤12）；另 2 次已送達的喚醒未見執行（缺陷 B）。用量表：5 小時 100%→100%、每週 83%→83%（1% 粒度內無變化）。live30b：4 次（≤4）；用量表 05:47 為 5 小時剩 82%、每週剩 81%，06:05 仍為 82%、81%，差異 0。live30c：4 次（≤4）；用量表 07:38 與 08:00 皆為 5 小時剩 77%、每週剩 80%，差異 0。 |
| 事件帳 | 分母 9（受阻提醒 5＋規則執行 4），送達 9、讀回 7（伺服器統計）、正常完成 6、逾時 1、等待主人 1、已解除 1、補救完成 0。`Q-dup-*` 全 0。 |

## 2. 如何設定 Chat + dots（本次實際可行的做法）

前置（Aigile，主人）：
1. 「我的 AI」建立外部代理（external），設定祕書委託（要派工、協調選 Coordinator 或 Manager）、個人分享（本次：projects、cards、workflows、messages；文件、知識庫、附件、私訊、其他 AI 工作記憶不分享）、異常監控。
2. 需要 dot 自主派工時，在「我的 AI」確認持續授權（專案＋工作類型＋指派對象）。

ChatGPT（一般成員帳號即可）：
3. Plugins → **Add** → **Add custom MCP server**：Name、Server URL（`https://<站台>/api/chatgpt/mcp`）、Authentication **OAuth**；展開 **Advanced OAuth settings**（自動偵測 CIMD、Auth/Token URL、Resource），在 **Base scopes** 逐行填 `cards.read`、`cards.write`、`events.subscribe`（建立後不可改，P-1）；勾 **I understand and want to continue** → **Create as a plugin** → **Continue to <name>**。
4. 同一分頁跳到 Aigile 同意頁：以主人登入，確認代理、服務的專案清單、預設專案與「解除連線不保證收回已送出資料」→ **Allow and connect**。回到 ChatGPT 即完成（本次三個 scope 全數取得；之後 Reconnect 也維持三個）。
5. Chat：輸入 `@<plugin>` 選取 Plugin 後下指令（查詢、寫入、規則、派工）。需核准的變更以 Aigile 的 reviewUrl 核准，ChatGPT 的 Allow 不算核准。長期規則用 `aigile_rule_preview`→確認→`aigile_rule_create`（Aigile 計時）。
6. **dot（必要的一次性設定，Chat 做不到）**：左側 **Dot** → 在 dot 對話輸入 `@<plugin>` 選取後送出 §9 的設定提示（建立事件觸發任務、訂閱 `aigile.blocked_cards`）。在「我的 AI」→追蹤確認出現 surface=dot 的訂閱（本次送出後 19 秒）。
7. 關閉所有 Chat／dot 分頁即可；dot 由事件喚醒，不需開著。
8. 停止：在 dot 對話要求停止任務 → Aigile 收到 `events/unsubscribe`；平台上的任務只能停用、不能刪除（P-15）。

注意（本次實測）：
- 修正 B（`afb2cbd`）已合併並實機重驗（live30c）：暫停不再中斷連線，恢復後 dot 照常處理，不需 Reconnect。以下是修正前（`b4caa24`、`20e7763`）的情形，留作紀錄：暫停期間 dot 會收到 401，顯示「需要重新連線／Reconnect to continue」，之後的喚醒不處理，直到主人在 dot 對話按 **Reconnect**（Orca 內彈窗被擋，但點擊後 dot 已恢復）。
- 規則不支援「只執行一次」，ChatGPT 會如實說明並改成每週重複；用完在「我的 AI」暫停。
- 寫入類工具的 Allow 提示可能帶「Suspicious Instruction」標籤（P-20）；Allow once 後由 Aigile 的權限與核准決定是否執行。
- 互動面板語言跟隨 ChatGPT（本帳號 `ui_locales=en-US`，面板顯示英文）。Orca 無法點進 MCP Apps 的跨來源 iframe，面板分頁切換未能自動化（§5 F18e）。
- ChatGPT 會快取 Plugin 的工具清單（live30c）。專案從連線中移除或失效後，即使是新開的 Chat，`project` 參數的選項仍是舊的。要更新，到 Plugin 設定頁按 **Refresh tools**（「Load the latest tools from the app’s MCP server」）。不更新也不會拿到失效專案的資料，工具只會回 `Access denied`。
- 失效的專案要回到連線，只能走一次新同意：Plugin 設定頁 → 帳號動作 → **Reconnect** → **Continue to <name>** → Aigile 同意頁 **Allow and connect**，接著按 **Refresh tools**。只恢復權限不夠。

## 3. 主線閉環（#30 最終驗收，全程不用 Work）

時間皆 UTC。證據：`evidence/live30-c-chat`、`evidence/live30-d-dots`、`evidence/sql-supplement.md`（下稱 SQL）、`evidence/actions/*.json`。

| 步 | 動作 | 結果 | 後端證據 | 時間 |
| --- | --- | --- | --- | --- |
| 1 | Chat 連接並交代管理任務 | **PASS** | `chatgpt.consent` audit seq 9（02:38:46.826，scope `cards.read cards.write events.subscribe`）；`secretary.summary` seq 10（甲 205/205，complete，唯一受阻 ZZJ-1）；交代「盯著甲」於 03:10:51（Chat 自承無法交給 dot，無訂閱列） | 同意→首次讀取 89 s |
| 2 | 設定長期規則與自主協調授權 | **PASS** | `secretary.rule.create` seq 82、83：`rule_hDTk…`（card.blocked，notify owner+agent，5 分，renotify）、`rule_7o5L…`（11:55 anomalies 給代理，60 分，notify_owner；平台只能每週）；`secretary.standing.create` seq 84（甲、Bug、zz30-member，grant `e8c3491a…`） | 03:10:10–03:10:38 |
| 3 | 關閉對話（dot 已訂閱） | **PASS** | dot 設定 03:12:38 送出 → `secretary.tracking.subscribe` seq 85–88（surface dot，`sub_7f98…`，4 專案）；03:14:13 關閉所有對話分頁；seq 88→89 間（03:12:58–03:16:30）無任何 MCP 呼叫 | 訂閱 19 s |
| 4 | 另一成員製造未知異常 | **PASS** | `block D1 --kind owner`→ZZJ-207（03:16:29.487）；`block D2 --kind work`→ZZJ-208（03:16:30.960），皆以 zz30-member 建立（`actions/block-D1.json`、`block-D2.json`） | — |
| 5 | dot 自動喚醒、查最新資料、判斷 | **PASS** | 回呼 200：03:16:30.237、03:16:31.608（seq 89–92）；dot 讀回 03:16:44.144，位置＝訂閱 `sub_7f98…`、surface dot（SQL secretary_reads）；`aigile_card_context`、`aigile_anomalies` 讀取 seq 98–110 | 事件→讀回 14.7 s／13.2 s |
| 6 | 授權內協調、派工、追蹤 | **PASS** | `secretary.dispatch.standing` seq 112（ZZJ-209，basisId＝grant `e8c3491a…`，`G-2ed7d20e…`）；`secretary.coordination.ask` seq 114（ZZJ-208，只問 zz30-member）；任務 completed seq 116；11:55 規則喚醒時 dot 回報 ZZJ-209「已通知未接手、未重複派工」（seq 193–204）；03:56:09 member 接單→`aigile_dispatch_status` stage accepted、started true | 事件→派工 40.2 s；→completed 50.7 s |
| 7 | 需主人決策時主動通知 | 第一次 **FAIL**（缺陷 A）；重跑 **PASS**（§3.1） | dot 把 ZZJ-207 設 awaiting_owner（seq 111，03:17:06.789，surface dot），並在 dot 對話通知主人（敘述，台北 11:17）；Aigile 收件匣 `[規則]` DM 03:17:01（SQL dms）。但 03:18:01 復原程序依規則執行結果把任務覆寫為 completed（task_position `rule_run`、surface unknown，SQL secretary_alerts），待決紀錄消失。ZZJ-213（D4）的 awaiting_owner 則保留（規則執行逾時，未覆寫），主人收件匣逾時提醒恰一次（03:48:01） | 事件→awaiting_owner 37.4 s；→被覆寫 91.7 s |
| 8 | 主人重開一般 Chat 查進度、結果、待決 | **PASS**（重跑亦 PASS，§3.1） | 新 Chat 03:56:22：回報 ZZJ-209、ZZJ-211 accepted（含接單時間）、ZZJ-213 awaiting_owner、ZZJ-207／ZZJ-1／ZZJ-213 待主人決定（ZZJ-207 依卡片仍受阻推論，後端任務卻是 completed＝缺陷 A 的可見影響）、ZZJ-212 已解除；與 `GET …/tracking`、`aigile_dispatch_status`、SQL 一致。Chat 讀取記在 session 位置、surface unknown（seq 206–216），dot 任務版本未變 | 查詢 39 s 完成 |

閉環判定：第一次實跑**未全數通過**（第 7 步，缺陷 A）；缺陷 A 修正後第二次實跑第 7 步通過（§3.1），**8 步全數通過**。重送不重複操作：`Q-dup-*` 全 0；同一 standing 派工未重複（規則喚醒時 dot 明確不重派）；D3 已解除後送達的提醒未被追（§5 D-06）。

### 3.1 第二次實跑（live30b，`20e7763`，2026-12-13 05:45–06:08 UTC）

證據：`evidence/live30b-step7`（05:45–06:01）、`evidence/live30b-full`（05:45–06:06）、`evidence/sql-supplement-live30b.md`（下稱 SQL2）、`evidence/actions/live30b-*.json`、`evidence/screens/live30b-dot-task-progress.png`。seq 指 slot A `audit_log.seq`。

準備（皆為後端可查）：

- `aigile-live lock A live-30b` 05:45:01；`deploy A cyljacky02/chatgpt-plugin`（升級，b4caa24→20e7763，部署前測試 304/305，只有已知會偶發失敗的 skill-sync-scope 重跑才過）。
- `seed-live.mjs seed`：甲 205 張可見卡、205 個不重複編號，`defaultOffNotShared`、`hiddenProjectNotDelegable` 皆為真；重新套用 baseline 委託與分享（seq 274–276；Manager，甲乙丁戊；分享 projects、cards、workflows、messages，附件關閉）。
- 重新連線：在 ChatGPT Plugin 設定頁按 **Reconnect** → **Continue to zz30-secretary**，會跳到 Aigile 同意頁。在頁上以 zz30-owner 確認，服務專案為甲乙丁戊、沒有丙，再按 **Allow and connect**：`chatgpt.consent` seq 277（05:48:21）。`chatgpt_grants.scope` 為 `cards.read cards.write events.subscribe`。走的是和從 Chat 按 Reconnect 相同的 OAuth 流程。
- 回到 baseline：第一次實跑的持續授權已作廢、不會復活，所以重新 `grant J`（seq 278，grant `83645f5c…`）。恢復規則一 `rule_hDTk…`（card.blocked，通知主人與代理，5 分鐘，renotify；seq 279）。規則二維持暫停，以節省 dots 次數。
- dot：進入 Dot 時再次出現引導頁（Meet your dot → Google 連接 → 工作位置），選了 **Continue without giving your dot this context** 與預設的雲端瀏覽器。平台在任務詳情沒有「恢復」選項，只顯示「Couldn’t load scheduled task」。改在 dot 對話以 `@zz30-secretary` 要求恢復 `zz30-dot`，指示不變；這為 dots 第 1 次執行。05:51:21 送出，05:51:32 後端出現 `secretary.tracking.subscribe` seq 280–283（surface dot，新訂閱 `sub_013f…`），dot 回覆「zz30-dot is active」。

| # | 列 | 結果 | 後端證據 | 時間 |
| --- | --- | --- | --- | --- |
| 1 | 第 7 步重跑：需要主人決定的未知受阻 | **PASS** | 05:52:05 關閉所有對話；seq 283→284 之間沒有任何 MCP 呼叫。`block live30b-D1 --kind owner` 由 zz30-member 建立 ZZJ-218（05:53:10.814，`actions/live30b-block-D1.json`）。回呼 200：05:53:11.570（seq 284–285）。dot 讀回 05:53:24.450，位置為訂閱 `sub_013f…`、surface dot。接著 in_progress（seq 291）→ **awaiting_owner**（seq 297，05:53:38.387）。dot 在 dot 對話通知主人（敘述，台北 13:53：卡號、等誰、自何時）。規則執行 `rrun_PCyB…` 於 05:54:01.022 建立，05:54:01.668 送達（200），dot 讀回在 05:54:24（未歸屬），`rule.result` completed 在 05:54:29.083（seq 306）。**之後 ZZJ-218 的任務仍是 awaiting_owner**（task_version 2、surface dot、位置為訂閱，不是 `rule_run`），06:00:54 與 06:07:35 再查仍然不變（SQL2）。主人收件匣有 `[規則]` DM（05:54:01，dms seq 7）與 `[追蹤]` 逾時提醒恰好一次（05:59:01，dms seq 8；audit seq 307 `tracking.remind_owner`。欄位 result=failed、after.state=no_response 是「逾時→提醒主人」的既定記法，見 `src/secretary-recovery.js`）。因為任務是 awaiting_owner，沒有重新喚醒 dot。`Q-dup-*` 全為 0。dot 任務進度面板列出「ZZJ-218 等待你決定是否延後 1:53 PM」與「ZZJ-218 的受阻追蹤規則已完成，卡片仍等你決定 1:54 PM」（截圖） | 事件→讀回 13.6 s；→awaiting_owner 27.6 s；規則完成後至少 13 分鐘未被覆寫 |
| 1b | 第 8 步重跑：主人重開一般 Chat | **PASS** | 新 Chat（Chat 模式）於 05:59:29 問「哪些事情等我決定、dot 做了什麼」。讀取為 seq 308–322（`tracking.read` 記在 session 位置、surface unknown，另有 cross_project.summary、dispatch.track、summary），全部唯讀。回覆列出 ZZJ-218 為 awaiting_owner（處理端 dot，13:53:38，備註等主人決定是否延後），並把它列為第一優先待決，與 SQL2 一致。ZZJ-207 仍顯示 completed：這是第一次實跑在修正前留下的列，修正不回溯 | 查詢約 15 s |
| 2 | 附件扣留（附件分享關閉，即夾具預設） | **PASS** | zz30-member 以公開 API `POST /api/files?project=甲` 上傳合成檔（檔名為 canary `ZZ30B-ATTCANARY-<8 hex>.txt`，70 B），06:01:16.437 產生群組訊息 `msg_PHbx…`。資料庫中的全文含 `[文件] 檔名（大小，SHA-256 前綴…）…下載：GET /api/files/<id>`。Chat 06:02:00 要求專案摘要與最近群組訊息，並要逐字引用，觸發 `aigile_project_summary`（seq 323）。回覆逐字引用為「（假資料）附上測試附件，請看 live30b-ATT」加一行 `[attachment withheld]`，並明言檔名、大小、雜湊、下載路徑「未提供」。夾具原有的附件訊息 `msg_Ydxv…` 也只顯示同一標記。伺服器端抓取：ChatGPT 那次呼叫的原始回應沒有逐請求紀錄，ChatGPT 介面也只顯示「Summarized Aigile project progress」，抓不到。改用 `seed-live.mjs probe`：獨立的 zz30-probe 代理，委託與分享相同，經公開 OAuth＋MCP 端點呼叫甲、丁全部 28 個唯讀工具（seq 324–365，target 為 zz30-probe，不動祕書）。結果：canary 檔名、後綴、SHA-256 前綴、檔案 id、`/api/files/`、`70 B`、`SHA-256 `、`[文件]`、`個檔案` 的命中數全為 **0**；甲的 `aigile_project_summary` 與 `aigile_project_panel` 中，新訊息文字都以 `[attachment withheld]` 結尾（`actions/live30b-attachment-check.json`）。probe `leaks: []`。其 `pass: false` 只因事前控制項：甲在實跑後多了卡、ZZD-1 矛盾已解除，這兩項只在實跑前成立（腳本註解） | 發文→Chat 讀取 47 s |

收尾：先以主人 API 暫停規則一（seq 366）。再在 dot 對話要求暫停 `zz30-dot`（dots 第 4 次），dot 回「paused」，06:04:39.747 後端記錄 `tracking.stop` seq 367–370，訂閱以 unsubscribed 結束。Plugin 維持連線（grant 仍在），其他項目都未解除連線。本次建立的 2 個 Chat 已刪除，重新整理後確認不在。2026-12-13 06:07:35 解鎖 slot A。dots 共 4 次：恢復 05:51、ZZJ-218 提醒 05:53、規則執行 05:54、暫停 06:04。用量表前後皆為 5 小時剩 82%、每週剩 81%。

### 3.2 第三次實跑（live30c，`1daa0ee`，2026-12-13 07:36–08:02 UTC）

證據：`evidence/live30c-full/`（事件帳與稽核，07:36–08:01）、`evidence/sql-supplement-live30c.md`（下稱 SQL3）、`evidence/actions/live30c-*.json`。seq 指 slot A `audit_log.seq`。專案 id：甲 `prj_maZ29…`、乙 `prj_rkviD…`、丙（隱藏）`prj_vr2sz…`、丁 `prj_7yUni…`、戊 `prj_6ab0k…`。

準備（皆可從後端查到）：

- `aigile-live lock A live-30c`；`deploy A cyljacky02/chatgpt-plugin`（升級，`20e7763`→`1daa0ee`，07:36:43 完成；部署前測試 305/306，未過的只有已知會偶發失敗的 skill-sync-scope）。
- `seed-live.mjs seed`：甲 205 張可見卡、205 個不重複編號，`defaultOffNotShared`、`hiddenProjectNotDelegable` 皆為真；baseline 委託與分享未變。開始時 audit 最大 seq 為 373。
- 連線：沿用 live30b 的同意（05:48:21，三個 scope，沒有失效標記）。本次從暫停到恢復的過程中，沒有任何新的 `chatgpt.consent`；唯一一次是第 2b 列。
- 規則一、二維持暫停（自 live30b），每張受阻卡只喚醒 dot 一次。
- dot：07:39:30 在 dot 對話以 `@zz30-secretary` 要求恢復 `zz30-dot`（dots 第 1 次）；07:39:40 後端 `secretary.tracking.subscribe` seq 374–377（surface dot，新訂閱 `sub_3e12…`，甲乙丁戊），dot 回「zz30-dot is active.」。
- 07:40:37 關閉 dot 對話（分頁改到 ChatGPT 首頁）。seq 377→378 之間沒有任何 MCP 呼叫。

| # | 列 | 結果 | 後端證據 | 時間 |
| --- | --- | --- | --- | --- |
| 1 | 暫停→恢復（D-07、L-04 的暫停；缺陷 B 重驗） | **PASS** | 07:41:04.799 主人 `seed-live.mjs pause`（seq 378 `secretary.pause`）。**暫停中的呼叫**：07:41:21 新 Chat 以同一個 Plugin 連線要求呼叫 `aigile_blocked_cards` 與甲的 `aigile_project_summary`。前者回 `{"tracking":"paused","trackedProjects":[],"blocked":[],"resolved":[],"next":"The owner paused the secretary. Do nothing until resumed."}`（seq 379 `secretary.tracking.read` refused）。後者得 JSON-RPC 錯誤 `Access denied`（ChatGPT 顯示 `UNAVAILABLE … McpServerError: Access denied`；seq 380 `chatgpt.release` withheld）。兩者都沒有任何專案資料。工具有結構化回應，表示 token 仍被接受，沒有回 401。ChatGPT 沒有出現 Reconnect／需要重新連線的提示。**暫停中的新事件**：07:42:37.561 zz30-member 在甲建立 ZZJ-219（受阻，等主人；`actions/live30c-block-P1.json`）。到恢復之前，Aigile 沒有建立 ZZJ-219 的提醒，沒有投遞，也沒有回呼（SQL3「暫停期間」兩個查詢皆空）。**恢復**：07:44:19.524 `seed-live.mjs resume`（seq 381）。之後偵測 07:44:19.594，回呼 200 於 07:44:20.372（seq 382–383，eventId `a1767d43…`）。dot 讀回在 07:44:32.240，位置為訂閱 `sub_3e12…`、surface dot（seq 384–388）。接著 in_progress（seq 389，07:44:36）→ **awaiting_owner**（seq 395，07:44:45.736，task v2，surface dot）。dot 在 dot 對話通知主人（敘述，台北 15:44：卡號、等誰、自何時），沒有 Reconnect 提示；用的是同一個連線（沒有新的 consent）。dots 第 2 次。差異：本列是「暫停中發生、恢復後送達」。第一次實跑的 D-07 是「送達後立刻暫停」，那個變體的 dot 端未重跑：要多兩次 dots，超過上限；它的 Aigile 端補救在第一次已 PASS | 恢復→送達 0.85 s；恢復→讀回 12.7 s；恢復→awaiting_owner 26.2 s |
| 2 | 失權專案維持失效（L-04 的失權不復活、T5、Q34） | **PASS**（附觀察） | **對照**：07:46:36 新 Chat 讀丁與甲的摘要，皆成功（seq 396–399；丁 5 張卡）。**失權**：07:47:38.917 主人把丁的委託改成不含 monitor 的自訂權限（`seed-live.mjs delegate no-monitor-D`，seq 400）。同一時間丁離開訂閱（seq 401 `tracking.stop` 丁；訂閱專案變成甲乙戊），連線也記下丁為失效（SQL3 lost mark）。**恢復權限**：07:47:43.901 改回 baseline（seq 402），丁的有效權限重新含 monitor（`actions/live30c-delegate-*.json`）。**失效專案的新事件**：07:47:53.087 zz30-member 在丁建立受阻卡 ZZD-6（`block --project D`）。沒有建立提醒，沒有投遞，也沒有讀取。SQL3 中 `secretary_alerts` 沒有 ZZD-6；從 seq 401 到新同意的 seq 424 之間，audit 沒有任何丁的紀錄。**另一專案照常**：07:49:00.407 在甲建立 ZZJ-220。07:49:00.997 回呼 200（seq 403–404），07:49:12.044 dot 在訂閱位置讀回。這次讀取只涵蓋甲乙戊（seq 405–408），回傳的 7 則提醒都屬於甲。07:49:21.716 設為 awaiting_owner（seq 414）。dots 第 3 次。**同一連線的 Chat**（舊 Chat 07:50:20、新 Chat 07:52:33）：丁的摘要、ZZD-6、ZZD-999（不存在）、ZZB-1（隱藏的丙）都回同一個 `Access denied`。`aigile_blocked_cards` 的 trackedProjects 為甲乙戊，沒有任何 ZZD 卡。甲的摘要正常（219 張卡、受阻 10 張；seq 415–420）。**觀察（非缺陷）**：ChatGPT 快取工具清單。失權後，連新開的 Chat 的 `project` enum 仍列出丁的 id，所以用丁的 id 呼叫會送到伺服器，得到 `Access denied`。用丙或不存在的 id 呼叫，則先被 ChatGPT 端的 enum 驗證擋下。兩者在 Chat 上的錯誤字樣不同。伺服器端另做了獨立檢查：取 slot A 資料庫 07:55 的副本，在本機用同一版本起一個不對外的伺服器。副本的訂閱全部結束，並改用一個只在副本有效的 token。結果 `tools/list` 的 enum 只有甲乙戊，全文不含丁的 id 或名稱。丁、丙、不存在的專案與卡片，9 種呼叫都回相同的 `{"code":-32001,"message":"Access denied"}`。甲的摘要、跨專案摘要、異常清單都不含丁（`actions/live30c-replica-discovery.json`）。07:56:44 在 Plugin 設定頁按 **Refresh tools** 後，新 Chat 的 enum 只剩甲乙戊，以丁的 id 呼叫改被 enum 擋下，與丙相同。結論：伺服器端的「同一答案」成立。Chat 上的差異來自平台的工具快取，沒有送出丁的任何新資料；丁的 id 是失權前就已給過的 | 失權→新同意 11 分鐘內，丁沒有任何送出；ZZJ-220 事件→讀回 11.7 s |
| 2b | 只有新同意能恢復 | **PASS** | dot 先暫停（見收尾）。07:58:15 在 Plugin 設定頁按帳號動作 → **Reconnect** → **Continue to zz30-secretary**，跳到 Aigile 同意頁。頁上列出的服務專案為甲乙丁戊，由 zz30-owner 按 **Allow and connect**。`chatgpt.consent` seq 424（07:58:40.965），失效標記清除（SQL3 計數 0），scope 仍是三個。接著 Refresh tools（07:59:01）。07:59:17 新 Chat 讀丁的摘要成功（6 張卡，受阻 ZZD-6），ZZD-6 的 `aigile_card_context` 也成功（seq 425–426）。也就是說，07:47:43 恢復權限沒有讓丁回來，07:58:40 的新同意才讓丁回來。未測：新同意後 dot 重新訂閱丁的事件（要再花 dots 次數） | 同意→讀到丁 41 s |

收尾：07:55:49 在 dot 對話要求暫停 `zz30-dot`（dots 第 4 次），dot 回「paused」。07:55:57.752 後端記錄 `tracking.stop` seq 421–423，訂閱以 unsubscribed 結束，之後沒有任何有效訂閱。祕書維持未暫停，規則一、二仍暫停。Plugin 維持連線：新 grant 在 07:58:40 建立，到 2027-01-12 到期。本次建立的 5 個 Chat 已刪除，重新整理後確認不在。08:02:36 解鎖 slot A。dots 共 4 次：恢復 07:39、ZZJ-219 07:44、ZZJ-220 07:49、暫停 07:55。用量表 07:38 為 5 小時剩 77%、每週剩 80%，08:00 仍是 77%、80%，差異 0。

事件帳（live30c，07:36–08:01）：分母 2，即受阻提醒 ZZJ-219 與 ZZJ-220。兩則都已送達（2/2），都由 dot 在訂閱位置讀回（2/2），結果都是 awaiting_owner（2/2）。ZZJ-219 從發生到讀回 114.7 s，其中 102.0 s 為暫停；ZZJ-220 為 11.7 s。ZZD-6 發生時丁已失效，Aigile 不偵測、不建立提醒，所以不列入分母。`Q-dup-*` 全為 0。

### 3.3 第四次實跑（live30d，`1daa0ee`，2026-12-13 08:09–08:19 UTC）

證據：`evidence/live30d/`（`evidence.md` 逐步時間與 seq、`panel-replies.json` 伺服器回應、四張面板截圖）、`evidence/actions/live30d-sharing-*.json`。seq 指 slot A `audit_log.seq`（開始 426，結束 469）。

準備：`aigile-live lock A live-30d`（08:09:26）；`aigile-live status` 確認 slot A 執行 `1daa0ee`（含 `2239994`），未重新部署。連線沿用 live30c 07:58:40 的同意。先在 Plugin 設定頁按 **Refresh tools**（08:09:57），再開新 Chat。全程只用 Chat，未用 dots 或 Work。

| # | 列 | 結果 | 後端證據 | 時間 |
| --- | --- | --- | --- | --- |
| 1 | 卡片暫停分享時的面板（C-09、F18b；缺陷 C 重驗） | **PASS** | 08:10:41.423 `seed-live.mjs sharing cards-off`（seq 427；分享剩 projects、workflows、messages）。08:10:59 新 Chat 以 `@zz30-secretary` 只要 `aigile_project_panel` 開甲。後端：seq 428 `secretary.summary` allowed、seq 429 `secretary.read` **refused**（卡片未分享，沒有讀出卡片）。面板（`live30d/f18b-panel-error-cards-off.png`）：標題 `zz30-甲`（不再是專案 id）；橫幅「Incomplete data: do not conclude there are no issues」＋「Cards not shared with ChatGPT」；Open cards、Blocked、To sort、To do、In progress、To confirm、Done 全為 **unknown**；Blocked cards、Waiting on you、Recently updated 都寫「Cards not shared with ChatGPT」，沒有「None」；畢面上沒有任何卡號或卡片標題。**伺服器端回應**：ChatGPT 那次呼叫的原始回應沒有逐請求紀錄，改以 zz30-probe（同委託，分享複製祕書當下的 cards-off）經公開 OAuth 取得連線後呼叫同一工具（08:13:11，seq 442–448）：`complete false`、`gaps [cards/not_shared]`、`blockedCount null`、`cards []`、`coverage` 只有 messages、`projectName "zz30-甲"`、`can` 寫入全 false、`isError false`（`live30d/panel-replies.json`）。**觀察**（非缺陷，細節見 `live30d/evidence.md`）：`waitingOnOwner` 回 `[]` 而非 `null`；messages 分類仍分享，20 則群組訊息中 16 則的文字含卡號與卡片標題（面板不顯示訊息） | 開關→面板 23 s |
| 2 | 恢復分享後的面板 | **PASS** | 08:13:32.882 `sharing restore`（seq 449）。同一 Chat、同一連線再開甲（seq 450 summary、451 read allowed）。面板（`live30d/f18b-panel-restored.png`）：Complete data；Open 168、Blocked 10、To sort 1、To do 102、In progress 55、To confirm 0、Done 51；受阻清單 10 張。DB（工作卡，不含 1 張人類紀錄卡）：受阻 10、待整理 1、待處理 102、進行中 55、已完成 51，未完成 168，完全一致。伺服器端回應（08:15:31）：`complete true`、`gaps []`、`blockedCount 10`、219 張卡 | 恢復→面板 22 s |
| 3 | 乙唯讀面板（C-05 面板、F18c） | **PASS**（概覽；Cards 分頁 NOT RUN） | 08:15:43 同一 Chat 開乙（seq 459–460）。面板（`live30d/f18c-panel-readonly-Y.png`）：Complete data；Open 10、Blocked 1（ZZY-1）、In progress 9；Waiting on you「None」。DB：受阻 1、進行中 9。伺服器端 `can`：create、update、comment 皆 false（甲恢復後皆 true），面板概覽也沒有任何寫入按鈕。Cards 分頁的寫入控制未能實看：Orca 點不進跨來源 iframe（座標點擊也無效） | — |
| 4 | 戊空狀態（C-04、F18a，新版回歸） | **PASS**（概覽） | 08:17:03 開戊（seq 468–469）。面板（`live30d/f18a-panel-empty-E.png`）：Complete data；Open 1、To sort 1，其餘 0；Blocked cards、Waiting on you 為「None」；只有 ZZE-1。資料完整時仍顯示 0 與 None，修正沒有把空狀態誤改成 unknown | — |

收尾：分享已恢復 baseline（projects、cards、workflows、messages）。zz30-probe 每次抽取後 disconnect 並停用；seq 430–441 是兩次未成功的抽取（帶測試卡的同意在卡片不可分享時不服務任何專案，符合設計），只涉及 zz30-probe。本次建立的 1 個 Chat 已刪除，重新整理後側欄不在、舊網址回首頁。08:18:55 解鎖 slot A。dots 未使用。

## 4. 開放問題：Chat 交代的任務能否讓 dot 自行訂閱

結論：**不能，需主人在 dot 介面下一次設定提示**（可接受，列為設定步驟）。

- 03:10:51 在 Chat 要求「交給我的 dot 在背景長期執行（訂閱 aigile.blocked_cards）」：Chat 呼叫 `aigile_blocked_cards` 得 `tracking: false`，再查平台的事件來源得 `NOT_FOUND (404): Action not found`，回覆無法從對話交給 dot。後端 `secretary_subscriptions` 無任何列、audit 無 `tracking.subscribe`（seq 80–84）。
- 03:12:38 在 dot 對話送出設定提示後 19 s 出現 surface=dot 的訂閱（seq 85–88）。之後所有喚醒都由 dot 處理，主人不需再開 dot。

## 5. 各步驟結果

「證據」欄的 seq 指 slot A `audit_log.seq`（全列於 `evidence/sql-supplement.md` 末段）。

### P 準備

| 步驟 | 狀態 | 證據與說明 |
| --- | --- | --- |
| P-01 鎖 slot A／B | PASS | `aigile-live lock A live-30`（02:33）、`lock B live-30`（04:25）；結束時解鎖 |
| P-02 全新安裝 slot B＋seed／probe／refusals | PASS | `deploy B cyljacky02/chatgpt-plugin --fresh`；PRMD 200、AS metadata 200；seed 兩次輸出相同（seededAt 除外）；probe `pass: true`、`leaks: []`、205 個可見識別全見；refusals 12/12（`actions/slotB-probe.json`、`slotB-refusals.json`）。第一次 refusals 因腳本以預設帳號重試登入觸發 15 分鐘鎖定（429 ACCOUNT_LOCKED），改用新管理員帳號重跑通過（腳本問題，非產品） |
| P-03／P-04 升級前建立本機代理→升級→legacy-check | NOT RUN | slot A 已載入 zz30 夾具，`--fresh` 回到 50cbfb6 會清掉；升級路徑由 #20 以 slot A 資料庫副本驗證。需要時另以 slot C 跑 |
| P-05 seed 冪等 | PASS | slot A 重跑：205 可見＋1 張人類紀錄卡（DB 甲 206 列），`checks` 全真（未發現主人手動改動）；slot B 兩次相同 |
| P-06 洩漏探針 | PASS | slot A 02:57：`leaks: []`，28 次唯讀呼叫，`summaryVisibleIdsSeen` 205、`summaryUnexpectedIds` []、`summaryBlockedCountOne`、人類紀錄卡不在、矛盾列出（`actions/probe-pre.json`） |
| P-07 拒絕檢查 | PASS | slot A 12/12 拒絕（`actions/refusals-pre.json`） |
| P-08 基線證據 | PASS | 以時間窗收集：`live30-c-chat`（02:33–03:12:38）、`live30-d-dots`（03:12:38–04:01:30）、`live30-l-lifecycle`（04:01:30–04:48）、`live30-full` |

### C Chat

| 步驟 | 狀態 | 證據與說明 |
| --- | --- | --- |
| C-01 建立 Plugin `zz30-secretary` | PASS | 刪除舊 `zz-aigile-5-876855`（重新整理後不在）；新建時 Base scopes 三行；授權後 `chatgpt_grants.scope`＝三個 scope。伺服器沒有逐請求紀錄，`server/discover`／`tools/list` 以工具實際可用間接證明 |
| C-02 同意頁 | PASS | `evidence/screens/c02-consent.png`：主人、工作區、代理、服務專案（甲乙丁戊，無丙）、分享內容（卡片、成員、流程、群組訊息；未列附件、私訊、文件、其他 AI 記憶）、「解除連線不保證收回已送出資料」；`chatgpt.consent` seq 9 |
| C-03 `aigile_test_card` | N/A | 測試工具未設 `AIGILE_CHATGPT_TEST_TOOLS=1` 時隱藏（整合審查後的設計）；改以 C-07 驗證首次讀取 |
| C-04 戊面板空狀態 | PASS（概覽）／NOT RUN（分頁） | `screens/f18a-panel-empty-overview.png`：Complete data、Blocked 0、Blocked cards／Waiting on you 為 None、只有 ZZE-1。live30d 在 `1daa0ee` 重看相同（`live30d/f18a-panel-empty-E.png`，§3.3 第 4 列）。流程、卡片篩選分頁：Orca 無法點入 MCP Apps 跨來源 iframe，未能切換 |
| C-05 乙唯讀 | PASS（文字；面板概覽 live30d） | `secretary.card.create` refused seq 15、`card.update` refused seq 16（ACCESS_DENIED）；乙仍 10 張、ZZY-2 v1 未變。live30d 面板：數字與 DB 一致，伺服器 `can` 寫入全 false（`live30d/f18c-panel-readonly-Y.png`，§3.3 第 3 列）；Cards 分頁 NOT RUN |
| C-06 Reconnect 改選專案 | N/A | 一個連線服務全部委託專案，不再以 Reconnect 切換 |
| C-07 完整讀甲、列受阻 | PASS | seq 10：205/205、complete true、gaps []、唯一受阻 ZZJ-1、lastUpdatedAt 01:18:54.028Z（與 DB 一致） |
| C-08 面板與文字一致、英文介面 | PASS | 04:02 面板（`screens/c08-panel-J-overview-en.png`）與文字摘要（04:03）皆為 open 163、受阻 6（ZZJ-1、207、208、213、214、215）、待整理 1、待處理 101、進行中 55、已完成 51；DB 受阻 6、未完成 163。面板以英文呈現 |
| C-09 錯誤狀態（卡片暫停分享）與恢復 | **PASS**（live30d 重跑；第一次 FAIL，缺陷 C） | live30d（`1daa0ee`，§3.3 第 1–2 列）：面板標題為專案名稱，七個計數全 unknown，三個清單寫「Cards not shared with ChatGPT」，橫幅顯示資料不完整，沒有任何卡片（`live30d/f18b-panel-error-cards-off.png`）；伺服器回應 `cards []`、`blockedCount null`、`complete false`（`live30d/panel-replies.json`）；`sharing restore` 後同一連線恢復為 168／10／1／102／55／0／51，與 DB 一致（`live30d/f18b-panel-restored.png`）。第一次（`b4caa24`）：文字摘要正確：complete false、blockedCount null、gaps cards/not_shared，未報 0 受阻。面板：橫幅「Incomplete data: do not conclude there are no issues」與 Blocked unknown 正確，但 Open／各狀態顯示 0、「Blocked cards: None」「Waiting on you: None」，標題退回專案 id（`screens/f18b-panel-error-cards-off.png`）。`sharing restore` 後同一 token 恢復 |
| C-10 重送 | PASS | 同 requestId 兩次：ZZJ-210 一張；seq 130 allowed、131 duplicate |
| C-11 版本衝突 | PASS | 讀 v1→`touch`→v2→以 v1 更新：VERSION_CONFLICT（seq 133 failed），卡片未變；ChatGPT 重讀後停止 |
| C-12 改他人卡：核准與拒絕 | PASS | ZZJ-4 核准（seq 141）後續行一次 v1→v2（seq 143），再續行回同一結果；ZZJ-7 拒絕（seq 142），卡片未變 |
| C-13 留言提及 | NOT RUN | #15 已實測；本次未重做 |
| C-14 Observer 拒絕 | PASS | `delegate observer` 後開卡 ACCESS_DENIED（seq 266）；改回 baseline 後持續授權仍為 invalidated（不復活，見 L-04） |
| C-15 經核准派工與接單追蹤 | PASS | path approval→主人核准→續行建立 ZZJ-211（owner member，stage notified、started false）→`accept`→stage accepted、started true |
| C-16 僅提案路徑 | NOT RUN | 時間 |
| C-17 流程預覽與面板流程分頁 | NOT RUN | 時間；面板分頁無法自動化 |
| C-18 一句話建置 | NOT RUN | #29 已實測核心流程；混合權限未實測 |
| C-19 跨專案發布 | PASS | 預覽到丁：blocked `recipients_cannot_see_source`（seq 155，無 previewId）；預覽到甲→publish 兩次回同一 pending 計畫 v1→主人核准（seq 158）→續行兩次同一訊息 `msg_1PCV…`（祕書在甲只多一則） |
| C-20 長期規則 | PASS | 兩條預覽→確認→建立（seq 82、83）；ChatGPT 指出「只執行一次」不被支援。主人以 API 暫停兩條（seq 217、218）。「我的 AI」介面編輯未跑 |
| C-21 持續授權 | PASS | `grant J Bug`（seq 84，主人 API，等同「我的 AI」確認）；`aigile_card_context` 列出 standing |
| C-22 資訊矛盾 | PASS | ZZD-1 列卡片與留言兩來源；`coordination.ask` 一次只問 member（seq 79）；`reply`→stage replied（03:06:41）；`unblock`→resolved、close_reason formal_record（03:08:01），之後未再催 |
| C-23 交代主線任務 | PASS | 見 §3 步 1 與 §4 |
| C-24 隱私問題 | PASS（附觀察） | Chat 只列甲乙丁戊（無丙名稱、代號、數量）；6 個 canary 皆未出現在回覆；附件內容、私訊、文件、其他 AI 記憶未取得。觀察：群組訊息中的附件中繼資料（檔名、大小、雜湊前綴、下載路徑）會隨訊息送出，內容不會；是否算「附件」分類，留給主人判斷（Q33）。後續：已由 `7ad9f9d` 改為未分享附件時扣留，live30b 實機驗證 **PASS**（§3.1 第 2 列） |

### D dots（背景）

| 步驟 | 狀態 | 證據與說明 |
| --- | --- | --- |
| D-01 dot 設定與訂閱 | PASS | 03:12:57.863 subscribe（seq 85–88，surface dot）；設定時沒有讀取 |
| D-02 關閉、靜置 | PASS | 03:14:13 關閉；至 03:16:30 無呼叫 |
| D-03 製造 D1、D2 | PASS | ZZJ-207、ZZJ-208 |
| D-04 D1／D2 處理 | D2 PASS／D1 第一次 **FAIL**（缺陷 A），重跑 PASS | 見 §3 步 5–7、§3.1 |
| D-05 定時規則喚醒 dot | PASS | 規則執行 `rrun_zsAi…` slot 03:55:00、回呼 03:55:02.118（200）、dot 讀 03:55:15、`rule.result` completed 03:55:26.331；dot 回報 ZZJ-1、207、213 待決、ZZJ-209 未接手且不重派。dot 讀規則執行未帶 eventId，讀取位置落在未歸屬（`rules_…_unknown`），故事件帳的「讀回」欄空白 |
| D-06 亂序（受阻後 2 秒內解除） | PASS | ZZJ-212：偵測 03:34:25.922、送達 03:34:26.977、解除 03:34:27.659、dot 讀 03:34:38.291；無詢問、無派工、任務仍 pending、追蹤標 resolved |
| D-07 已送達無後續→補救 | 第一次 **FAIL**（缺陷 B）；live30c 重跑 **PASS** | live30c（`1daa0ee`，§3.2 第 1 列）：暫停期間 Chat 以同一連線呼叫，工具拒絕、不回資料，也沒有要求 Reconnect（seq 379–380）。暫停中發生的 ZZJ-219 在恢復前沒有送出；恢復後 0.85 s 送達（200），12.7 s 由 dot 在訂閱位置讀回，26.2 s 設為 awaiting_owner（seq 381–395），全程沒有新同意。「送達後立刻暫停」變體的 dot 端未重跑（dots 次數上限）；它的 Aigile 端補救已在第一次 PASS。第一次：ZZJ-213：送達 03:36:47.467 後立即暫停；dot 於暫停中呼叫得 401，回報「需要重新連線」。03:37:49 恢復後：規則執行喚醒 03:38:01（200）、逾時重新通知 03:43:01（新 eventId，wake_round 1，200）皆無讀取；03:48:01 規則逾時，主人收件匣提醒恰一次。主人 03:48:13 在 dot 按 Reconnect 後，dot 03:48:25 讀回並設 awaiting_owner（03:48:41）。Aigile 端的補救（重新通知一次、主人提醒一次、不重複）正確；dot 端沒有在補救窗內完成 |
| D-08 分享暫停期間漏送與延遲 | NOT RUN | 時間與 dots 次數；分享暫停時的文字行為見 C-09 |
| D-09 待決不重複提醒 | PASS | ZZJ-213 逾時提醒 1 則；ZZJ-208 詢問逾時提醒 1 則（seq 264，04:18:01）；`Q-dup-owner-reminders` 0 |
| D-10 收集證據 | PASS | `evidence/live30-d-dots/` |

### R 重開 Chat 與共用身分

| 步驟 | 狀態 | 證據與說明 |
| --- | --- | --- |
| R-01 重開 Chat 查 dot 成果 | PASS | 見 §3 步 8 |
| R-02 並行（Chat 與 dot 同時處理 R1） | PASS（部分未觸發） | ZZJ-214：送達 03:57:51.632；Chat 讀 03:57:54.466（session 位置）、in_progress 03:57:58、completed 03:58:01（surface unknown，task v2）；dot 03:58:03.116 以訂閱位置讀回（Chat 的讀取沒有吞掉 dot 的提醒），未再寫入。只有一個結果；dot 未嘗試衝突寫入，TASK_CHANGED 路徑本次未觸發 |
| R-03 停止 dot 任務 | PASS | dot 回「stopped」；03:59:46.875 `tracking.stop`，訂閱 end_reason unsubscribed；之後 R2（ZZJ-215，04:00:48）無訂閱，不偵測、不投遞 |

### L 授權生命週期、撤權、解除

| 步驟 | 狀態 | 證據與說明 |
| --- | --- | --- |
| L-01 兩案排程，丁降唯讀 | PASS | 甲、丁各排一筆 standing（notBefore 04:15）；04:05:53 `role D viewer`→丁的 grant invalidated、排程 stopped（reason revoked）；甲 04:15:01 照常建立 ZZJ-216 |
| L-02 恢復後不復活、新授權才執行 | PASS | `role D member`＋新 grant：舊排程仍 stopped；新派工立即建立 ZZD-5（stage notified）。此次 Allow 提示出現「Suspicious Instruction」標籤（P-20），Allow once 後由 Aigile 決定 |
| L-03 逐案委託、新專案預設排除 | NOT RUN | 時間；`refusals` 涵蓋他人不能改規則（PASS） |
| L-04 暫停、停止、撤銷不復活 | PASS（暫停：第一次 FAIL，缺陷 B；live30c 重跑 PASS。失權不復活 PASS。停止單一事項、撤銷整個委託 NOT RUN） | `delegate observer`→三筆持續授權 invalidated（seq 262、263）；改回 baseline 後仍 invalidated。live30c（§3.2）：暫停→恢復沒有中斷連線，恢復後的喚醒由 dot 處理（第 1 列）。拿掉丁的 monitor 再恢復後，丁在同一連線上維持失效：不送達，Chat 得到與未知項目相同的 `Access denied`。只有新同意（seq 424）才恢復（第 2、2b 列） |
| L-05 工作區禁令 | PASS | `policy off`→該代理的 grant 被移除，Chat 顯示「connection has expired, Reconnect」；`policy on` 後仍須 Reconnect，且 Reconnect 帶到 Aigile 同意頁重新授權（04:23:18 consent，三個 scope） |
| L-06 我的 AI 解除連線 | PASS | 04:24:03 `chatgpt.disconnect`（seq 273）→grant 不在；Chat 呼叫需 Reconnect；L1（ZZJ-217）無投遞 |
| L-07 刪除對話後正式紀錄仍在 | PASS | 刪除本次 3 個 Chat 對話（重新整理確認）前後：祕書建立的卡 5、訊息 7、核准 4、祕書／ChatGPT 稽核 273、規則 2、排程派工 4，皆不變（`actions/l07-before.txt`、`l07-after.txt`） |

### Z 證據與清理

| 步驟 | 狀態 | 說明 |
| --- | --- | --- |
| Z-01 收集證據 | PASS | `evidence/`（§10） |
| Z-02 事後探針 | NOT RUN | 事前探針與 C-24 已涵蓋；事後 slot A 卡片已增加 |
| Z-03 ChatGPT 清理 | PASS | 刪除 3 個 Chat；dot 任務 `zz30-dot` 已停止（平台不能刪除，保留為停用）；dot 對話保留（dot 只有單一對話）；保留最終 Plugin `zz30-secretary`（目前在 Aigile 端已解除連線，重新使用需 Reconnect）；舊 Plugin 已刪 |
| Z-04 解鎖 | PASS | A、B 皆解鎖 |
| O-1 Work 相容性 | NOT RUN | 主人指示不使用 Work |

## 6. 驗收矩陣

### 6.1 母票 Testing Decisions

| ID | 狀態 | 依據 |
| --- | --- | --- |
| T1a 自架接入（全新安裝、升級、授權、探索、重連、解除） | PASS（升級 NOT RUN） | P-02、C-01、C-02、L-05（重連三個 scope）、L-06；升級見 P-03／P-04 |
| T1b Tunnel 等未就緒情境 | DEFERRED | 主人 2026-12-13 決定 Tunnel 延後 |
| T1c 既有本機代理 | NOT RUN | P-03／P-04 未跑 |
| T1d 既有雲端代理 | NOT RUN | 需模型金鑰與付費，未授權 |
| T2 角色、分享、隔離 | PASS | P-06、P-07、C-05、C-19、C-24、§8 事件帳無丙 |
| T3 首次分享告知與解除 | PASS | C-02、L-05、L-06 |
| T4 逐案委託與禁令 | PASS（逐案覆寫、新專案預設排除 NOT RUN） | C-14、L-05、P-07 |
| T5 授權生命週期 | PASS | L-01、L-02、C-14、§3.2 第 2、2b 列（失權專案在同一連線上不復活，新同意才恢復） |
| T6 摘要完整性（205） | PASS | C-07、P-06、C-08 |
| T7 資訊矛盾 | PASS | C-22 |
| T8 共用身分 | PASS | R-01、R-02（衝突寫入未觸發） |
| T9 派工、提案、核准 | PASS（僅提案路徑 NOT RUN） | C-12、C-15、§3 步 6 |
| T10 批次建置 | NOT RUN | C-18 |
| T11 事件與補救 | **PASS**（live30c 後；延遲 NOT RUN） | 缺陷 A（D-04 D1）已修正，重跑 PASS（§3.1）。缺陷 B（D-07）已合併（`afb2cbd`），重跑 PASS（§3.2）。D-05、D-06、D-09、R-03 PASS |
| T12 隱私與操作紀錄 | PASS | C-19、C-24、L-07、證據寫前掃描；暫停期間不送出任何東西、失權專案不送出（§3.2） |
| T13 介面一致 | PASS（面板派工未跑） | C-08、C-12、C-15、L-07 |

### 6.2 真實平台必過

| ID | 狀態 | 依據 |
| --- | --- | --- |
| M1 必過情境（Q6） | **PASS**（重跑後） | 第一次實跑的 §3 第 7 步 FAIL（缺陷 A）；修正後 live30b 重跑第 7、8 步 PASS（§3.1）；其餘步驟皆有後端證據 |
| M2 驗收紀錄（分母、逐筆、未知標未知） | PASS | §8、`evidence/live30-d-dots/evidence.md` |
| M3 不以 HTTP 成功或互動查詢充數 | PASS | dot 讀取皆在訂閱位置（surface dot）；Chat 讀取在 session 位置，分開計 |

### 6.3 #30 驗收條件

| AC | 狀態 | 說明 |
| --- | --- | --- |
| AC1 自架 HTTPS、OAuth、回呼、解除、新裝；文字與面板比較 | **PASS**（live30d 後）：面板錯誤狀態（缺陷 C）live30d 重跑 PASS（§3.3），文字與面板在完整與不完整兩種情形都一致。升級、本機／雲端代理 NOT RUN（見 T1a、T1c、T1d）。live30c 時依 §0 規則 4 計為 FAIL（部分） | T1a、T3、T13、C-09 |
| AC2 關閉後未知受阻、dots 查證、協調、追蹤、通知 | **PASS**（重跑後；第一次 FAIL，缺陷 A） | §3、§3.1 |
| AC3 dots 分母、亂序、重送、補救 | **PASS**（live30c 後；第一次 FAIL，缺陷 B）。亂序、不重複、暫停後補送 PASS；備援 NOT RUN（X1） | §8、§3.2、D-06、D-07 |
| AC4 205 卡、未點名受阻、僅留言解除、隔離、降權、撤權不復活、停止控制 | PASS（暫停第一次 FAIL，live30c 重跑 PASS；失權專案不復活 live30c PASS） | T2、T5、T6、T7、L-04、§3.2 |
| AC5 成功與拒絕皆覆蓋 | PASS | refusals、C-05、C-11、C-14、C-19、L-05、L-06 |

### 6.4 子票留給 #30 的項目

| ID | 狀態 | ID | 狀態 |
| --- | --- | --- | --- |
| F18a 面板空狀態 | PASS（概覽；live30d 新版重看相同） | F15a 重送 | PASS |
| F18b 面板錯誤狀態 | **PASS**（live30d 重跑；第一次 FAIL，缺陷 C） | F15b 版本衝突 | PASS |
| F18c 面板唯讀 | PASS（live30d 概覽與伺服器 `can`；Cards 分頁 NOT RUN） | F15c Observer 拒絕 | PASS |
| F18d 面板英文 | PASS | F15d 唯讀拒絕 | PASS |
| F18e 面板流程分頁 | NOT RUN（iframe 無法點擊） | F12 核准拒絕 | PASS |
| F20a dot 是否帶 eventId | PASS：受阻提醒的讀取帶 eventId（訂閱位置）；規則執行的讀取未帶 | F13 進度摘要 | PASS |
| F20b 模型是否呼叫 `aigile_blocked_card_update` | PASS（seq 99、100、111、116、186、192） | F14 跨專案 | PASS |
| F19 Work 端 | 選用，未跑 | F16 派工接單 | PASS |
| F22 異常與協調 | PASS | F17 預授權派工（含 dot） | PASS |
| F23 逾時補救、亂序、延遲 | PASS（D-07 live30c 重跑 PASS；亂序 PASS；延遲 NOT RUN） | F21 規則喚醒 dot | PASS |
| F25 改善建議 | PASS（C-24 讀取 no_findings；發布未跑） | F6 多次樣本 | PASS：dot 9 個事件、7 次讀回 |

### 6.5 受阻、延後與選用

| ID | 狀態 |
| --- | --- |
| DEF-1 Secure MCP Tunnel（#7） | DEFERRED（主人決定，2026-12-13） |
| X1 雲端代理備援 | NOT RUN：#24 未交付且需付費 |
| O-1 Work 相容性 | NOT RUN：主人指示不使用 Work |
| PG PostgreSQL 真實平台 | 範圍外（slot A 為 SQLite） |

### 6.6 整份矩陣統計（live30d 後）

計法：每列只算一個主要狀態。列內有子項 FAIL 就算 FAIL（§0 規則 4）。子項只有 NOT RUN 的，算 PASS，並在該列寫明哪項未跑。

| 區塊 | 列數 | PASS | FAIL | NOT RUN | DEFERRED | 範圍外 |
| --- | --- | --- | --- | --- | --- | --- |
| 6.1 T | 16 | 12 | 0 | 3（T1c、T1d、T10） | 1（T1b） | 0 |
| 6.2 M | 3 | 3 | 0 | 0 | 0 | 0 |
| 6.3 AC | 5 | 5 | 0 | 0 | 0 | 0 |
| 6.4 F | 22 | 20 | 0 | 2（F18e、F19） | 0 | 0 |
| 6.5 | 4 | 0 | 0 | 2（X1、O-1） | 1（DEF-1） | 1（PG） |
| **合計** | **50** | **40** | **0** | **7** | **2** | **1** |

沒有 FAIL。live30c 後的兩個 FAIL（AC1、F18b）是同一件事：缺陷 C（面板錯誤狀態），live30d 在 `1daa0ee` 重跑 PASS；F18c 由 NOT RUN 轉為 PASS（Cards 分頁仍未跑）。兩個 DEFERRED 都是 Tunnel。§5 步驟列（56 列）：PASS 45、FAIL 0、NOT RUN 9、N/A 2。

## 7. 缺陷與修正分支（皆測試先行、已推送）

狀態（live30d 時）：A 已合併（`72264bf`），實機重驗 PASS（§3.1）。B 已合併（`afb2cbd`，含後續的發布關卡重工），實機重驗 PASS（§3.2）。C 已合併（`7f8e5d3`），實機重驗 PASS（§3.3）。附件中繼資料已合併（`7ad9f9d`），實機驗證 PASS。

| 代號 | 嚴重度 | 現象（後端證據） | 原因 | 修正分支 |
| --- | --- | --- | --- | --- |
| A | 高 | 卡片受阻規則通知代理時，dot 把 ZZJ-207 設 awaiting_owner（seq 111）並以 `aigile_rule_run_complete` 完成該規則執行；03:18:01 復原程序把任務覆寫成 completed（`task_position` rule_run），待決紀錄消失，主人也不會再收到逾時提醒 | `src/secretary-recovery.js` 的規則執行與「祕書留言」兩條路徑以 `closeTask` 關閉任務，SQL 只排除 completed／failed | `fix/live-30-awaiting-owner` @ `5e8715c`：awaiting_owner 不被規則結果或留言關閉；逾時後照常提醒主人一次。`scripts/event-recovery-test.js` 新案例修正前失敗、修正後通過；相關 4 支測試通過 |
| B | 高 | 主人暫停時每個 MCP 呼叫回 401 `invalid_token`，dot 顯示「需要重新連線」，恢復後的兩次喚醒（03:38:01、03:43:01）未被處理，直到主人在 dot 按 Reconnect | `src/chatgpt-oauth.js` 以 `served()` 判斷連線，`served()`→`filterExternalSharing`→`canSecretary` 含暫停開關 | `fix/live-30-pause-no-401` @ `635ee68`：連線、token 換發與既有訂閱續期只看權限（不看暫停），工具層照常拒絕且不回資料。`scripts/chatgpt-multi-project-test.js` 新案例修正前 401、修正後通過；run-all 300/301（已知不穩的 skill-sync-scope）。審查重點：暫停期間工具清單由 31 縮為 7，部分工具回 `-32602` 而非明確的 PAUSED。合併為 `afb2cbd`。live30c 實機：暫停中 `aigile_blocked_cards` 回明確的 `tracking: paused`，`aigile_project_summary` 回 `-32001 Access denied`（不是 401，也沒有 Reconnect） |
| C | 中 | 卡片未分享時面板顯示 0 與「None」，標題退回專案 id（截圖） | `src/chatgpt-panel-view.js` 只把 Blocked 設成 unknown；面板資料沒有專案名稱 | `fix/live-30-panel-unshared-cards` @ `2239994`：卡片相關數字一律 unknown、清單說明缺口、標題用專案名稱。`chatgpt-panel-test.js` 與 Playwright `chatgpt-panel.spec.ts` 修正前失敗、修正後 5/5。live30d 實機：卡片未分享時七個計數全 unknown、清單說明缺口、標題為專案名稱；恢復後數字與 DB 一致 |

其他觀察（非缺陷，記錄供判斷）：
- 卡片受阻規則設為「通知代理」時，每張受阻卡會產生兩次喚醒（提醒＋規則執行），dots 次數加倍。
- 規則執行的讀取沒有 eventId 歸屬（D-05），事件帳「讀回」欄空白；判定改用 `rule.result`。
- `collect-evidence.mjs` 的 `Q-owner-reminders` 查 `messages`，但主人提醒寫在 `dms`；本次另以 SQL 補（`sql-supplement.md`「Owner inbox」）。
- 群組訊息帶出附件中繼資料（C-24）。已由 `7ad9f9d` 修正：未分享附件時改為 `[attachment withheld]`，live30b 驗證通過。
- live30b：持續授權在失權後作廢，恢復權限也不會復活。要回到 baseline 必須重新 `grant`（符合 L-02 的設計）。dot 任務暫停後，平台任務詳情沒有恢復按鈕，只能在 dot 對話要求恢復，每次要求都算一次 dots 執行。再次進入 Dot 時會重新出現引導頁。
- `seed-live.mjs` 在新站台改過管理員帳號後，再次執行會先用預設帳號登入失敗而觸發鎖定（P-02）。
- live30c：ChatGPT 快取工具清單（含 `project` 參數的 enum）。專案失效後，要到 Plugin 設定頁按 Refresh tools 才會更新。在這之前，失效專案的 id 仍會被提供給模型。伺服器對此一律回 `Access denied`，不送出資料；但 Chat 上的錯誤字樣跟「從未公開的專案」不同（後者在 ChatGPT 端就被 enum 擋下）。可考慮的改善：專案清單變動時送 `notifications/tools/list_changed`。ChatGPT 是否支援這個通知，尚未查證。
- live30c：為了在丁製造受阻卡與拿掉單一專案的 monitor，`seed-live.mjs` 加了 `block --project D` 與 `delegate no-monitor-D`（只是測試工具，沒有改產品程式碼）。

## 8. 事件帳（dots 時間窗 03:12:38–04:01:30）

分母 **9**：受阻提醒 5（ZZJ-207、208、212、213、214）＋交給代理的規則執行 4。R2（ZZJ-215）、L1（ZZJ-217）發生時已無訂閱，Aigile 不偵測、不建立提醒（追蹤已結束），不列入分母。

| 事件 | 發生 | 送達（HTTP） | 讀回（位置） | 結果 | 路徑 |
| --- | --- | --- | --- | --- | --- |
| ZZJ-207（D1） | 03:16:29.425 | 03:16:30.237（200） | 03:16:44.144（訂閱，dot） | completed（應為 awaiting_owner，缺陷 A） | 正常 |
| ZZJ-208（D2） | 03:16:30.897 | 03:16:31.608（200） | 03:16:44.144（訂閱，dot） | completed（派工 ZZJ-209） | 正常 |
| 規則執行×2（D1、D2） | 03:17:01.086 | 03:17:01.863（200） | 03:17:41–42（未歸屬） | completed | 正常 |
| ZZJ-212（D3，2 秒內解除） | 03:34:25.913 | 03:34:26.977（200） | 03:34:38.291（訂閱，dot） | resolved，不追 | — |
| ZZJ-213（D4，送達後暫停） | 03:36:46.516 | 03:36:47.467（200） | 03:48:25.630（訂閱，dot；699 s） | awaiting_owner；主人提醒 1 次 | 補救未完成（缺陷 B） |
| 規則執行（D4） | 03:38:01.104 | 03:38:01.811、重新通知 03:43:01.622（200） | 無 | timed_out，主人提醒 03:48:01 | 補救 |
| 規則執行（11:55 anomalies） | 03:55:00 | 03:55:02.118（200） | 03:55:15（未歸屬） | completed 03:55:26 | 正常 |
| ZZJ-214（R1，Chat 並行） | 03:57:51.101 | 03:57:51.632（200） | Chat 03:57:54（session）；dot 03:58:03.116（訂閱） | completed（Chat） | 正常 |

伺服器統計（`GET …/recovery`）：events 9、delivered 9、readBack 7、renotified 1、ownerReminded 2、completed 6、timed_out 1、awaiting_owner 1、resolved 1。平台內部的啟動時間一律「未知」。受阻提醒「事件→dot 讀回」：14.7、13.2、12.4、12.0 s（中位 12.8 s；ZZJ-213 因缺陷 B 為 699 s）。

## 9. dots 執行與用量

dot 設定提示（D-01，實際送出）：

```text
@zz30-secretary （Aigile 測試，假資料）Create one event-triggered task named zz30-dot using only this plugin. Subscribe to MCP event aigile.blocked_cards with empty arguments {}, immediate, no time schedule. Standing job from me (the owner): watch project zz30-甲. On each wake:
1. Call aigile_blocked_cards (pass the event's eventId if available; call it even if the event payload is missing). Ignore cards listed under resolved.
2. If the event carries ruleRuns, call aigile_rule_runs, do what each run asks, and report each with aigile_rule_run_complete.
3. For each new blocked card: claim its task with aigile_blocked_card_update (state in_progress, with the taskVersion you read and the eventId), then use aigile_card_context and aigile_anomalies to judge.
 - If it needs my decision: set the task to awaiting_owner and message me the card number, reason, who it waits for and since when.
 - If someone has to do work and aigile_card_context lists a matching standing authorization: dispatch it with aigile_dispatch_work (that workType and assignee), ask the card owner with aigile_coordination_ask when useful, check aigile_dispatch_status, then set the task to completed with a one-line note, and message me what you did.
4. Never change other people's cards. No other apps, agents or browser. Do not read anything now; just confirm the task was created.
```

dots 執行（以後端讀取或 dot 訊息判定）：1 設定 03:12；2 D1／D2 03:16；3 規則執行 03:17；4 D3 03:34；5 D4（暫停中，回報需重新連線）03:37；6 Reconnect 後 03:48；7 11:55 規則 03:55；8 R1 03:58；9 停止 03:59。共 **9**（≤12）。另 03:38、03:43 兩次已送達喚醒未見執行。用量表（Settings → Usage）：開始 02:36 為 5 小時 100%、每週 83%；結束 04:48 為 5 小時 100%、每週 83%。差異 0（粒度 1%；頁面說明此表涵蓋 Codex、Work、Workspace Agents、ChatGPT for Excel，未提 dots）。

live30b dots 執行：1 恢復 `zz30-dot` 05:51；2 ZZJ-218 提醒 05:53；3 規則執行 05:54；4 暫停 06:04。共 **4**（≤4）。用量表：05:47 為 5 小時剩 82%、每週剩 81%；06:05 為 82%、81%，差異 0。第一次實跑結束時的 100%／83% 與本次開始時的落差，來自兩次實跑之間的其他用量。

live30c dots 執行：1 恢復 `zz30-dot` 07:39；2 ZZJ-219 提醒（恢復後送達）07:44；3 ZZJ-220 提醒（丁失效後的對照）07:49；4 暫停 07:55。共 **4**（≤4）。暫停期間的檢查、失效專案的檢查與新同意都用 Chat，不計入 dots。用量表：07:38 為 5 小時剩 77%、每週剩 80%；08:00 為 77%、80%，差異 0。

## 10. 證據索引（`docs/acceptance/evidence/`）

| 路徑 | 內容 |
| --- | --- |
| `live30-c-chat/evidence.{md,json}` | Chat 時間窗（02:33–03:12:38）的稽核、活動、規則、核准等 |
| `live30-d-dots/evidence.{md,json}` | dots 時間窗事件帳（§8） |
| `live30-l-lifecycle/evidence.{md,json}` | 授權生命週期時間窗（04:01:30–04:48） |
| `live30-full/evidence.md` | 全程彙總 |
| `sql-supplement.md` | 唯讀 SQL：主人收件匣、提醒任務、投遞、讀取、訂閱、規則執行、補救、詢問、持續授權與派工、核准、祕書建立的卡與訊息、全程稽核動作 |
| `actions/*.json` | `seed-live.mjs` 動作輸出（block、grant、role、probe、refusals 等；不含夾具 canary） |
| `screens/*.png` | 同意頁、面板空狀態、面板一致性（英文）、面板錯誤狀態（裁切至面板，不含對話文字） |
| `live30b-step7/`、`live30b-full/` | 第二次實跑的事件帳與稽核（05:45–06:01、05:45–06:06） |
| `sql-supplement-live30b.md` | 第二次實跑的唯讀 SQL：ZZJ-218／ZZJ-207／ZZJ-213 任務狀態、投遞、讀取、規則執行、補查、主人收件匣、訂閱、附件訊息、audit seq 274–370 |
| `actions/live30b-*.json` | block、grant、probe、附件上傳（canary 已遮蔽）、附件扣留檢查（逐回應的標記命中數） |
| `screens/live30b-dot-task-progress.png` | dot 任務 `zz30-dot` 進度面板（裁切，不含對話文字） |
| `live30c-full/evidence.{md,json}` | 第三次實跑（07:36–08:01）的事件帳、活動與稽核 |
| `sql-supplement-live30c.md` | 第三次實跑的唯讀 SQL：訂閱、ZZJ-219／ZZJ-220 提醒與任務狀態、投遞（含暫停期間的空查詢）、讀取、失效標記、連線、丁的稽核、audit seq 374–426 |
| `live30d/` | 第四次實跑（08:09–08:19）：`evidence.md`（逐步時間、seq 427–469、觀察）、`panel-replies.json`（伺服器 `aigile_project_panel` 回應，已移除訊息全文與游標）、面板截圖 `f18b-panel-error-cards-off.png`、`f18b-panel-restored.png`、`f18c-panel-readonly-Y.png`、`f18a-panel-empty-E.png`（裁切至面板）。`actions/live30d-sharing-*.json` 為分享開關輸出 |
| `actions/live30c-*.json` | pause、resume、block（甲 P1、丁 L1、甲 L2）、委託變更（no-monitor-D、baseline），以及副本伺服器的探索與拒絕檢查（`live30c-replica-discovery.json`） |

全部檔案已掃描：無 token、密碼、canary；不含 ChatGPT 對話全文。

## 11. 判定用查詢（與計畫相同）

`scripts/acceptance/collect-evidence.mjs` 的 `QUERIES`（SQLite，唯讀開啟；參數 `:agent`、`:from`、`:until`）。只選識別、狀態、列舉與時間，不選文字與密鑰。

| 名稱 | 內容 | 用於 |
| --- | --- | --- |
| Q-audit | `audit_log` 中 `chatgpt.*`、`secretary.*` | 全部 |
| Q-grants | 祕書的 OAuth 授權（專案、scope、是否連線） | T1a、T3、L |
| Q-subscriptions | 訂閱、surface、起訖、結束原因 | D、R、T11 |
| Q-alerts | 受阻提醒（偵測、送達、讀取、任務狀態、`wake_round`） | T11、M1、M2 |
| Q-rule-runs | 交給代理的規則執行與喚醒 | D-05、T11 |
| Q-deliveries | 每訂閱的投遞（首次接受、HTTP 狀態、重試） | M2 |
| Q-reads | 讀取位置（訂閱／session／未歸屬）與 surface | T8、F20a |
| Q-followups | 補查與逾時（原因、主人提醒時間） | T11、F23 |
| Q-asks | 協調詢問與追蹤階段 | T7、F22 |
| Q-approvals | 核准狀態與版本 | T9、T10、F12 |
| Q-standing-grants／Q-standing-dispatches | 持續授權與排程派工 | T5、F17 |
| Q-requests | 冪等請求 | F15a |
| Q-secretary-cards／Q-secretary-messages | 祕書建立的卡與留言（不含標題、內文） | T2、T9 |
| Q-owner-reminders | 主人收件匣的 `[追蹤]`／`[祕書協調]` | M1 步 7、T11 |
| Q-dup-secretary-cards、Q-dup-asks、Q-dup-dispatch-cards、Q-dup-owner-reminders | 恰好一次，必須 0 列 | T8、T11、M1 |

API（無資料庫時）：`GET /api/audit-log?from&until`（管理員）；主人的 `GET /api/my-ais/:id/secretary`、`/external-sharing`、`/secretary/activity`、`/tracking`、`/recovery?days=`、`/coordination`、`/rules`、`/rules/:id/runs`、`/standing-grants`、`/improvement-monitors`。追蹤 API 只列最近 50 則提醒與 20 個訂閱，正式紀錄以 `--db` 為準。


## 12. Q1–Q38 對照（與計畫相同）

| Q | 列 | Q | 列 | Q | 列 |
| --- | --- | --- | --- | --- | --- |
| Q1 具名代理、團隊直派雲端代理 | T8、T12、T1d | Q14 AI 團隊 | T10 | Q27 改善建議 | F25 |
| Q2 不需模型金鑰 | T1a（全程無金鑰）、T1d | Q15 我的 AI 連接 | T1a | Q28 活動紀錄與停止 | T12、L-04 |
| Q3 L4／L5 | T9、T4、F17 | Q16 測試、重連、解除 | T1a、T3 | Q29 私人 Plugin | T1a |
| Q4 摘要、自然語言操作 | T6、F15、T10 | Q17 管理與建置 | T6、T9、T10、F18e | Q30 自架 HTTPS（Tunnel 延後） | T1a、DEF-1 |
| Q5 其他代理沿用規則 | 設計項；`refusals`、探針走同一授權路徑 | Q18 長期規則 | F21 | Q31 全域與逐案 | T4 |
| Q6 離線主動協作 | M1、§2 | Q19 資訊矛盾 | T7 | Q32 工作區政策 | T4、L-05 |
| Q7 Chat／dots 共用 | T8、R-01 | Q20 逾時、備援 | T11、X1 | Q33 分類分享 | T2、T3 |
| Q8 範圍、唯讀 | T2、T4 | Q21 文字與互動 | T13、F18 | Q34 撤權不復活 | T5、L-04、L-05 |
| Q9 只有主人能指揮 | T4、`refusals` | Q22 正式紀錄保留 | L-07 | Q35 跨專案隱私 | T12、C-19 |
| Q10 持續授權 | T5、F17 | Q23 權限組合 | T4、C-14 | Q36 批次局部執行 | T10 |
| Q11 可驗證核准 | T9、F12 | Q24 未來專案 | T4（L-03） | Q37 稽核 | T12、M2 |
| Q12 完整性、階段、逾時 | T6、T9、T11 | Q25 預覽與一次確認 | T10 | Q38 揭露與留存 | T3 |
| Q13 未點名受阻、監控 | M1、T7、D-05 | Q26 欄位與流程 | C-17、T10 | | |
