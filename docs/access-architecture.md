# 成員與權限：現況與目標架構

狀態：第一到第三階段已實作（分支 `feat/access-architecture`），隨 v2.1.0-rc.1 發布。AD 群組對應還沒開始。
第 1、2 節描述的是改版前的 v2.0.17（`de9c441`），以實測為準。

## 1. 三個問題的現況

### AD 啟用後，所有人都能直接登入嗎？

不能。AD 密碼正確但未受邀的人會收到 403 `DIRECTORY_INVITE_REQUIRED`。他必須先收到公司邀請，或由平台管理員把既有帳號連結到公司身分。

第一階段加入 `AD_ADMISSION=auto`：AD 驗證通過就建立帳號，不用邀請，也不用另設帳密。

### 平台、工作區、專案怎麼區分？

| 層級 | 角色 | 存放位置 | 升降級 |
| --- | --- | --- | --- |
| 平台 | `admin`／`none` | `participants.platform_role` | 平台管理員，要再驗證身分 |
| 預設工作區 | `admin`／`member` | `participants.is_admin`、`workspace_removed_at` | 該區管理員或平台管理員 |
| 其他工作區 | `admin`／`member`／`removed` | `workspace_members.role` | 只有該區管理員 |
| 專案成員 | 有／無 | `participants.projects`（逗號字串） | 工作區管理員、專案負責人 |
| 專案管理、唯讀 | 負責人、唯讀 | `app_settings` 的兩份全站 JSON | 同上 |

建站時的預設管理員同時是平台管理員和預設工作區管理員。兩者是不同欄位，可以分開授予。系統不允許降級最後一位管理員。

### 管理員預設能存取並管理下層嗎？

| 操作者 | 對象 | 看得到 | 讀內容 | 管理 |
| --- | --- | --- | --- | --- |
| 平台管理員 | 預設工作區 | 是 | 依專案資格 | 是 |
| 平台管理員 | 未加入的其他工作區 | 否，404 | 否 | 否 |
| 工作區管理員 | 未加入的一般專案 | 是 | 否，要先把自己加入 | 是 |
| 工作區管理員 | 未加入的私人專案 | 否，404 | 否 | 否 |

平台管理員不會自動管理所有工作區。預設工作區是例外，因為它的權限檢查多認了平台管理員。

## 2. 實測發現的缺陷

| # | 缺陷 | 證據 | 狀態 |
| --- | --- | --- | --- |
| 1 | Postgres 上並發授權會遺失，API 仍回成功 | 6 筆同時：60 筆丟或錯 51～53 筆（3 次）；2 筆同時：60 筆丟 30 筆。SQLite 為 0 | 單一伺服器已修：會寫入的請求輪流執行（`src/write-turns.js`），`concurrent-writes-test` 遺失 0 筆。兩個伺服器共用一個資料庫時仍會發生，延後 |
| 2 | 多實例時撤權會延遲 | Postgres、兩個實例：改成唯讀後，另一個實例仍接受寫入約 9.7 秒（快取 10 秒） | 未修，延後 |
| 3 | AD 複查每分鐘 25 人，確認 15 分鐘過期，上限 375 人 | 模擬 500 人有 125 人被誤登出，1,500 人有 1,125 人 | 已修，1,500 人最舊 4 分鐘；本機 LDAPS 每秒約 130 次查詢 |
| 4 | 不屬於私人專案的管理員，正常頁面回 404，卻能經 `/api/members/matrix` 把自己加入私人專案並讀訊息 | 實測讀到內容；同一專案的正常路由回 404 | 已修：規則改為管理員本來就有權限；沒有權限的人仍被擋 |
| 4b | 同一種管理員也能發邀請，讓新帳號以專案管理員身分進入私人專案並讀訊息 | 實測，新舊兩種邀請格式都可行 | 同上 |
| 5 | 主要工作區不是預設工作區的人，無法升為平台管理員 | 404 | 已修 |
| 6 | 其他工作區的管理員能列出全平台的人並直接加入，沒有稽核紀錄 | 實測 | 已加稽核；仍可列出同事，才能把人加進來 |
| 7 | 工作區管理員能把建立該區的平台管理員降為一般成員，之後平台管理員無法收回 | 實測，自行恢復得到 403 | 已修，平台管理員的權限不受工作區角色影響 |
| 8 | 私人專案的成員都離開後，沒有人能接手 | 實測，原負責人與平台管理員都得到 404 | 已修，上層管理員可以接手 |
| 9 | 專案 ID 填錯時，錯誤訊息列出全站專案 ID，含私人與其他工作區的（`src/cards.js`、`src/core.js`、`src/login.js` 共 8 處） | 邀請路由實測，其餘讀程式碼。改為只列自己看得到的 | 已修 |
| 10 | 平台管理員以一般成員身分加入其他工作區時，介面顯示可管理專案，操作卻回 403 | 隨機差異測試發現，再以 API 實測 | 已修，介面改為與實際一致 |
| 11 | 從成員矩陣或單人設定把人移出專案時，他的 AI 沒有一起移出，仍讀得到訊息 | 並行比對發現，再以 API 實測。從專案頁移出則正常 | 已修，三條路徑都有回歸測試 |

第 1、2 項的根因相同：授權事實散在五種格式，寫入時整份覆蓋，讀取時各自快取。逐一補丁無法根治。

## 3. 目標架構

### 原則

1. **身分、准入、授權分開。** AD 證明你是誰，准入規則決定你能不能進來，授權決定你能做什麼。
2. **上層包含下層。** 平台管理員能做工作區管理員的所有事，工作區管理員能做專案管理員的所有事。
3. **每筆授權是一列資料，並記錄來源。** AD 群組移除時，只收回 AD 給的授權，不動手動給的。
4. **AI 不繼承管理權。** AI 只能用自己被加入的專案，而且不超過所屬人類的直接資格。管理員的 AI 若能讀全站，一則惡意訊息就可能讓它外洩所有專案。
5. **預設拒絕，而且能解釋。** 每個決定都能回答「因為哪一筆授權」。

### 資料模型

```sql
CREATE TABLE access_grants (
  subject_id    TEXT NOT NULL,   -- 人類或 AI
  resource_type TEXT NOT NULL,   -- platform | workspace | project
  resource_id   TEXT NOT NULL,
  source        TEXT NOT NULL,   -- manual | invite | directory:<群組 GUID> | elevation:<id>
  role          TEXT NOT NULL,
  granted_by    TEXT,
  granted_at    TEXT NOT NULL,
  expires_at    BIGINT,
  PRIMARY KEY (subject_id, resource_type, resource_id, source)
);
```

同一資源有多個來源時，取最高的角色。職稱（PO、QA）是顯示資訊，不放在這裡，也不影響權限。

壓測：6 筆同時寫入，共 60 筆，SQLite 與 Postgres 都沒有遺失。4.2 萬筆授權時，單次檢查的延遲是 SQLite p50 0.014 ms、p99 0.078 ms，本機 Postgres p50 0.96 ms、p99 2.8 ms。每次請求直接讀即可，不需要 10 秒快取。跨網路的資料庫要另加往返時間。

### 角色與能力

這是 owner 在 2026-12-22 提出的方向：

| 能力 | 平台管理員 | 工作區管理員 | 專案管理員 | 成員 | 唯讀 |
| --- | --- | --- | --- | --- | --- |
| 平台設定、帳號停用、建立工作區 | ✓ | | | | |
| 列出所有工作區、任免其管理員 | ✓ | | | | |
| 工作區設定、成員、邀請 | ✓ | ✓ | | | |
| 看到並管理區內所有專案，含私人專案 | ✓ | ✓ | | | |
| 專案成員、審核加入申請、專案設定 | ✓ | ✓ | ✓ | | |
| 讀寫專案內容 | ✓ | ✓ | ✓ | ✓ | 只能讀 |

配套規則（owner 於 2026-12-22 確認）：

1. **有權限不等於已參與。** 管理員不會自動出現在成員名單、`@所有人`、流程指派或通知裡。要參與就把自己加入；加入後就是成員，有沒有設專案角色都一樣，會列在名單、算進人數，也會收到 `@所有人`。
2. **私人專案只對一般成員隱藏。** 一般成員看不到，也不能申請加入。有權限的管理員不受限，進入時不另外留紀錄。建立時和專案頁標明「工作區與平台管理員可以存取」。
3. **私訊不在範圍內。** 維持只有當事人看得到。
4. **管理員的 AI 不繼承管理權**（原則 4）。

實作方式：發出請求的人若有管理權，`projectsOf(me)` 回傳他能存取的全部專案。成員表裡的人只算實際加入的專案，所以名單、提及、指派和通知不會多出管理員。要「我加入的」用 `projectsOf.joined(me)`。寫入交易裡一律用 `workspaceAdminSql` 重查管理權。

沒指定專案的訊息與卡片清單只列已加入的專案。網頁打開沒加入的專案時，用 `X-Aigile-Also` 標頭把這一個加進清單；沒有權限的人帶了也無效。

### 其他產品怎麼做

| 產品 | 上層管理員對下層內容 | 學到的事 |
| --- | --- | --- |
| [GitHub](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization) | 組織擁有者對每個儲存庫都有管理權 | 公司擁有的工作內容，由上往下繼承是常見做法 |
| [GitLab](https://docs.gitlab.com/user/permissions/) | 管理員擁有全部權限；群組角色往下繼承，取最高的角色 | 繼承規則要單純，成員頁標出權限來源 |
| [GitLab Admin Mode](https://gitlab.com/gitlab-org/gitlab/-/merge_requests/151722) | 可設定成要再次驗證才取得管理權 | 可作為日後的選項 |
| [Grafana](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/ldap/) | 伺服器管理員管理所有組織和使用者 | 平台與組織管理員是兩個不同角色 |
| [Mattermost](https://docs.mattermost.com/end-user-guide/collaborate/learn-about-roles) | 團隊管理員能加入並管理不在其中的私人頻道 | 對話型產品也有採用繼承的 |
| [Slack](https://slack.com/help/articles/360052445454-Manage-permissions-for-channel-management-tools) | 可管理私人頻道，但管理工具看不到訊息 | 對話比程式碼敏感，私訊要排除 |
| [GitHub Enterprise Server](https://docs.github.com/en/enterprise-server@3.21/admin/managing-accounts-and-repositories/managing-users-in-your-enterprise/impersonating-a-user) | 模擬使用者要填理由、限一小時、通知當事人 | 高風險操作要留下紀錄並通知 |

第一版曾建議管理員讀內容前要先限時提權。改採繼承的理由：這是公司自架、內容屬於公司的系統，與 GitHub、GitLab 的情境相同，而且現行規則已經造成無人能接手的私人專案（缺陷 8）。代價是管理員帳號被盜時影響全站，所以管理員人數要少，並使用公司登入。

### 為什麼不用 OpenFGA、SpiceDB 或 Cedar？

[OpenFGA](https://openfga.dev/docs/fga) 是獨立的開源授權服務，源自 Google Zanzibar 的設計，屬於 CNCF 孵化專案。應用程式把「誰和哪個資源有什麼關係」寫進去，再用 HTTP 或 gRPC 問它能不能做某件事。

- 每個部署都要多維運一個服務，它停擺時整站都無法判斷權限。
- 層級固定為三層，不需要任意深度的關係圖。
- 授權和內容在同一個資料庫，就能在同一筆交易裡檢查。[Zanzibar](https://www.usenix.org/conference/atc19/presentation/pang) 需要額外的一致性權杖，正是因為兩者分開存放。

借用的是方法：[Cedar](https://dl.acm.org/doi/10.1145/3663529.3663854) 用差異測試與性質測試比對模型與實作，找出 21 個錯誤；[Figma](https://www.figma.com/blog/how-we-rolled-out-our-own-permissions-dsl-at-figma/) 把規則和資料讀取分開。

重新考慮的條件：需要巢狀資料夾、跨系統共用授權，或客戶自訂政策。

### AD 群組對應

`directory_group_grants(group_guid, resource_type, resource_id, role)` 把群組對應到工作區或專案。登入時和定期複查時同步，只增減 `source = directory:<GUID>` 的列。

- 用群組 GUID，不用名稱，改名不會失效。
- 目錄查詢失敗時維持現狀。[GitLab](https://docs.gitlab.com/administration/auth/ldap/ldap_synchronization/) 的文件提到，LDAP 觸及速率限制時會移除使用者的群組資格，這裡要避免。
- 單次同步若會收回超過 20% 的授權，先暫停並通知平台管理員。
- 平台管理員不開放由 AD 群組授予，避免 AD 管理者自動取得平台控制權。

## 4. 分階段

| 階段 | 內容 | 通過條件 |
| --- | --- | --- |
| 1（已完成） | AD 免邀請首登、自行連結公司帳號、複查容量、私人專案繞過 | 當時的 SQLite 與 Postgres 測試、真實伺服器與瀏覽器首登 |
| 2（已完成，預設關閉） | `access_grants`、單一判斷函式、新舊並行比對 | 測試差異為 0；**線上流量還沒跑過** |
| 3（已完成） | 上層包含下層；修缺陷 5～9 | 每個能力都有允許與拒絕測試，含 AI、私訊與收回權限 |
| 4 | AD 群組對應 | 在真實 AD 驗證巢狀群組、移出群組、目錄中斷 |
| 延後 | 寫入改為直接寫授權列，移除舊欄位、JSON 與快取 | 缺陷 1、2 的重現腳本結果為 0 |

一個資料庫只支援一個伺服器。缺陷 1、2 現在只在多實例時發生，所以改寫入方式延後，先做上層包含下層。

### 第二階段怎麼用

設 `ACCESS_SHADOW=1` 後重新啟動。每人每 5 秒最多比對一次，結果只記錄，不改變任何權限。比對失敗也不會讓請求失敗。平台管理員用 `GET /api/platform/access-shadow` 看結果：

- `policy`：程式的判斷和授權列算出來的不同，應該一直是 0。
- `projection`：授權列沒跟上舊資料，已自動修回。多實例時會有少量，因為別的實例寫入後，這個實例要到比對時才知道。
- `staleLegacy`：舊快取過期，也就是缺陷 2 在線上發生的次數。

`src/access/access-policy.ts` 是規則，`src/access/access-grants.ts` 是投影，`src/access/access-shadow.ts` 是比對。寫入方式還沒改，所以多實例時缺陷 1 仍然存在。

## 5. 尚未驗證

- 微軟 Active Directory。已用 Samba 4.17 網域控制站驗證巢狀群組篩選、改名、移出群組與停用撤權，但程式用 `{GUID}` 驗證密碼，Samba 不接受這個格式，測試時暫時換成 `<GUID=…>`。[微軟規格](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-adts/6a5891b8-928e-4b75-a4a5-0e3b77eaca52)列出 `{GUID}` 為有效格式。上線前用 `npm run ad:check -- --auth` 確認。
- 線上站的實際規模、資料庫種類和實例數，這會影響缺陷 1、2 的急迫性。
