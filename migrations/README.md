# 資料庫升級檔

`src/db/schema.ts` 是資料庫結構的唯一來源，`src/schema.sql` 由它產生，全新的站用後者建立。改資料表：

1. 改 `src/db/schema.ts`。
2. 執行 `npm run db:draft -- 英文小寫說明`，在這裡產生下一個 `NNN_說明.sql` 的草稿，看過並修改（只增不改，例：`054_add_nickname.sql`）。
3. 執行 `npm run db:schema` 重新產生 `src/schema.sql`。

伺服器啟動時自動套用沒套過的，全部在一個交易裡，已套過的記在 `schema_migrations` 表。

起點是 2.1.1 的結構：052 以前的都已經併進 `schema.sql`，新的從 053 開始。舊站要先用 2.1.1 啟動一次。

規則和測試見 [CONTRIBUTING.md](../CONTRIBUTING.md#資料表變更)。
