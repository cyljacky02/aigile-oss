# 資料庫升級檔

以 1.0 的 `src/schema.sql` 為基準。之後改資料表：

1. 在這裡新增 `NNN_說明.sql`（三位數編號、從 001 起、只增不改，例：`001_add_nickname.sql`）
2. 同時把 `src/schema.sql` 改成最新的完整結構（全新的站直接用它建表）

Docker／本機啟動時自動套用沒套過的；Cloudflare 用 `npm run cf:db:migrate`（`npm run deploy` 也會先跑）。已套過的記在資料庫的 `schema_migrations` 表。

PostgreSQL 會使用 `src/db-pg.js` 把共用 SQL 轉成該庫的語法。需要手寫覆寫時才加 `pg/NNN_說明.sql`，檔名需與共用檔相同。031 至 042 都走共用 SQL。設定本機測試用 `AIGILE_TEST_PG_URL` 後，`node scripts/migrations-test.js` 會實跑 030 至 042 的升級，核對原專案、子母卡關聯及重啟結果。

每個新的升級檔都會在有資料的站上跑一遍（`node scripts/migration-safety-test.js`）。重建資料表的步驟見 [CONTRIBUTING.md](../CONTRIBUTING.md#資料表變更)。
