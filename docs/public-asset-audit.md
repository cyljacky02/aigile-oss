# React 靜態資產盤點

| 資產 | 引用與處置 |
| --- | --- |
| `flow-run.js` | 舊流程試跑介面，沒有呼叫端，移除。 |
| `flow-tree.js` | 剩一個未使用的測試 import。React 流程圖用 `web/src/features/flow-settings/flow-diagram.ts`，提案匯入由 `flow-editor-diagram-and-ai.spec.ts` 驗證。 |
| `flow-automation.js` | 舊連線與腳本介面，剩註解引用，移除。 |
| `flow-automation.css` | React 連線與腳本面板使用。搬到面板的 `automation/` 目錄，保留面板掛載時的樣式載入順序。 |
| `flow-rules.js` | 流程引擎 `src/flow-v2.js` 與退回檢查測試使用。搬到 `src/` 並改成模組匯入。 |
| `flow-text.js` | `src/workflow.js`、`src/flow-ai.js`、`src/flow-judge.js` 與退回檢查測試使用。搬到 `src/` 並改成模組匯入。 |
| `card-timing-view.js` | 舊畫面剩註解引用。React 用 `card-timing-section.tsx`，移除。 |
| `card-timing.js` | React 時間統計、伺服器彙總和測試共用。保留同一份可由 Node 與 Vite 載入的計算程式。 |
| `project-approval-rules.js` | React 有自己的政策設定介面。舊 DOM 介面沒有呼叫端，移除。伺服器仍使用的規則定義搬入 `src/project-approval-rules.js`。 |
| `issue-feedback.js` | React 說明頁的回報表單及其測試使用。搬到 `web/src/features/help/`，由 Vite 打包成延遲載入的模組。 |
| `early.js` | `web/index.html` 在 React 下載期間預送開頁請求，React 的 API 層接收結果。保留獨立入口和版本化快取。 |
| `tour.js` | `web/index.html` 載入，React 的 `shared/tour` 呼叫來顯示聚光燈導覽。保留導覽入口和說明頁測試。 |
| `style.css` | `web/index.html` 載入，React 使用其中的共用變數、版面及元件樣式。保留現行的樣式順序和伺服器壓縮及快取測試。 |
| `i18n/i18n.js`、`i18n/en.js` | React 翻譯層沿用比對器和字典，翻譯掃描與多支測試讀取原檔。保留現有載入順序。 |
| `help.json`、`help-img/` | React 說明頁及導覽使用。 |
| `aigile-*.mjs`、`poll.mjs`、`watcher.mjs` | 一行啟動、接入與執行中的待命程式使用。 |
| `manifest.json`、`sw.js`、`icons/`、`favicon.svg`、`og-image.png` | App 安裝、推播、頁面圖標及連結預覽使用。 |

`scripts/` 的 `app.js` 引用是測試示例檔名或靜態快取說明。交接、上傳白名單及快取的原有斷言保留，示例改用現行路徑或一般檔名。
