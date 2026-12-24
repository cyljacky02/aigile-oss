# 資料存取層重新評估的實驗

結論在 [docs/research/greenfield-data-layer.md](../../docs/research/greenfield-data-layer.md)。產品不會用到這個資料夾，`src/` 沒有改。

需要 Docker、Node 24 以上、根目錄和這裡各跑一次 `npm ci`，以及 PostgreSQL 16、17、18 測試容器（`aigile-eval-pg16` 等，連接埠 55416 到 55418）。`AIGILE_TEST_PG_URL=postgres://postgres:test@127.0.0.1:55418/aigile_test`。每支程式只用自己的 `evalpg_*` schema 或資料庫，用完會刪。

| 實驗 | 指令（在這個資料夾） | 結果 |
| --- | --- | --- |
| 全部 SQL 轉成 Drizzle，比對型別、執行計畫、大小 | `node codemod/extract.mjs && node codemod/run.mjs` | `results/codemod.json` |
| 在有資料的資料庫實際執行兩種版本 | 接著 `node codemod/execute.mjs` | `results/execute.json` |
| 八種 schema 變更、編輯器改名 | 接著 `node refactor/run.mjs` | `results/refactor.json` |
| 三個模組的兩種寫法 | `npx tsc -p poc && node poc/measure.mjs` | `results/poc-size.json` |
| 接回產品跑測試（先在根目錄 `npm run web:build`） | 在根目錄 `POC=drizzle NODE_OPTIONS="--import $PWD/experiments/greenfield/poc/product/register.mjs" node scripts/run-all.js kb- project- release-batch card-state workflow- backup-test cards-test`，`POC=native` 是另一版 | 27／27 |
| 速度 | `node poc/latency.mjs` | `results/latency.json` |
| 忘記 `await` | `cd poc/lint && ../../../../node_modules/.bin/eslint .` | 應有 3 個錯誤 |
| 狀態、JSON、布林值寫錯 | `domain/drizzle.ts`、`domain/native.ts` 用 tsc 檢查 | 6 個、0 個錯誤 |
| PgBouncer | `node pooler/run.mjs` | `results/pooler.json` |
| 升級流程 | `node migration/run.mjs` | `results/migration.json` |
| 檢查工具，TypeScript 6 和 7 | `node checker.mjs ../..`、`node checker-ts7.mjs ../..` | 兩者相同 |
| 歷史裡有沒有值寫錯的修正 | `python3 history.py` | 2 行候選，讀過都不是 |
| 行數、成本模型 | `node loc.mjs`、`node tco.mjs` | `results/loc.json`、`results/tco.json` |

`poc/product/*.js` 由 `poc/product/build.py` 從 `src/` 產生，只把資料庫呼叫換掉。`checker.mjs` 是 PR #56 建議的工具（`a3.mjs`），沒有改。

偏向哪一邊：轉換工具逐句轉，兩邊都沒有合併重複查詢；Drizzle 的寫法是機器寫的，比人寫的囉嗦一點，原生 SQL 的列型別也是機器寫的。schema 變更的實驗排除了 31 條沒改 schema 就有型別錯誤的語句。
