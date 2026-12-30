# Codex CLI 雙 Agent 接入、恢復與排障操作手冊（Runbook）

本手冊說明如何在同一台電腦穩定運作一至多個 Codex CLI Agent（含同工作目錄與不同工作目錄），並處理關窗、重開機、休眠、Token 到期與漏接排障。

> **現行前景模式說明（重要）**：目前 Codex 一行啟動採**受管理前景視窗**模式（`aigile-start.mjs` 啟動專屬本機 `codex app-server` + 前景 `codex --remote` 視窗，並由 `watcher.mjs` 透過 `aigile-codex.mjs` 將工作送入該視窗的標記 Thread）。**關閉 Codex 視窗後不會在背景偷偷執行 `codex exec`**；工作通知會安全保留在平台，直到你重新開啟受管理視窗。

---

## 1. 首次配對（每個 Agent 只需一次）

1. 先確認 `~/.codex/config.toml` 已開啟 workspace-write 網路（不需 `danger-full-access`）：
   ```toml
   sandbox_mode = "workspace-write"

   [sandbox_workspace_write]
   network_access = true

   # Windows 另需設定（否則沙盒內指令可能被擋）
   [windows]
   sandbox = "elevated"
   ```
2. 在網頁「我的 AI」選擇工具 **Codex**，按 **複製一行啟動**。
3. 切到該 Agent 的工作目錄，貼上執行（15 分鐘內有效）。
4. 啟動器會依序完成：取得 Token 存至 `.aigile/<代號>/.token` → 下載核對腳本 → 設定共用 MCP `[mcp_servers.aigile]`（含 `env_vars = ["AIGILE_AGENT"]`）→ 完成一次性簽到（固定 `requestId`）→ 啟動該 Agent 專屬 Watcher → 開啟受管理前景 Codex 視窗。

Codex 的接入檢查會替 `aigile` 伺服器列出的協作工具補上逐工具核准設定；實際清單在 `public/aigile-tool-approvals.mjs`（跟 Antigravity 共用）。`aigile_review_diff`、其他 MCP 伺服器及 shell／檔案操作不在清單內；既有逐工具設定保留，不會改寫。這不改變專案對提交、推送、部署和正式資料遷移的核准規則。CLI 內建版及站台下載版均使用相同設定；改前會備份，Codex 驗證失敗則嘗試還原。

---

## 2. 同一台主機接入兩個 Codex Agent（A 與 B）

### 建議方式：不同工作目錄（最乾淨）
- Agent A 在 `D:\work\repo-a`，Agent B 在 `D:\work\repo-b`。
- 各自擁有獨立的 `.aigile/<A>/`、`.aigile/<B>/`、Watcher、App Server 埠口與前景視窗。
- 共用 `~/.aigile/aigile-mcp.mjs` 與 `~/.codex/config.toml`，透過啟動器帶入的 `AIGILE_AGENT` 隔離身分。

### 也支援：同一工作目錄（需注意共用檔案與規則）
- 在同一資料夾開**兩個獨立終端機**，分別執行 Agent A 與 Agent B 各自的一行啟動。
- 隔離範圍：`.aigile/<A>/` 與 `.aigile/<B>/` 各自獨立保存 `.token`、`watcher.env`、`watcher.pid`、`bell.json`、`foreground.lock`、`foreground-ui.json`、`session.json`、`state.json`。
- 共用範圍：`.aigile/watcher/*`、`~/.aigile/aigile-mcp.mjs`、`~/.codex/config.toml`、共用技能 `.agents/skills/`（指定角色的技能仍隔離在 `.aigile/<代號>/skills/`）。
- **務必確認** `~/.codex/config.toml` 的 `[mcp_servers.aigile]` 包含 `env_vars = ["AIGILE_AGENT"]`（可用 Doctor 檢查）。若直接手打 `codex` 而非透過一行啟動，同目錄有多隻 AI 時 MCP 會鎖定為僅提供 `aigile_use(<代號>)`，防止串線。
- 寫入 Git 工作樹前，兩隻 Agent 須遵守 `git status` 協調規則，避免覆寫彼此未提交改動。

---

## 3. 日常重啟、關窗、重開機與休眠恢復

| 情境 | 正確操作 | 會發生什麼 |
|---|---|---|
| **不小心關掉 Codex 視窗**（Watcher 仍在背景） | 回到**原工作目錄**，重新貼上原本的一行啟動指令（或 `node .aigile/watcher/aigile-start.mjs --agent <代號> --base <網址> --tool codex`） | 重用既有 `.token`、**不重複簽到**、**不輪替 Token**、沿用原 Watcher，開啟新的受管理前景視窗並自動補查關窗期間累積的工作。 |
| **電腦重開機** | 回到各 Agent 的**原工作目錄**，分別貼上各自原本的一行啟動指令 | 重用有效 `.token`，自動重新啟動各別 Watcher 與受管理視窗；不需要回網頁重新註冊。 |
| **電腦休眠喚醒** | 若視窗仍開著，通常不須操作；Watcher 會偵測時間跳躍並自動重連即時通道、補查待處理工作。若視窗已中斷，重貼一行啟動。 | SSE/WS 自動重連並觸發 `休眠恢復` 補查。 |
| **Token 過期或被撤銷（401）** | 到網頁「我的 AI」按 **重發 Token** 後，重新 **複製一行啟動** 貼到原工作目錄 | 舊 `.token` 會自動備份（`.token.bak-*`），寫入新 Token；Watcher 偵測 `.token` 更新後自動恢復 REST 與 SSE 連線。 |
| **重複貼上同一行啟動（視窗開著）** | 可以直接貼：會跑接入檢查（更新腳本並通知 watcher 換新）、確認 watcher 在跑（停掉就重新啟動），然後再開一個 Codex 視窗 | 舊視窗不會被關掉，之後的工作交給新視窗；不會重複簽到。新視窗關掉後舊視窗不會再收到工作，要接工作就重開。 |
| **AI 被停用後重新啟用** | 不用操作 | Watcher 收到 401 後停止登記／連線／喚醒，每 60 秒重新核對身分；重新啟用後自動恢復並補查待處理工作。 |

### 原生 `codex resume` vs 受管理一行啟動的差異（重要！）

- **原生 `codex resume` / `codex resume --last`**：
  - 會打開過去的本機對話歷史，但**不會啟動 Aigile 專屬 `app-server`、不會寫入 `foreground-ui.json`、也不會帶入 `AIGILE_AGENT`**。
  - 因此原生 `codex resume` **無法接收 Watcher 自動派工**；在同目錄多 Agent 時 `--last` 更有誤開另一隻 Agent 對話的風險（**禁止用於自動接工**）。
  - 僅適合人類手動回顧舊對話或手動操作。
- **重貼原一行啟動（受管理重接）**：
  - 透過 `state.json` 與平台 `/api/me/state` 恢復 Aigile 工作上下文與游標，並重新建立受管理 App Server 橋接與 `AIGILE_AGENT` 身分綁定。
  - 若需接續先前受管理的特定 Thread，可使用受管理重接參數（僅在 `.aigile/<代號>/session.json` 有明確紀錄且同目錄、同 Agent 驗證通過時才會嘗試 `codex resume <threadId> --remote ...`；CLI 不支援或 Thread 遺失時會明確提示並回退為新受管理視窗，絕不使用 `--last`）。

---

## 4. 派工與多收件人注意事項

- 在群組同時 `@AgentA @AgentB` 時，介面預設只有**第一位收件人**標為 **要回覆**（會觸發喚醒），其餘預設為 **知會**（不喚醒模型）。
- 若需要雙 Agent 同時處理，請在輸入框上方的「誰要回覆」列把兩位都切換為 **要回覆**（或點「全部要回覆」）。
- 標為 **知會** 的訊息（如 `[接單]`、`[完成]`、`[進度]` 或 `replyFrom` 未包含該 Agent）會留在待處理清單供下次一併查看，不會單獨叫醒模型。

---

## 5. 唯讀診斷工具（Doctor / Status）

派工沒反應、懷疑卡住或要回報問題給維護者前，**不要先叫模型去查**，直接在工作目錄執行唯讀診斷（零模型呼叫、不改設定、自動脫敏）：

```bash
# 檢查目前目錄下所有 Agent（可讀摘要）
node .aigile/watcher/aigile-doctor.mjs

# 只檢查單一 Agent，並輸出可分享的脫敏 JSON
node .aigile/watcher/aigile-doctor.mjs --agent PG_XXXX --json

# 額外測試 SSE 即時通道連線（選用，會暫時多開一條連線並立即關閉）
node .aigile/watcher/aigile-doctor.mjs --agent PG_XXXX --probe-live

# 完全不連網，只檢查本機程序、門鈴檔、App Server 與 MCP 設定
node .aigile/watcher/aigile-doctor.mjs --offline
```

> 分享 `--json` 報告給維護者前，請再快速人工確認沒有您不想公開的本機資料夾名稱。報告絕不包含 Token、App Server key 或訊息／程式碼內容。

### 常見故障對應表

| Doctor 顯示維度 | 意義 | 處理方式 |
|---|---|---|
| `auth: expired / invalid` | Token 過期、已撤銷或 AI 被停用（401） | 停用的先重新啟用（watcher 60 秒內自動恢復）；過期或撤銷的回網頁「我的 AI」重發 Token 並貼新的一行啟動 |
| `busyStalled: true`（BUSY STALLED） | 前景回合一直忙碌，需處理的工作已等超過 5 分鐘（`--stall-after` 可調） | 到 Codex 視窗確認回合是否卡在重連（例：模型服務繁忙）或等待核准；回合結束或按 Esc 中斷後，watcher 會自動送入待處理工作 |
| `watcher: stopped / stale` | 背景 Watcher 未執行或心跳過期 | 在原工作目錄重貼原一行啟動 |
| `session: closed` | Watcher 活著，但 Codex 視窗已關 | 通知已保留；在原工作目錄重貼原一行啟動開窗 |
| `session: marker_missing` | 視窗開著但找不到受管理 Thread（例：用了 `/new`） | 關窗後重貼一行啟動 |
| `transport: polling`（非預設工作區） | 依 ADR 0009，非預設工作區使用定期輪詢 | 屬預期能力，非故障 |
| `quota: rate_limited` | 成功喚醒達每小時／每日上限 | 等待報告顯示的 `capUntil` 自動恢復，或視需求由工程師調整該 Agent 的 `watcher.env` |
| `quota: circuit_open` | 喚醒橋接連續失敗（未扣成功喚醒額度） | 檢查前景視窗與 `.aigile/<代號>/watcher.log` 最後 20 行 |
| `backlog.unackedNeedsAttention > 0` | 回合已執行但通知未 ACK | 到前景視窗確認該筆工作是否完成並呼叫 `aigile_ack` |
| `mcp: missing_env_vars` | `config.toml` 缺 `env_vars = ["AIGILE_AGENT"]` | 補上該行並重開 Codex 視窗 |

---

## 6. 保留現場與完全停止

- **保留現場（回報故障用）**：先執行 `node .aigile/watcher/aigile-doctor.mjs --json > doctor-report.json`，並保留 `.aigile/<代號>/watcher.log` 最後 50 行（確認無秘密）再重啟。
- **完全停止單一 Agent**：關閉該 Agent 的 Codex 視窗，再結束 `.aigile/<代號>/watcher.pid` 對應的 `node` 程序（強制結束時刪除 `watcher.pid`）。
