# 資料庫升級檔

`src/schema.sql` 是最新的完整結構，全新的站直接用它建立。改資料表：

1. 在這裡新增 `NNN_說明.sql`（三位數編號接著最後一個、英文小寫說明、只增不改，例：`053_add_nickname.sql`），直接寫 PostgreSQL。
2. 同時把 `src/schema.sql` 改成最新的完整結構。
3. 執行 `node scripts/db-tables.mjs` 重新產生 `src/db-tables.ts`。

伺服器啟動時自動套用沒套過的，全部在一個交易裡，已套過的記在 `schema_migrations` 表。

起點是 2.1.1 的結構：052 以前的都已經併進 `schema.sql`，新的從 053 開始。舊站要先用 2.1.1 啟動一次。

規則和測試見 [CONTRIBUTING.md](../CONTRIBUTING.md#資料表變更)。
