# 次工作區部署啟用

`WORKSPACE_SELECTION=1` 開放成員選取已加入的其他工作區。`PROJECT_CLAIM_WRITES=1` 另外要求啟用寫入與專案網址、代號保留。啟用兩項才可建立次工作區並寫入。預設工作區的日常操作沿用原本入口。

- **Node／SQLite** 可在本機磁碟或本機 Docker volume 啟用。伺服器先取得資料庫獨占鎖，確認其他程序已關閉，再核對全站的專案網址、現用代號和歷史代號。發生鎖衝突或識別碼衝突時，啟動會停止。SQLite 獨占期間，需要直接開檔的維運工具須在伺服器關閉後執行。
- **PostgreSQL** 用一條專用連線握著獨占鎖，直到伺服器結束。還有別的伺服器在用同一個資料庫時，啟動會停止；獨占期間，其他伺服器也開不起來。鎖的連線中斷時，次工作區的寫入立刻回 503 `CLAIMS_REACTIVATION_REQUIRED`，重新拿到鎖並核對後自動恢復。
  - `DATABASE_URL` 要用直連或 session 模式。transaction 模式的連線池（例如 PgBouncer）會讓這種鎖失效。
  - 2.1.0 以前的伺服器不握鎖，偵測不到。升級時先關掉舊的再啟動新的。
- **Workers／D1** 可開放選取及讀取其他工作區。`GET /api/health` 會以 `workspaceWrites.claimActivation: "refused"` 回報無法證明舊版本已排空。

還原清除舊啟用記錄，次工作區的寫入會回 503 `CLAIMS_REACTIVATION_REQUIRED`。若還原中途須重啟，以關閉 `PROJECT_CLAIM_WRITES` 的設定啟動，繼續完成還原，再重啟核對並啟用。備份檔不包含主機啟用記錄、救援範圍或物件儲存的暫存位置。
