# 資料庫：安裝、備份、升級

[English](postgresql.en.md)

Aigile 的資料存在 PostgreSQL。成員、訊息、卡片、設定、訊息附件和專案文件都在資料庫裡。只有**自動產生的主密鑰**在 `DATA_DIR/docs/_secrets`，它用來加密模型金鑰這類資料，所以不放進資料庫，要另外備份。

3.0 以前，專案文件存在 `DATA_DIR/docs`。升級後會自動搬進資料庫，原本的檔案留著；日誌寫「已把 … 份專案文件從磁碟搬進資料庫」就是搬完了。在文件區刪掉文件時，留著的那一份也會一起刪。

- 版本：17 以上，新安裝用 18。CI 在 17 和 18 上測試。
- 舊站要先用 2.1.1 啟動一次，再換成 3.0。更早的資料庫會被拒絕，不會被動到。
- 需要 UTF-8 的資料庫和 ICU（官方映像、Windows 官方版本和常見的雲端服務都有）。
- 連線只看 `DATABASE_URL`。資料庫在 Docker、Windows 服務或雲端，用法都一樣。
- 第一次啟動自動建表，之後的升級也在啟動時自動套用。失敗會整個回復、印出原因並停止。
- 一個資料庫可以開好幾個 Aigile 伺服器，做法見[好幾台伺服器](#好幾台伺服器)。
- 資料庫放在同一台電腦或同一個機房。寫入是一個接一個做的，每次連線多 5 毫秒，20 個人同時發訊息時每則要等將近 2 秒。


## Docker（內附資料庫）

在 `.env` 設 `POSTGRES_PASSWORD` 和 `ADMIN_PASSWORD`，再：

```bash
docker compose up -d
```

資料庫在 volume `aigile-pg`，文件在 `aigile-data`。資料庫的埠不對外開。

## Windows（不用 Docker）

不用安裝程式，也不用連網。從 [EDB 下載頁](https://www.enterprisedb.com/download-postgresql-binaries)抓 Windows x86-64 的 zip，解壓縮到 `C:\pgsql`。程式和資料分開放，以後換版本只換程式。

用 PowerShell 建立資料庫。`-W` 會問 `postgres` 這個管理帳號的密碼：

```powershell
C:\pgsql\bin\initdb.exe -D C:\aigile-pgdata -U postgres -W -E UTF8 --locale=C -A scram-sha-256
```

**啟動**，二選一：

- 需要時才開：

  ```powershell
  C:\pgsql\bin\pg_ctl.exe -D C:\aigile-pgdata -l C:\aigile-pgdata\server.log start
  ```

- 註冊成 Windows 服務，開機自動啟動（用系統管理員身分執行）：

  ```powershell
  icacls C:\aigile-pgdata /grant "NT AUTHORITY\NetworkService:(OI)(CI)F" /T
  C:\pgsql\bin\pg_ctl.exe register -N aigile-postgresql -D C:\aigile-pgdata -U "NT AUTHORITY\NetworkService"
  Start-Service aigile-postgresql
  ```

給 Aigile 一個專用帳號，不要用 `postgres`：

```powershell
C:\pgsql\bin\psql.exe -h localhost -U postgres -c "CREATE ROLE aigile LOGIN PASSWORD '換成你的密碼'"
C:\pgsql\bin\psql.exe -h localhost -U postgres -c "CREATE DATABASE aigile OWNER aigile TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'"
```

在 Aigile 的資料夾把 `.env.example` 複製成 `.env`，填好再 `npm start`：

```ini
DATABASE_URL=postgres://aigile:換成你的密碼@localhost:5432/aigile
ADMIN_PASSWORD=換成你的密碼
```

PostgreSQL 預設只聽這台電腦，不用另外設防火牆。

## Linux、macOS（不用 Docker）

用系統的套件安裝 PostgreSQL，再建帳號和資料庫，`.env` 跟上面一樣：

```bash
sudo -u postgres psql -c "CREATE ROLE aigile LOGIN PASSWORD '換成你的密碼'"
sudo -u postgres psql -c "CREATE DATABASE aigile OWNER aigile TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'"
```

macOS 用 Homebrew 時拿掉 `sudo -u postgres`，改成 `psql postgres -c …`。

## 自己的資料庫或雲端服務

一般的 PostgreSQL 都可以，例如 Amazon RDS、Google Cloud SQL、Azure、Supabase、Neon。`.env` 設好 `DATABASE_URL`，Docker 用：

```bash
docker compose -f docker-compose.yml -f docker-compose.external.yml up -d
```

- **帳號**要是資料庫的擁有者，或在那個 schema 有建立物件的權限。
- **加密連線**：網址加 `?sslmode=verify-full`。服務用自己的憑證時，再加 `&sslrootcert=<CA 檔路徑>`。
- **連線池**：要用直連，或 session 模式。transaction 模式的連線池（PgBouncer、Supabase 的 6543 埠、Neon 的 `-pooler` 網址）會讓伺服器鎖失效。
- **跟別的程式共用**：設 `DATABASE_SCHEMA=aigile`，表都放在這個 schema，沒有會自動建。
- `PG_POOL_MAX`：最多同時幾條連線，預設 20。伺服器另外用一條。
- 伺服器和資料庫放近一點。一個請求會查十幾次資料庫，每次多 10 毫秒就會慢 0.1 到 0.2 秒。

## 備份和還原

備份資料庫，另外留一份主密鑰。`pg_dump` 可以在伺服器開著時跑。文件多的站用 `--compress=zstd`，比預設的壓縮快好幾倍。

Docker：

```bash
docker compose exec -T postgres pg_dump -U aigile -Fc --compress=zstd aigile > aigile.dump
docker compose exec -T aigile tar -C /data -cf - docs > aigile-docs.tar   # 主密鑰；自己設 AIGILE_MASTER_KEY 的不用
```

還原到一個空的站（新的 volume）：

```bash
docker compose up -d --wait postgres
docker compose exec -T postgres pg_restore -U aigile -d aigile --no-owner --exit-on-error < aigile.dump
docker compose run --rm -T --no-deps aigile tar -C /data -xf - < aigile-docs.tar
docker compose up -d
```

Windows 的 PowerShell 會弄壞用 `<`、`>` 傳的二進位檔，請直接給檔名：

```powershell
C:\pgsql\bin\pg_dump.exe -h localhost -U aigile -Fc -f C:\backup\aigile.dump aigile
C:\pgsql\bin\pg_restore.exe -h localhost -U aigile -d aigile --no-owner --exit-on-error C:\backup\aigile.dump
```

再複製 `data\docs` 資料夾（主密鑰在裡面）。還原後的程式版本要等於或新於備份時的版本。

管理頁的「下載備份」是另一種：搬到另一個站用的 JSON，不含登入資料。平常備份用上面的方法。

## 好幾台伺服器

都連到同一個資料庫，前面放一個負載平衡。權限、即時通知、排程會自己配合，專案文件在資料庫裡，不用共用資料夾。

- **每一台都要設同一個 `AIGILE_MASTER_KEY`**。原本只有一台、沒設過的，用 `DATA_DIR/docs/_secrets/model-master-key` 的內容。漏設或設錯的那台會說明原因並停止。
- 從 3.0 升級時，先只開原本那一台，等文件搬完再開其他台。
- 升級版本時，先停掉全部的伺服器。
- 登入和請求次數的限制是每台各自算。鎖住帳號的次數是一起算的。

## PostgreSQL 換大版本（例如 17 到 18）

小版本（18.6 到 18.7）換程式或映像就好。大版本的資料格式不同，要匯出再匯入。

**原本用 `docker-compose.postgres.yml` 的站**資料是 17。照原本的指令可以繼續用；沒設過 `POSTGRES_PASSWORD` 的，在 `.env` 填 `aigile`。不加那個檔案就啟動時，18 會拒絕開 17 的資料並停止，資料不受影響。要升到 18：

```bash
# 1. 停掉伺服器，只留資料庫，匯出
docker compose down
docker compose -f docker-compose.yml -f docker-compose.postgres.yml up -d --wait postgres
docker compose -f docker-compose.yml -f docker-compose.postgres.yml exec -T postgres pg_dump -U aigile -Fc aigile > aigile-17.dump
docker compose -f docker-compose.yml -f docker-compose.postgres.yml down

# 2. 把 17 的資料搬到另一個 volume 留著（專案名稱用 docker volume ls 查）
docker volume create <專案>_aigile-pg17
docker run --rm -v <專案>_aigile-pg:/from -v <專案>_aigile-pg17:/to postgres:17-alpine sh -c 'cp -a /from/. /to/ && find /from -mindepth 1 -delete'

# 3. 用 18 建新的，匯入，啟動
docker compose up -d --wait postgres
docker compose exec -T postgres pg_restore -U aigile -d aigile --no-owner --exit-on-error < aigile-17.dump
docker compose up -d
```

確認都正常之後，再刪掉 `aigile-pg17`。

Windows 和 Linux：用舊版的 `pg_dump` 匯出，新版 `initdb` 到另一個資料夾，再用新版的 `pg_restore` 匯入。舊的資料夾先留著。

## 出問題時

| 訊息 | 處理 |
| --- | --- |
| 要設 DATABASE_URL | `.env` 沒有設，或不是用 `npm start` 啟動 |
| 連不上 Postgres | 資料庫沒開、主機或埠不對。伺服器不會改用別的資料庫 |
| password authentication failed | 帳號或密碼不對。密碼有特殊字元時，網址裡要做 URL 編碼。Docker 的密碼只在第一次建立資料庫時生效，之後改 `.env` 不會改資料庫 |
| 請先用 2.1.1 啟動一次 | 資料庫是更早的版本建的。用 2.1.1 啟動，等它升級完，再換成這一版 |
| PostgreSQL 16 太舊 | 照上面「PostgreSQL 換大版本」升級資料庫 |
| 資料庫已經套過這版程式沒有的升級 | 用舊程式開了新的資料庫。換回新版程式，或還原升級前的備份 |
| 另一個伺服器正在獨占這個資料庫 | 有別的 Aigile 用 `PROJECT_CLAIM_WRITES=1` 開著，見[次工作區](claim-activation.md) |
| permission denied for schema public | 帳號不是資料庫的擁有者。用上面的 `CREATE DATABASE … OWNER aigile` |
