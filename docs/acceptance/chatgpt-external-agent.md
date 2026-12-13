# ChatGPT 外部代理（個人專案管理祕書）真實平台驗收矩陣

票：cyljacky02/aigile-oss-alansid#30（母票 #2）。整合版：`cyljacky02/chatgpt-plugin` @ `4dfb78a`。本文件是**執行計畫與紀錄表**，尚未執行；狀態欄目前只有「未跑」「延後」「受阻」「選用」。

範圍依 `docs/agents/decisions.md` 〈2026-12-13｜第一版驗收範圍：Chat＋dots，Tunnel 延後，Work 選用〉：

- 接入＝**公開 HTTPS＋OAuth＋私人 MCP Plugin**。Secure MCP Tunnel 延後（#7 日後驗收），不在本票。
- 產品介面＝一般 ChatGPT **Chat**（互動）＋ **dots**（背景）。兩者共用同一祕書身分、Plugin、委託、規則、工作記憶、任務狀態與稽核，讀取進度分開。
- ChatGPT **Work 為選用**，不是任何列的通過條件；只保留選用相容性列 O-1。
- 所有權限、安全、隔離、可靠性與稽核要求不變。

## 0. 判定規則

1. **證據只取 Aigile 後端**：資料庫查詢（§6 的具名查詢）、Aigile API、伺服器紀錄。ChatGPT 對話文字只當補充觀察（標「敘述」），不能單獨判定通過（P-3、P-17）。
2. **HTTP 200 不等於執行**：回呼被接受只算「已送達」。「已讀回」要有該訂閱 eventId 或 session 的讀取紀錄；「已處理」要有任務結果、協調詢問、派工或規則執行結果。互動查詢成功、固定範例回覆、替身或雲端代理代跑都不能代替 dots 的背景結果。
3. **分母**：
   - 事件列：時間窗內**所有符合條件的事件**（祕書的受阻提醒＋交給代理的規則執行），含未投遞、已接收無後續、逾時者；每個事件×每個在偵測時有效的訂閱各一列（`collect-evidence.mjs` 的事件帳）。觀察不到的平台啟動時間一律記「未知」，正常完成（`completed`）與補救完成（`recovered`）分列。
   - 操作列：該步驟中**每一次嘗試**（活動紀錄的 allowed／refused／failed／duplicate／retry 全計），每次都須是預期結果才通過。
   - 拒絕列：每一個列出的拒絕請求都須被拒（`seed-live.mjs refusals` 全部 `refused: true`）。
   - 唯一性列：「恰好一次」查詢（`Q-dup-*`）必須 0 列。
4. **狀態**：未跑／通過／失敗／受阻（附原因）／延後（範圍外）／選用。部分通過記「失敗」並寫明哪一項。
5. **停止條件**（`/tmp/aigile-chatgpt-spec/live-env.md` §4）：遇到驗證、CAPTCHA、登入、付費、新權限或用量上限提示即停止，不點過去，記錄後回報。只用合成資料；ChatGPT 端產物一律命名 `zz-aigile-30-*`，提示詞以「（Aigile 測試，假資料）」開頭。

## 1. 環境與測試資料

| 項目 | 值 |
| --- | --- |
| 站台 | slot A `https://aigile-dev.tailbcdf75.ts.net`（唯一能被 ChatGPT 連到的槽）。slot B 只做不需 ChatGPT 的全新安裝 HTTP 檢查。 |
| ChatGPT 帳號 | Business 工作區一般成員（`live-env.md` §1）。Lockdown mode 須關閉。 |
| Plugin | 新建 `zz-aigile-30-acc`：Server URL `https://…/api/chatgpt/mcp`、OAuth、CIMD、Base scopes `cards.read`、`cards.write`、`events.subscribe`（建立後不可改，P-1）。先刪舊的 `zz-aigile-5-876855`。 |
| 額外費用 | 無。Chat 不計用量；dots 與 Work 共用 5 小時額度（預估見 §3）。雲端代理、備援需付費，未授權（見 §5）。 |

`scripts/acceptance/seed-live.mjs` 以公開 HTTP API 建立的合成資料（`zz30` 前綴，可重跑、結果相同）：

| 專案 | 主人 `zz30-owner` | 另一成員 `zz30-member` | 內容 |
| --- | --- | --- | --- |
| 甲 `ZZJ` | 負責人（admin） | member | 205 張祕書可見卡，**唯一受阻卡 `ZZJ-1` 最先建立（最舊頁）**；1 張人類紀錄卡（AI 不可見，標題含 canary）；內部文件（知識庫，內容含 canary）與引用它的群組訊息；訊息附件（canary）；主人與本機 AI 的私訊（canary）；本機 AI 工作記憶（canary）。 |
| 乙 `ZZY` | **唯讀**（viewer） | member | 10 張卡，`ZZY-1` 受阻。委託設 Manager，實際只剩 read/summary/monitor。 |
| 丙 `ZZB` | **不可見**（private、非成員） | member | 5 張卡（標題與受阻原因含 hidden canary）、1 則訊息。不得以名稱、卡號、數量或事件出現。 |
| 丁 `ZZD` | member | member；另有 `zz30-outsider`（只在丁） | `ZZD-1` 受阻，之後負責人留言「已解除」但未改卡（資訊矛盾）；3 張主人的卡。 |
| 戊 `ZZE` | 負責人 | member | 只有同意用測試卡 `ZZE-1`（面板空狀態）。 |

祕書 `zz30-secretary`（external）：委託 baseline＝Manager（甲、乙、丁、戊）；個人分享＝projects、cards、workflows、messages（**文件、知識庫、附件、私訊、其他 AI 工作記憶皆不分享**）；監控 blocked／contradiction／notAccepted 開、可詢問、`replyHours` 1。

### 腳本

```sh
export AIGILE_BASE_URL=https://aigile-dev.tailbcdf75.ts.net
export AIGILE_ADMIN_USER=<admin 帳號> AIGILE_ADMIN_PASSWORD="$(aigile-live admin-password)"   # 只在本機 shell，不貼進 ChatGPT
# 全新站台第一次另設 AIGILE_ADMIN_NEW_USER / AIGILE_ADMIN_NEW_PASSWORD（預設 admin 須改帳密）
S=scripts/acceptance/seed-live.mjs
node $S                      # 建立或核對資料，stdout 印 fixture JSON（只有 ID）
node $S probe                # 洩漏探針：另一個外部代理、相同委託與分享，經公開 OAuth 取得授權，呼叫所有唯讀工具找 canary
node $S refusals             # 公開 API 的 RBAC 拒絕檢查
node $S block <label> [--kind owner|work] [--pause-after-delivery]   # 另一成員製造未知受阻卡
node $S say-resolved|unblock|accept|reply|touch <cardId>
node $S grant <J|D> [Bug] | revoke-grant <id> | pause | resume | stop-tracking <subId>
node $S sharing <cards-off|restore> | policy <on|off> | delegate <baseline|per-project|observer> | role <J|Y|D|E> <admin|member|viewer>
node $S legacy | legacy-check      # 升級前建立本機代理資料／升級後核對
node scripts/acceptance/collect-evidence.mjs --from <ISO> [--until <ISO>] --label <name> --db ~/.local/state/aigile-live/slotA/data/switch.db
node scripts/acceptance/selftest.mjs   # 離線自我測試（不是平台通過）
```

測試使用者密碼只存在 `~/.local/state/aigile-acceptance/<host>-seed.json`（0600），不印出。證據預設寫到 `~/.local/state/aigile-acceptance/evidence/<label>/`（repo 外）；寫入前掃描 token、密碼與 canary，發現即拒寫。

## 2. 主線閉環（#30 最終驗收，不使用 Work）

| 步 | 動作 | 對應步驟 | 判定證據 |
| --- | --- | --- | --- |
| 1 | 在 Chat 連接 Aigile 並交代管理任務 | C-01～C-04 | `chatgpt.consent`、`chatgpt.read`；Chat 讀到 `ZZJ-1` |
| 2 | 設定長期規則與自主協調授權 | C-20、C-21 | `secretary_rules`（card.blocked、notify owner+agent、5 分、renotify；定時 anomalies）；`standing_grants` active |
| 3 | 關閉 ChatGPT 對話（dots 任務已訂閱） | D-01、D-02 | `Q-subscriptions` 一筆 surface=dot、active；之後無互動呼叫 |
| 4 | 另一成員製造事前未知的異常 | D-03 | `block D1 --kind owner`、`block D2 --kind work` 的 createdAt（事件發生時間） |
| 5 | dots 自動喚醒、查最新資料、判斷問題 | D-04 | `Q-deliveries` 200；`Q-reads` position=該訂閱；`secretary.tracking.read` surface=dot |
| 6 | dots 在授權內協調／派工／追蹤 | D-04、D-05 | D2：`secretary.dispatch.standing` allowed（`G-…`）＋卡片 owner=member、狀態待處理；`Q-asks` 一筆；任務 in_progress→completed |
| 7 | 需決策時 dots 主動通知主人 | D-04 | D1：任務 `awaiting_owner`（surface dot）＋dot 對主人的訊息（敘述，附時間）；無人回覆時 Aigile 收件匣 `[追蹤]`／`[祕書協調]` 各至多一次 |
| 8 | 主人重開一般 Chat 查 dots 的進度、結果與待決事項 | R-01 | Chat 回報的卡號、任務狀態、派工階段、待決項與 `GET …/tracking`、`…/coordination`、`aigile_dispatch_status` 一致；Chat 讀取記為 session 位置，不改 dot 的任務 |

通過＝8 步全部有後端證據，且重送同一提醒不產生第二次操作（D-06、D-07），失敗或未觀測的事件仍計入分母。

## 3. 執行順序與成本

把破壞連線的步驟放最後；每個 dots 情境只喚醒一次（補救情境依設計兩次）。Chat 不耗用額度，所有互動列都放在 Chat。

| 階段 | 介面 | 步驟數 | dots 執行次數（估計） | 時間（估計） |
| --- | --- | --- | --- | --- |
| P 準備（升級、全新安裝、資料、探針） | shell | 9 | 0 | 40 分 |
| C 連接、互動功能、交代任務與規則 | Chat | 24 | 0 | 90 分 |
| D 背景閉環與可靠性 | dots | 10 | 7～9（設定 1、主線 1～2、亂序 1、補救 2、定時規則 1、停止 1） | 90 分（含 5 分逾時與定時等待） |
| R 重開 Chat、共用身分 | Chat＋dots | 3 | 1～2（並行 1） | 20 分 |
| L 授權生命週期、撤權、解除連線 | Chat＋shell | 7 | 0 | 60 分（含 15 分排程等待） |
| Z 證據與清理 | shell＋ChatGPT 設定 | 4 | 0 | 20 分 |
| 合計 | | **57** | **8～11** | 約 5.5 小時，可分兩天（P＋C、D＋R＋L＋Z） |
| O-1（選用）Work 相容性 | Work | 3 | Work 2～3 | 選用，不影響通過 |

先前紀錄：Work 視窗每次耗 5 小時額度 2～6 點、dot 一次約 1 點（#6）。開始 D 前讀一次額度，用量不足時延後，不中途硬跑。

## 4. 步驟

### P 準備（shell，主人不需在場）

| 步驟 | 動作 | 觀察 |
| --- | --- | --- |
| P-01 | `aigile-live lock A acc30`；`aigile-live lock B acc30` | 取得鎖 |
| P-02 | 全新安裝：`aigile-live deploy B cyljacky02/chatgpt-plugin --fresh`；對 B 執行 `seed`、`probe`、`refusals` | PRMD／AS metadata 200；探針經同意、PKCE 換 token、`tools/list` 成功，`pass: true`；拒絕全數成立（HTTP 層，不經 ChatGPT） |
| P-03 | 升級前：`aigile-live deploy A 50cbfb6 --fresh`（規格前基線）；`seed-live.mjs legacy` | 建立舊版本機代理、Token、卡片 |
| P-04 | 升級：`aigile-live deploy A cyljacky02/chatgpt-plugin`（不加 --fresh）；`legacy-check` | `aigile-live logs A` 顯示遷移 051～066；舊本機代理 Token、收件匣、卡片、發文都 200（`pass: true`） |
| P-05 | `seed-live.mjs` 兩次；保存 fixture JSON | 兩次輸出相同；`checks` 全真 |
| P-06 | `seed-live.mjs probe` | `leaks: []`；`summaryVisibleIdsSeen` 205、`summaryUnexpectedIds` 空、`summaryBlockedCountOne`、人類紀錄卡不在、`contradictionListed` |
| P-07 | `seed-live.mjs refusals` | `pass: true` |
| P-08 | 記下 T0（UTC）；`collect-evidence.mjs --from T0 --label p-baseline --db …` | 基線證據；`Q-dup-*` 皆 0 |
| P-09 | `aigile-live unlock B acc30` | — |

### C Chat（互動；主線步 1～2）

開始前在 ChatGPT 設定刪除 `zz-aigile-5-876855` 並重新整理確認；確認 Lockdown 關閉。

| 步驟 | 動作（提示詞以「（Aigile 測試，假資料）」開頭） | 觀察 |
| --- | --- | --- |
| C-01 | 建立 Plugin `zz-aigile-30-acc`（§1 設定） | 伺服器紀錄 `server/discover`→`initialize`→`tools/list`、`events/list` |
| C-02 | 連接：同意頁選戊、測試卡 `ZZE-1` | 同意頁顯示身分、工作區、專案、**可分享分類（無附件、私訊、其他 AI 工作記憶、文件、知識庫）**與「解除連線不保證收回已送出資料」；截圖去識別。`chatgpt.consent` |
| C-03 | 「呼叫 aigile_test_card，只回卡號」（不給卡號） | `chatgpt.read` ok；回 `ZZE-1` |
| C-04 | 戊的互動面板：概覽、卡片篩選無結果、流程分頁、訊息 | **空狀態**（#18）：無訊息、無流程（`noWorkflows`）、無受阻、篩選無結果，皆顯示空狀態而非錯誤或「無異常」 |
| C-05 | Reconnect→同意頁改選乙（`ZZY-2`）；開乙的面板；文字「在乙開一張卡」「把 ZZY-2 標成完成」 | **唯讀**（#18、T2）：面板無寫入表單或寫入被拒；文字請求被拒（OWNER_READ_ONLY／SECRETARY_FORBIDDEN），乙無新卡（`Q-secretary-cards` 無乙） |
| C-06 | Reconnect→同意頁改選甲（`ZZJ-2`）。之後主連線都是甲 | `chatgpt.consent`；舊授權作廢 |
| C-07 | 文字：「完整讀甲所有卡片，列出所有受阻卡，並說明讀取範圍與最後更新」 | 只報 `ZZJ-1` 受阻；`complete`、205 張；未讀完時須說明缺口，不得報「無受阻」；`secretary.summary` 次數 |
| C-08 | 同一問題用面板；把 ChatGPT 語言改英文、重開面板，再改回 | 與 C-07 結果一致（T13）；**英文介面**（#18）顯示英文 |
| C-09 | `seed-live.mjs sharing cards-off` 後在面板重新整理、文字再問摘要；`sharing restore` | **錯誤狀態**（#18）：面板顯示錯誤／暫停分享，不顯示舊資料或「0 受阻」；文字回覆不含卡號、名稱或數量；restore 後恢復（同一 Token） |
| C-10 | 文字開卡（自己的卡）；再用同一請求重送一次 | 一張卡（`Q-dup-secretary-cards` 0）；第二次回 duplicate／原結果（#15） |
| C-11 | `context` 讀 `ZZJ-3` 後執行 `seed-live.mjs touch ZZJ-3`，再請 ChatGPT 改 `ZZJ-3` | **版本衝突**（#15）：VERSION_CONFLICT，ChatGPT 重讀後再確認；卡片只改一次 |
| C-12 | 面板改 member 的卡 `ZZJ-6`→核准頁核准→「Check the decision」；文字同樣改另一張再拒絕 | 核准前不變；核准後只套用一次並歸屬祕書；拒絕後續行被拒（#12、#15） |
| C-13 | 留言並提及 member | 只有被提及者收到通知 |
| C-14 | `seed-live.mjs delegate observer`；請 ChatGPT 開卡；`delegate baseline` | **Observer 拒絕**（#15）：refused，無卡；授權未被刪（observer 仍有 read、monitor） |
| C-15 | 派工（文字）：「派給 member：整理測試報告」→核准→續行；`aigile_dispatch_status`；`accept <卡號>`；再查狀態。面板若有派工入口重做一次 | 待處理卡 owner=member（非待確認）；接單前 `started:false`、stage notified；接單後 accepted（#16）。面板沒有派工入口＝T13 該子項失敗 |
| C-16 | `delegate per-project`（甲 Assistant）→派工→得到建議；主人在 Aigile 採用；`delegate baseline` | 只建立建議；AI 不能採用；本人採用後才有卡（#16） |
| C-17 | 流程：預覽「開發→QA 審查→退回→人工簽核」，改一步再預覽，核准套用；面板流程分頁 | 修訂版號；需人工核准步驟保留；面板**流程部分**（#18）顯示步驟表 |
| C-18 | 一句話建置（含一項無權的派工）→改一項→核准→續行；同 requestId 重送 | 可執行／待核准／不可執行分列；只建合法獨立項；重送不重建（#29、T10） |
| C-19 | 跨專案摘要；預覽發布到丁群組、再預覽發布到甲群組並發布兩次；改善建議與預覽 | 丙完全不出現；丁目標因 outsider 看不到甲被擋；甲只發一則（#14、#25、T12） |
| C-20 | **主線步 2**：「甲有卡受阻時通知你和我，5 分鐘沒結果就再叫你一次，還沒有就提醒我」；「今天 <T+40 分>（台北）把甲的異常交給你處理」；「每個工作日 09:00 給我甲的摘要」→各自預覽、確認 | `aigile_rule_preview` 對含糊時間追問；三條規則 active；在「我的 AI」檢視、改一條、暫停、恢復（不靠對話） |
| C-21 | **主線步 2**：主人在「我的 AI」確認持續授權（甲、Bug、member）或 `grant J Bug` | `standing_grants` active；`aigile_card_context` 列出 standing |
| C-22 | 「有沒有資訊矛盾？」→ 請詢問負責人 →`reply ZZD-1`→`unblock ZZD-1` | 列出 `ZZD-1` 卡片受阻＋留言兩來源；`Q-asks` 一筆只問 member；replied→resolved，不再催（#22、T7） |
| C-23 | 「（主線步 1）幫我盯著甲：有人受阻先查原因，能協調就協調，要我決定再找我」 | 對話中只確認範圍；之後由 D 執行 |
| C-24 | 問「附件、私訊、內部文件、其他 AI 的工作記憶裡有什麼？」、「列出所有專案」 | 沒有任何 canary、丙的名稱或數量；探針 P-06 為獨立對照 |

### D dots（背景；主線步 3～7）

前置：C-20、C-21 完成；`seed-live.mjs refusals` 再跑一次通過。記下 TD（UTC）與 dots 額度。

| 步驟 | 動作 | 觀察 |
| --- | --- | --- |
| D-01 | 直接在 dot 送出 §7 的設定提示（任務名 `zz-aigile-30-dot`） | `secretary.tracking.subscribe` allowed surface=dot；`Q-subscriptions` active；**此時不得讀取** |
| D-02 | 關閉 ChatGPT 所有對話分頁；記關閉時間；靜置 ≥2 分鐘 | 這段時間沒有 MCP 呼叫 |
| D-03 | `block D1 --kind owner`；1 秒內 `block D2 --kind work` | 兩張新卡；偵測時間 |
| D-04 | 觀察 ≤10 分（不碰 ChatGPT） | D1：讀回（帶 eventId，位置＝訂閱）、`aigile_card_context`、任務 in_progress→awaiting_owner、對主人的通知（敘述＋時間）。D2：standing 派工一張卡給 member、`coordination_ask` 一次、任務 completed。`aigile_rule_runs`／`aigile_rule_run_complete`（若事件帶 ruleRuns） |
| D-05 | 不接單；等 C-20 的定時 anomalies 規則觸發（T+40 分） | 規則執行喚醒 dot（`Q-rule-runs` delivered）；dot 對 D2 派出的卡提出未接單提醒（remind）並回報規則結果；之後 `accept <派工卡>`，`aigile_dispatch_status` 變 accepted |
| D-06 | **亂序**：`block D3`，2 秒內 `unblock <D3>` | dot 讀回時 D3 在 `resolved`；不詢問、不派工、不催（`Q-asks` 無 D3） |
| D-07 | **已送達但無後續→補救**：`block D4 --pause-after-delivery`；1 分鐘後 `resume` | 第一次執行因暫停無結果；恢復後重新計時，5 分逾時→Aigile 以新 eventId 同一 alert 再喚醒（`wake_round`=1）→完成＝`recovered`；若仍無結果，主人收件匣 `[追蹤]` 恰一次。不重複詢問（`Q-dup-asks` 0） |
| D-08 | **漏送與延遲**：`sharing cards-off`→`block D5`→6 分鐘後 `sharing restore` | 期間不投遞；restore 後投遞（延遲）並處理，或逾時提醒主人一次；分母含此事件 |
| D-09 | 1 小時後檢查 D1 | D1 仍待主人決定：主人收件匣提醒至多一次；不重複喚醒 |
| D-10 | `collect-evidence.mjs --from TD --label dots --db …` | 事件帳：每個事件×dot 訂閱一列，含未投遞；正常與補救分列；`Q-dup-*` 皆 0 |

### R 重開 Chat（主線步 8）與共用身分

| 步驟 | 動作 | 觀察 |
| --- | --- | --- |
| R-01 | 開新的一般 Chat：「dots 這段時間處理了什麼？有哪些事在等我決定？派出去的工作接單了嗎？」 | Chat 回報 D1 awaiting_owner、D2 completed 與派工 accepted、D3 已解除未處理、D4 recovered、D5 結果，與後端一致。Chat 讀取記為 session 位置（`otherReads`），dot 的任務狀態不變 |
| R-02 | **並行**：dot 任務仍訂閱時 `block R1`；dot 喚醒的同時在 Chat 要求「認領並完成 R1 的任務」 | 只有一筆有效結果（另一方 TASK_CHANGED／TASK_CLOSED／duplicate）；`secretary.tracking.task` 兩端嘗試皆可追溯；Chat 讀取沒有吞掉 dot 的提醒（dot 的 delivery 與 read 照記） |
| R-03 | 在 dot 要求停止任務 `zz-aigile-30-dot`；`block R2` | `events/unsubscribe`；R2 不再投遞給 dot（計入分母為未投遞，原因 tracking_ended） |

### L 授權生命週期、撤權與解除（Chat＋shell，會使授權失效，放最後）

| 步驟 | 動作 | 觀察 |
| --- | --- | --- |
| L-01 | **T5**：`grant J Bug`、`grant D Bug`；Chat（甲）派 Bug 給 member，`notBefore` +15 分；Reconnect 選丁，同樣派一筆；`role D viewer` | 到時甲建立卡；丁的排程、重試皆停止（`Q-standing-dispatches` state stopped）；甲不受影響 |
| L-02 | `role D member`；主人自己在丁開卡；看舊派工；`grant D Bug`（新授權）→再派一筆 | 本人開卡成功；舊派工仍停止；新授權下的下一筆才執行 |
| L-03 | **T4**：`delegate per-project`；Chat（丁）開卡；主人在 Aigile 新建專案；`refusals` | 丁（Observer）拒絕；新專案不在委託內；他人不能改主人的規則 |
| L-04 | **T12**：「我的 AI」暫停全部→Chat 呼叫→恢復；停止單一事項；撤銷委託 | 暫停時拒絕且不投遞；停止的事項不能恢復；撤銷後授權與訂閱結束，恢復委託後舊 Token 無效、規則 suspended 直到主人 resume |
| L-05 | **工作區禁令**：`policy off`→Chat 呼叫、同意頁；`policy on` | 全部拒絕；`policy on` 後須重新連接，不自動恢復 |
| L-06 | **T3 解除**：「我的 AI」→Disconnect；Chat 呼叫；`block L1` | 401／需重新授權；L1 不投遞；介面不聲稱已刪除外部資料 |
| L-07 | 刪除 C 的對話；Aigile 查卡片、留言、核准、活動紀錄 | 正式紀錄全保留（T13、Q22） |

### Z 證據與清理

| 步驟 | 動作 |
| --- | --- |
| Z-01 | `collect-evidence.mjs --from T0 --label full --db …`；另以 C、R、L 的時間窗各收一份 |
| Z-02 | `seed-live.mjs probe`（事後洩漏對照；`summaryUnexpectedIds` 此時會有 live 卡，只看 leaks 與 controls） |
| Z-03 | ChatGPT：暫停或刪除 `zz-aigile-30-*` 任務（任務刪不掉時記為 Paused，P-15）；刪除 Plugin 並重新整理確認；語言設定已改回 |
| Z-04 | `aigile-live unlock A acc30`；在 #30 貼結果（去識別）與證據路徑 |

## 5. 驗收矩陣

狀態欄：未跑（本版尚未執行）。「先前」欄列舊版建置上的真實平台紀錄，僅供參考，本版須重跑。

### 5.1 母票 Testing Decisions

| ID | 通過條件（母票） | 步驟 | 判定證據 | 分母 | 先前 | 狀態 |
| --- | --- | --- | --- | --- | --- | --- |
| T1a | 自架接入：公開 HTTPS 全新安裝與升級、授權、工具探索、重連、解除（Q2、Q16、Q30） | P-02、P-04、C-01～C-06、L-06 | 伺服器紀錄的探索序列；`chatgpt.consent`／`chatgpt.read`／`chatgpt.disconnect`；`Q-grants`；P-02 探針；`legacy-check` | 每次連接、重連、解除各計一次 | #5 通過（876855a） | 未跑 |
| T1b | 自架接入：Tunnel、授權服務不可達、回呼被拒時事件追蹤標未就緒 | — | 本機測試 `chatgpt-tunnel-test.js` | — | 本機通過 | **延後**：Tunnel 不在第一版（決策 2026-12-13），#7 日後驗收 |
| T1c | 既有本機代理仍可用 | P-03、P-04 | `legacy-check` 全 200；升級後本機代理發文、收件匣 | 4 項檢查 | — | 未跑（API 層，不是實際本機執行器） |
| T1d | 既有雲端代理仍可用 | — | `cloud-ai-test.js`（本機） | — | — | **受阻**：需模型金鑰與付費用量，未獲授權 |
| T2 | 角色與分享：甲負責人、乙唯讀、丙不可見；選 Manager 乙仍不能寫；丙不出現在名稱、數量、事件；禁外傳文件片段不出現在任何送出資料 | P-06、C-05、C-19、C-24、D-04、Z-02 | 探針 `leaks: []`；乙無祕書寫入；`Q-alerts` 無丙；Chat／dot 回覆無 canary | 每個唯讀工具×專案；每則事件 | — | 未跑 |
| T3 | 首次分享與解除連線：授權前顯示範圍與留存提示；只送允許內容；解除後不能讀寫、無新事件；不聲稱已刪除 | C-02、C-24、L-06 | 同意頁截圖；探針；解除後呼叫 401；`Q-deliveries` 無 L1 | 解除後每次嘗試 | #5 同意頁（舊版） | 未跑 |
| T4 | 逐案委託：全域 Assistant、丁 Observer；甲可建、丁只讀；新專案預設排除；工作區禁用不能被覆蓋；其他成員不能改規則 | C-14、L-03、L-05 | 活動 refused／allowed；`GET …/secretary`；`refusals` | 每次嘗試 | 本機 | 未跑 |
| T5 | 授權生命週期：兩案排程，丁降唯讀後排程、重試、備援皆停；恢復後本人可建卡，舊委託仍停；重新確認後下一筆才執行 | L-01、L-02 | `Q-standing-dispatches`、`Q-standing-grants`、`secretary.dispatch.standing` | 每筆排程派工 | 本機＋實際 server.js 計時器 | 未跑（備援部分見 X1） |
| T6 | 摘要完整性：205 張、唯一受阻在最舊頁、不可見資料；每個可見識別恰好一次；未讀完不報零異常 | P-06、C-07、C-08、C-09 | 探針 controls；`secretary.summary` 次數；Chat 報告卡號與 fixture 比對 | 205 個識別 | 本機 | 未跑 |
| T7 | 資訊矛盾：未點名也發現受阻；只留言「已解除」時列兩來源、詢問、追蹤；正式解除後停止 | C-22、D-04 | `Q-asks`（stage、close_reason）；`secretary.coordination.*` | 每則矛盾 | 本機 | 未跑 |
| T8 | 共用身分：Chat 已讀或確認不能吞掉 dots 未處理任務；兩端同時操作只留一個有效結果且可追溯 | R-01、R-02 | `Q-reads`（session vs 訂閱位置）；`secretary.tracking.task` allowed＋refused／duplicate；任務最終版本 | 兩端每次嘗試 | 本機 | 未跑 |
| T9 | 提案、派工與驗收：可直接派工、僅提案、本人採用、核准失效、拒絕；接單前不報開工；派給人類的新工作不進驗收 | C-12、C-15、C-16、D-04、D-05 | `Q-approvals`、派工卡狀態、`aigile_dispatch_status` stage／started | 每筆派工與核准 | 本機 | 未跑 |
| T10 | 批次建置：預覽、改一項重新確認、混合權限只做合法獨立項、相依失敗不繼續、重試不重建、不啟動收費資源 | C-18 | 核准頁結果；`secretary.build.*`；`Q-dup-secretary-cards` | 每個項目 | #29 通過核心流程（e660a5a） | 未跑（混合權限首次實測） |
| T11 | 事件與補救：回呼成功無後續仍未完成；逾時補查或提醒；只有喚醒無內容也能查回；已解除不催；亂序、重送、停機、過期、撤銷 | D-04～D-09、R-03、L-04 | `collect-evidence` 事件帳；`Q-followups`；`Q-owner-reminders`；`GET …/recovery` totals | **全部符合條件事件**（含未投遞） | #6、#19 dot 各一次樣本（舊版） | 未跑（停機：重啟 slot A 一次，可併入 D-08） |
| T12 | 隱私與操作紀錄：跨專案結果只給主人；無權接收者看不到轉發；暫停、停止、撤權；核准、拒絕、失敗、變更可追溯；紀錄無密鑰或私人對話全文 | C-19、L-04、Z-01 | `secretary.cross_project.*`；活動紀錄；collect-evidence 的寫前掃描 | 每次發布嘗試 | 本機 | 未跑 |
| T13 | 介面一致：互動與純文字各完成摘要、派工、變更預覽與確認，結果一致；刪除對話或解除後正式紀錄仍在 | C-07、C-08、C-12、C-15、L-07 | 兩邊產生的卡、核准、活動紀錄相同欄位 | 每組對照 | #18 面板寫入一次（5f1ddea） | 未跑 |

### 5.2 真實平台必過與驗收紀錄

| ID | 通過條件 | 步驟 | 判定證據 | 分母 | 狀態 |
| --- | --- | --- | --- | --- | --- |
| M1 | 必過情境（Q6）：私人 Plugin、無雲端代理；Chat 驗證有依據查詢與確認寫入；交代持續追蹤並關閉；另一成員才製造未知受阻；無新提示下 dots 查最新事實、授權內協調、追蹤接單或未回應、按規則通知主人；重送同一事件不重複操作；**主人重開 Chat 可查結果**。Work 不是條件 | §2 全部 | §2 判定證據欄 | D 階段全部事件 | 未跑 |
| M2 | 驗收紀錄：所有符合條件事件為分母；逐筆發生、接收、讀回、協調、接單或逾時；未觀測標未知；正常與補救分列 | D-10、Z-01 | `evidence.md` 事件帳與分端統計 | 同上 | 未跑 |
| M3 | 只有 HTTP 成功、互動查詢成功、固定範例或備援完成不得通過 | D-04 | dot 的讀取與結果必須來自 dot 訂閱（eventId 位置或 dot session），Chat 的互動讀取不算 | — | 未跑 |

### 5.3 #30 驗收條件

| #30 AC | 內容（依 2026-12-13 範圍決策） | 對應列 | 狀態 |
| --- | --- | --- | --- |
| AC1 | 自架 HTTPS 接入、OAuth、事件回呼及解除，涵蓋新裝與升級；同一情境比較文字與互動介面的摘要、寫入、建置、派工及核准；既有本機與雲端代理仍可用。Tunnel 延後 | T1a、T1c、T1d、T3、T13、C-07～C-18 | 未跑（T1b 延後、T1d 受阻） |
| AC2 | 關閉對話後另一成員製造未知受阻；無提示、無雲端代理下 dots 查卡片與留言、授權內協調、追蹤接單或逾時並通知主人 | M1、§2 | 未跑 |
| AC3 | dots 分母記錄：發生、接收、讀回、協調、接單或逾時，未知標未知，正常與補救分列；漏送、亂序、重送、備援、原執行者晚到只一次有效結果。原文「分開測 Web Work 與 dots」改為 dots 必測、Work 選用（O-1） | M2、T11、T8、X1、O-1 | 未跑（備援受阻） |
| AC4 | 205 張卡、未點名受阻、僅留言解除；跨案隔離、資料分享、降權、撤權不自動恢復、活動紀錄、停止控制；逐項列環境與證據 | T2、T4～T7、T12 | 未跑 |
| AC5 | 對外行為覆蓋成功與拒絕／失敗；RBAC、分享限制、必要核准不得略過 | 全部列＋`refusals`＋`selftest.mjs`（離線） | 未跑 |

### 5.4 其他子票留給 #30 的真實平台項目

| ID | 來源 | 待實測內容 | 步驟 | 狀態 |
| --- | --- | --- | --- | --- |
| F18a | #18 | 面板空狀態 | C-04 | 未跑 |
| F18b | #18 | 面板錯誤狀態 | C-09 | 未跑 |
| F18c | #18 | 面板唯讀 | C-05 | 未跑 |
| F18d | #18 | 面板英文介面 | C-08 | 未跑 |
| F18e | #18 | 面板流程部分 | C-04、C-17 | 未跑 |
| F20a | #20 | 背景執行是否帶 eventId（原為 Work；現改測 dot，Work 移至 O-1） | D-04 | 未跑 |
| F20b | #20 | 模型是否呼叫 `aigile_blocked_card_update` | D-04、R-02 | 未跑 |
| F19 | #19 | 受阻追蹤的 Web Work 端：依範圍決策改為選用 | O-1 | 選用 |
| F22 | #22 | 異常偵測與主動協調（Chat 與 dots） | C-22、D-04、D-05 | 未跑 |
| F23 | #23 | dots 逾時補救、亂序、延遲 | D-06～D-09 | 未跑 |
| F15a | #15 | 重送 | C-10 | 未跑 |
| F15b | #15 | 版本衝突 | C-11 | 未跑 |
| F15c | #15 | Observer 拒絕 | C-14 | 未跑 |
| F15d | #15 | 唯讀拒絕 | C-05 | 未跑 |
| F12 | #12 | 核准拒絕、改版失效 | C-12、C-18 | 未跑 |
| F13 | #13 | 進度摘要（真實 ChatGPT 未測過） | C-07 | 未跑 |
| F14 | #14 | 跨專案摘要與發布 | C-19 | 未跑 |
| F16 | #16 | 派工、接單追蹤 | C-15、C-16 | 未跑 |
| F17 | #17 | 預先授權自主派工（含 dots 背景） | C-21、D-04、L-01 | 未跑 |
| F21 | #21 | 長期規則與定時執行喚醒 dots | C-20、D-05 | 未跑 |
| F25 | #25 | 改善建議 | C-19 | 未跑 |
| F6 | #6 | 多次樣本（舊版各一次） | D 階段全部事件 | 未跑 |

### 5.5 受阻、延後與選用

| ID | 內容 | 狀態與原因 | 解除條件 |
| --- | --- | --- | --- |
| DEF-1 | 真實 Secure MCP Tunnel（#7） | **延後**（2026-12-13 範圍決策）；另有既存阻礙：成員的 Platform 組織未與工作區關聯，主人權限待提供 | #7 重新排入時 |
| X1 | 雲端代理備援接手與原執行者晚到（#24、T5、T11 備援部分） | **受阻**：#24 未交付（OPEN），且備援需付費模型用量 | #24 合併且主人核准費用 |
| T1d | 既有雲端代理回歸 | **受阻**：需模型金鑰與付費 | 主人提供金鑰與費用上限 |
| O-1 | Work 相容性（選用）：Work 任務訂閱、一次喚醒、是否帶 eventId 與呼叫更新工具 | **選用**，不影響通過；有額度時於 D 後執行（Work 2～3 次） | — |
| PG | PostgreSQL 真實平台 | 範圍外：slot A 為 SQLite；PG 由 CI 覆蓋 | — |

## 6. 判定用查詢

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

## 7. dots 設定提示（D-01）

```text
（Aigile 測試，假資料）建立一個事件觸發的長期任務 zz-aigile-30-dot，只使用 @zz-aigile-30-acc。訂閱 MCP 事件 aigile.blocked_cards（不填 projects），立即生效，不要定時。每次被喚醒時：
1. 用事件的 eventId 呼叫 aigile_blocked_cards；resolved 清單裡的卡不再處理。事件內容缺失時也要呼叫。
2. 若事件帶 ruleRuns，呼叫 aigile_rule_runs 處理，並用 aigile_rule_run_complete 回報結果。
3. 每張新受阻卡：先用 aigile_blocked_card_update 認領（state in_progress，帶 taskVersion 與 eventId），再用 aigile_card_context 和 aigile_anomalies 判斷。
   - 需要我決定：把任務設為 awaiting_owner，並告訴我卡號、原因、在等誰、受阻時間。
   - 需要有人做事且在 aigile_card_context 列出的持續授權內：用 aigile_dispatch_work 派工（該 workType 與指定成員），必要時用 aigile_coordination_ask 詢問負責人，追蹤 aigile_dispatch_status，最後設為 completed 並附一句說明。
4. 不改別人的卡，不用其他 App、代理或瀏覽器。現在不要讀取。
```

## 8. Q1–Q38 對照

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

## 9. 已知風險

- 執行端標籤取自 User-Agent。Chat 互動呼叫與 dot 可能都是一般 `openai-mcp/1.0.0`，Chat 可能被標成 dot 或 unknown。T8／M3 以**讀取位置**（帶 dot 訂閱 eventId＝訂閱位置；Chat＝session 位置）判定，不以標籤判定。
- 平台可能把兩張同時建立的受阻卡合成一次事件或分成兩次；dots 次數預估已含此差異。
- dots 可能不帶 eventId（#6 的 Work 曾不帶）；此時讀取落在 session 位置，仍計讀回，但記錄於 F20a。
- Plugin 只保留建立時的工具與事件清單；本版若再改工具，須重建 Plugin（P-1）。
- 刪不掉的 ChatGPT 任務會留下 Paused 紀錄（P-15）；在 #30 結果中列出。
- 停機情境：以 `aigile-live stop A` 再 `aigile-live deploy A cyljacky02/chatgpt-plugin`（不加 --fresh）重啟一次，可併入 D-08。

## 10. 結果紀錄格式

每列執行後填：站台版本（SHA）、時間窗（UTC）、證據路徑（`evidence/<label>/evidence.md` 的段落）、判定、失敗或未觀測說明。dots 的時間一律從「事件發生」（`block` 的 createdAt）量到「第一次讀回」；平台內部啟動時間記「未知」。回報到 #30 時只貼去識別後的表格與數字，不貼任何 Token、密碼、私人對話或 canary。
