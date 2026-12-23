# 後端與非畫面測試對照

來源為證卷開源版 `v1.3.0-rc.4`，提交 `383132c8bf08778a90fc26a3e25b4292db67743d`。以下逐檔記錄 59 支相關的非畫面測試。對照基底是開源驗收候選 `2141370e6e6d242bdf832f653a89efa856af637c`。開源版沿用自己的流程、成員識別碼、工作區選取和遷移架構，因此用可觀察結果對照。

本候選在上述基底整合功能補版 `4b340059` 與純測試補版 `d127c453`。下表保留各測試實際覆蓋的行為，並標出仍待補驗的情境。

## 權限、稽核、設定與目錄

| 證卷版測試（皆以 `-test.js` 結尾） | 開源對照與待驗 |
| --- | --- |
| `access` | `project-governance`、`workspace-admission` 驗工作區與專案角色、私有專案、平台設定與成員管理的角色限制。待完整操作權限矩陣。 |
| `audit-log-migrate` | `migrations` 在 SQLite 與 PostgreSQL 驗稽核前後的資料結構升級、原專案和舊 `pdel:` 紀錄保留，並核對歷史刪除敘錄匯入稽核後的操作者、專案 ID、時間與空白詳細資料。 |
| `audit-log` | `project-governance` 驗權限、工作區隔離、事件類型、操作者、專案、日期、游標與遮蔽原文。待逐一核對其餘管理動作的欄位與單次寫入。 |
| `directory-access` | 新 `directory-lifecycle` 驗目錄確認逾時、目錄暫時不可用、已確認停用後的人類與 AI Token 和兩條既有 SSE 連線撤銷。 |
| `directory-adapter` | 同名測試的 5 組驗本機 LDAPS、StartTLS、CA 與主機名稱、DNS SRV（含本機 UDP）、備援及目錄生命週期查詢。待登入屬性、搜尋篩選、改名及完整帳號撤銷整合。 |
| `directory-cli` | 同名測試的 2 組驗診斷和互動式登入、環境隔離、錯誤遮罩、拒絕從參數收密碼及不建立資料庫。待新格式救援相容性。 |
| `directory-config` | 候選版的同名測試驗新舊環境變數、TLS 預設、SRV 候選、錯誤遮罩。 |
| `directory-https` | 同名測試驗 Node 接收本文前的 HTTPS 檢查、受信任代理及明確的內網 opt-in。 |
| `directory-invite` | `workspace-admission` 驗專用目錄邀請、新的目錄帳號、已綁定目錄帳號加入另一工作區及角色職稱。待獨立核對目錄恢復資格及相關失敗分支。 |
| `directory-ldaps` | 同名測試驗本機 TLS、正誤帳密、目錄啟用狀態、逾時與憑證驗證。 |
| `directory-login` | `project-governance`、`workspace-admission` 驗公司登入、帳號保存與工作區會籍。`directory-lifecycle` 驗目錄暫時不可用回 503，恢復後可以登入。 |
| `directory-migration` | `project-governance` 驗已有帳號連結公司身分，兩種登入依核准的部署方式同時可用。待驗部署模式切換及救援。 |
| `directory-rescue` | `member-admin` 驗保留管理權與接任。待目錄專用救援驗證。 |
| `directory-restore` | `backup` 驗公司登入的操作者可開始和重啟還原、完成後以原身份再登入，其他目錄帳號在匯入中被拒絕。 |
| `project-statuses-migrate` | `migrations` 在 SQLite、PostgreSQL 驗升級後原卡固定狀態保留且新增 `status_id` 預設為空。候選版以固定狀態決定舊卡顯示欄位。 |
| `project-statuses-pg-race` | `project-governance` 併發刪欄、移卡後核對卡片指向存在的同類欄位。另用獨立 PostgreSQL 連線固定寫入順序，分別驗證已有卡片時拒絕刪欄、欄位已刪時拒絕移入。 |
| `project-statuses` | `project-governance` 驗角色、欄名與類別、重複欄名、錯誤順序、最後必留欄、新增、改名、排序及刪欄移卡。 |
| `reauth` | `project-governance`、`member-admin`、`workspace-admission` 驗管理員任免、停用、舊交接 API、裝置綁定、錯誤密碼、逾時失效與公司登入。 |

## 建案申請

| 證卷版測試（皆以 `project-creation-request-` 開頭，基本測試為 `project-creation-request-test.js`） | 開源對照與待驗 |
| --- | --- |
| `account-review-test.js` | `workspace-admission` 驗同帳號切換、審核人降級與次工作區隔離。待舊版審核人欄位與稽核歸屬。 |
| `approve-pg-race-test.js` | `workspace-admission` 以獨立 PostgreSQL 連線持有工作區列鎖，等兩個核准請求都進入寫入批次再放行。兩者指向同一專案，較晚的請求回原結果，稽核只寫一筆。 |
| `cancel-test.js` | `workspace-admission` 驗切走政策後清空待審並保留已取消狀態。待成員離開、停用與個別通知。 |
| `doc-test.js` | 已補 `docs/api-reference.md` 的端點、欄位上限、游標與即時事件。待按程式路由清單自動核對錯誤代碼。 |
| `guards-test.js` | 待核對部署順序與啟用時的保護。自架啟動目前先套遷移。 |
| `pg-race-test.js` | `workspace-admission` 驗證建案政策關閉、成員移出或停用先提交時，等候列鎖的核准會回滾，無建案及核准稽核。 |
| `race-test.js` | `workspace-admission` 驗重複核准；`project-governance` 驗申請識別碼重用。待其餘交錯案例。 |
| `restore-test.js` | `backup` 驗無效列不匯入、還原後保留有效申請，取消缺工作區、政策已變更和已無會籍的申請，並核對稽核數量。待停用帳號及收尾故障重試的個別場景。 |
| `review-test.js` | `workspace-admission` 驗審核範圍、權限、游標與待審總數；`project-governance` 驗核准建案。待核准前的代號衝突欄位與拒絕通知。 |
| `project-creation-request-test.js` | `project-governance`、`workspace-admission` 驗送出、查看、撤回、審核以及兩區隔離。待政策與帳號角色的全組合。 |

## 工作區

| 證卷版測試（皆以 `workspace-` 開頭、`-test.js` 結尾） | 開源對照與待驗 |
| --- | --- |
| `admin` | `project-governance`、`workspace-admission` 驗主區與次區管理員任免、審核權變動。待任免顯示與安全條件全組合。 |
| `ai-polling` | 次區已支援限定範圍的 SSE，`workspace-content` 驗事件隔離。待即時通道不可用時的實際 watcher 輪詢。 |
| `ais` | `workspace-content` 驗在次區建立 AI、AI 所屬工作區、工作記憶與重接隔離。待停用與設備的所有組合。 |
| `b-gate-acceptance` | `workspace-deployment` 驗 SQLite 獨占鎖、PostgreSQL 啟動拒絕、沒啟用寫入時唯讀准入與啟用憑據在寫入前失效。 |
| `background-restore` | `backup` 驗還原中跳過全站排程、拒絕其他帳號讀取中間狀態、拒絕落到舊還原回合的文件物件。 |
| `board` | `project-governance`、`workspace-content` 驗跨區卡片、通知和欄位。待跨區建議、搜尋及團隊狀態同一測試。 |
| `content` | `workspace-content` 驗通知、訊息附件、技能、工作記憶、決策、SSE、專案文件、文件搜尋、錯區文件讀取及工作區文件用量。另驗上傳和刪除交錯時不重複計入用量。待檢查殘缺關聯。 |
| `content-write` | `workspace-content` 驗附件、技能、專案文件及知識庫寫入，`workspace-admission` 驗保存設定。待各區回復。 |
| `context` | `workspace-content`、`workspace-admission` 驗工作區選取、AI 固定所屬區與移出後拒絕讀取。待正式啟用前後與交錯請求。 |
| `governance-scope` | `project-governance`、`workspace-admission` 驗建案申請、工作區政策和次區隔離。待跨區模板、加入審核與稽核的完整讀取範圍。 |
| `governance-write` | `workspace-admission` 驗次區政策與申請寫入。待範本、加入申請及審核的次區準入。 |
| `invite` | `workspace-admission`、`invite-ttl` 驗邀請的專案角色、職稱、效期、一次性與重新加入。待工作區的自行加入政策。 |
| `lifecycle` | `workspace-admission` 驗建立工作區、成員選區、管理員升降、跨區停用與各區最後一位管理員保護。 |
| `live-scope` | `workspace-content`、`workspace-admission` 驗 SSE、通知、計數、建案待審在工作區間隔離。待交錯和跨專案頻道全組合。 |
| `me-account` | `workspace-admission` 驗既有帳號登入後跨工作區選取。待不同工作區的帳號安全通知與管理介面。 |
| `me-settings` | `workspace-admission` 驗 `/api/me` 選區、實際附件時限與政策隔離。待完整設定寫入准入。 |
| `member-only` | `workspace-admission` 驗移出後無法再讀工作區。待逐一核對專案成員端點拒絕已移出或停用對象。 |
| `members` | `workspace-admission`、`workspace-content` 驗角色、邀請、名冊、成員移出與 AI 選區。待一次驗齊成員與 AI 的跨區寫入端點。 |
| `project-delete` | `project-governance`、`project-delete` 驗平台預設與工作區覆寫、訊息與專案復原、0 天立即清除、到期排程、文件內容清除與跨工作區稽核隔離。另驗次工作區清空訊息前管理權一旦撤銷，訊息及稽核皆無變更。 |
| `project-isolation` | `workspace-content`、`project-governance` 驗跨區卡片、附件、訊息與申請。待同時對多區專案及欄位操作。 |
| `project-read` | `project-governance`、`workspace-content` 驗私有專案和選中工作區。待請求交錯、撤銷成員與專案活動清單。 |
| `project-write` | `project-governance`、`workspace-admission` 驗建案與設定。待次區改名、代號、網址、程式庫、私訊及封存之完整矩陣。 |
| `scope` | `workspace-content`、`workspace-admission` 驗不同選區的 API 邊界。待原檔其餘路由逐一比對。 |
| `second-invite` | `workspace-admission` 驗既有帳號、目錄、新工作區、重名建議、不同工作區邀請不可列出與一次性驗證。待次區重設登入及寫入准入邊界。 |
| `second-members` | `workspace-admission` 驗次區角色升降、名冊、移出、自行離開和其他工作區照常可用。待跨帳號變更的其餘組合。 |
| `second-pending-requests` | `workspace-admission` 驗離開取消目前工作區的申請，保留同帳號其他工作區的申請。待加入專案申請及其他成員的逐一對照。 |
| `settings-atomic` | `workspace-admission` 在取消申請寫入故障時確認政策與待審申請一起回滾，重試後一起生效。工作區名稱及註冊開關由其他端點管理。 |
| `settings` | `workspace-admission`、`file-ttl` 驗平台預設、覆寫、清除、舊檔保留到期時間。待其餘工作區設定。 |
| `skills-kb-scope` | `workspace-content` 驗技能、文件與知識搜尋隔離。網頁可用 `workspaceUsedBytes` 顯示選中工作區的用量，`usedBytes` 與 `limitBytes` 仍用於全站共享容量。 |
| `write-authority` | `workspace-admission` 驗管理員任免與申請審核權限，寫入時再核對邀請及建案權限。待其餘交易的權限撤銷測項。 |
| `write-guards` | `workspace-content` 驗 AI 無法指定別區，`workspace-admission` 驗成員移出後的讀寫限制。待與部署啟用保護聯合驗收。 |
