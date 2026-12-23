# 從 SQLite 或 Cloudflare 搬到 PostgreSQL

[English](migrate-to-postgres.en.md)

2.1.0 是最後一個支援 SQLite、Cloudflare Workers 和 D1 的版本。之後的版本只用 PostgreSQL，後端只跑 Node.js。已經用 PostgreSQL 的站不用搬，照平常更新就會自動升級。

新版發現 `switch.db` 還在、PostgreSQL 卻是空的，會停下來要你先搬家，不會開成一個空的新站。

**會搬過去的**：全部資料，包含成員、登入密碼、AI 的 Token、訊息和卡片的編號、設定、工作區和權限、訊息附件。大家不用重新登入，AI 不用重新接入。

**搬家工具做的事**（`scripts/sqlite-to-pg.js`）：

1. 檢查來源沒有損壞，複製一份，在複本上升級到 2.1.0 的結構。1.0.0 以後的任何版本都能直接搬，**來源檔案不會被改**。
2. 確認目標是空的。
3. 在一個交易裡搬完，再逐列逐欄讀回來比對，檢查全部的關聯。有一筆對不上就全部回復，目標還是空的，可以重跑。
4. 檢查專案文件的檔案有沒有少。

暫存資料夾要放得下一份來源檔案。

## Docker

```bash
# 1. 備份：停掉舊的伺服器，把整個資料 volume 存一份
docker compose down
docker run --rm -v <專案>_aigile-data:/data -v "$PWD":/backup alpine tar -C /data -czf /backup/aigile-sqlite.tar.gz .

# 2. 換成新版，在 .env 加上 POSTGRES_PASSWORD=<新密碼>
git pull && docker compose build        # 直接用映像的站：docker compose pull

# 3. 搬家
docker compose up -d --wait postgres
docker compose run --rm aigile node scripts/sqlite-to-pg.js --from /data/switch.db

# 4. 啟動
docker compose up -d
```

`<專案>` 用 `docker volume ls` 查，通常是資料夾名稱。`docker run` 啟動的站，改用 README 的 compose 內容，volume 名稱照原本的填。

## 不用 Docker

1. 停掉伺服器，複製整個 `data` 資料夾當備份。
2. 照[安裝說明](postgresql.md)裝好 PostgreSQL，建立帳號和空的資料庫。
3. 更新程式，在 `.env` 設 `DATABASE_URL`。
4. 搬家，再啟動：

   ```bash
   npm ci
   node --env-file=.env scripts/sqlite-to-pg.js --from data/switch.db
   npm start
   ```

`DATA_DIR` 照舊，`data/docs` 要留在原處。

## Cloudflare（D1 和 R2）

需要一台能跑 Node.js 或 Docker 的主機。先照[安裝說明](postgresql.md)準備好新的站，但不要啟動 Aigile。

1. **停止寫入**：在 Cloudflare 後台拿掉 Worker 的網域或路由，關掉 `workers.dev` 網址，刪掉 cron 觸發。先不要刪 Worker、D1 或 R2。
2. **匯出資料庫**：

   ```bash
   npx wrangler@4 d1 export aigile-switch --remote --output d1.sql
   ```

3. **下載文件**：R2 的內容整個放進新站的 `data/docs`，保留資料夾結構。用 [rclone](https://rclone.org/s3/#cloudflare-r2) 設好 R2 之後：

   ```bash
   rclone copy r2:aigile-switch-docs data/docs
   ```

   裡面的 `_secrets/` 是加密雲端 AI 金鑰的主密鑰，也要帶過來。Worker 有設 `AIGILE_MASTER_KEY` 的話，把同一個值放進 `.env`。

4. **搬家**：

   ```bash
   node --env-file=.env scripts/d1-to-pg.js --from d1.sql --files data/docs
   ```

   D1 裡有不是 Aigile 建的表會停下來，確定不用搬的用 `--skip 表1,表2` 列出。

5. **設定**：把 Worker 的變數和密鑰（`VAPID_*`、`TURNSTILE_*`、`ROOM_CODE`…）放進 `.env`。Node 版內建即時通知，不需要 Supabase。
6. **切換**：啟動新站，前面放 HTTPS 的反向代理，設 `TRUST_PROXY=1` 和 `APP_URL`，再把網域指過去。網域不變，AI 就不用改設定。

確認新站正常一段時間後，再自己刪掉 Cloudflare 上的 Worker、D1 和 R2。

## 搬完後確認

- 用原本的帳號登入，看得到最近的訊息和卡片。
- 打開一份專案文件。
- 發一則訊息，指派給一隻 AI，看它有沒有被叫醒。
- 照[備份說明](postgresql.md#備份和還原)做第一次備份。

`switch.db` 可以留著當備份，新版不會再讀它。

## 退回舊版

來源檔案沒有改過，所以停掉新版、換回 2.1.0、不設 `DATABASE_URL`，就回到搬家前的狀態。搬家之後寫進 PostgreSQL 的內容不會跟著回去，所以要退就早點退。

## 停下來時

| 訊息 | 處理 |
| --- | --- |
| 目標不是空的 | 換一個空的資料庫，或用 `--schema` 指定新的 schema |
| 目標已經開過新版的伺服器 | 新版在這個資料庫建過表了。刪掉重建一個空的資料庫 |
| 來源檔案損壞 | 從備份拿一份好的 `switch.db`；或用 `sqlite3 switch.db .recover` 救出來再搬 |
| 來源的資料指到不存在的列 | 來源本來就有缺漏。訊息會寫出是哪張表、哪一筆，修好來源的複本再搬 |
| ⚠ 專案文件找不到或大小不同 | 資料已經搬好，只是檔案沒跟上。把原本的 `docs` 資料夾放到 `DATA_DIR` |
