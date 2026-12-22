# 成員與權限：現況與目標架構

狀態：第一階段已實作（分支 `feat/access-architecture`），第二階段以後是提案，等 owner 決定。
現況以 v2.0.17（`de9c441`）實測，不是只讀程式碼。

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
| 1 | Postgres 上並發授權會遺失，API 仍回成功 | 6 筆同時：60 筆丟或錯 51～53 筆（3 次）；2 筆同時：60 筆丟 30 筆。SQLite 為 0 | 未修，第二階段根治 |
| 2 | 多實例時撤權會延遲 | Postgres、兩個實例：改成唯讀後，另一個實例仍接受寫入約 9.7 秒（快取 10 秒） | 未修，第二階段根治 |
| 3 | AD 複查每分鐘 25 人，確認 15 分鐘過期，上限 375 人 | 模擬 500 人有 125 人被誤登出，1,500 人有 1,125 人 | 已修，1,500 人最舊 4 分鐘；本機 LDAPS 每秒約 130 次查詢 |
| 4 | 不屬於私人專案的預設工作區管理員，能經 `/api/members/matrix` 把自己加入私人專案並讀訊息 | 實測讀到內容；同一專案的正常路由回 404 | 已修 |
| 4b | 同一種管理員也能發邀請，讓新帳號以專案管理員身分進入私人專案並讀訊息 | 實測，新舊兩種邀請格式都可行 | 已修 |
| 5 | 主要工作區不是預設工作區的人，無法升為平台管理員 | 404 | 未修 |
| 6 | 其他工作區的管理員能列出全平台的人並直接加入，沒有稽核紀錄 | 實測 | 未修 |
| 7 | 工作區管理員能把建立該區的平台管理員降為一般成員，之後平台管理員無法收回 | 實測，自行恢復得到 403 | 未修 |
| 8 | 私人專案的成員都離開後，沒有人能接手 | 實測，原負責人與平台管理員都得到 404 | 未修 |
| 9 | 專案 ID 填錯時，錯誤訊息列出全站專案 ID，含私人與其他工作區的（`src/cards.js`、`src/core.js`、`src/login.js` 共 8 處） | 邀請路由實測，其餘讀程式碼。第 4 項修好後，只有 ID 讀不到內容 | 未修 |

第 1、2 項的根因相同：授權事實散在五種格式，寫入時整份覆蓋，讀取時各自快取。逐一補丁無法根治。

## 3. 目標架構

### 原則

1. **身分、准入、授權分開。** AD 證明你是誰，准入規則決定你能不能進來，授權決定你能做什麼。
2. **治理權不等於內容權。** 管理員能管成員、設定和生命週期，不因此能讀訊息。
3. **每筆授權是一列資料，並記錄來源。** AD 群組移除時，只收回 AD 給的授權，不動手動給的。
4. **AI 的權限不超過所屬人類。** 實際權限是兩者的交集，人類被撤權時 AI 立即失效。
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

| 能力 | 平台管理員 | 工作區管理員 | 專案管理員 | 成員 | 唯讀 |
| --- | --- | --- | --- | --- | --- |
| 平台設定、帳號停用、建立工作區 | ✓ | | | | |
| 列出所有工作區、任免其管理員 | ✓ | | | | |
| 工作區設定、成員、邀請 | 提權 | ✓ | | | |
| 列出區內所有專案（含私人的名稱與負責人） | 提權 | ✓ | | | |
| 任免專案管理員、封存專案 | 提權 | ✓ | ✓ | | |
| 讀專案內容 | 提權 | 提權或加入 | ✓ | ✓ | ✓ |
| 寫專案內容 | 加入 | 加入 | ✓ | ✓ | |

**提權**：填寫理由並再驗證身分，得到限時 60 分鐘的授權。專案管理員會收到通知，過程留下稽核，到期自動失效。

### 為什麼不讓管理員預設看得到全部？

成熟產品的做法不一致：

- [Slack](https://slack.com/help/articles/360052445454-Manage-permissions-for-channel-management-tools)：可管理私人頻道的人，用管理工具看不到訊息和檔案。
- [GitHub Enterprise Server](https://docs.github.com/en/enterprise-server@3.21/admin/managing-accounts-and-repositories/managing-users-in-your-enterprise/impersonating-a-user)：模擬使用者要填理由，限一小時，會稽核並通知當事人。
- [Mattermost](https://docs.mattermost.com/end-user-guide/collaborate/learn-about-roles)：團隊管理員可以加入並管理自己不在其中的私人頻道。
- [Grafana](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/ldap/)：伺服器管理員對所有組織都有管理權。

這裡選前兩者的方向。本產品的內容包含人與 AI 的完整對話，而管理員帳號被盜時，常設的全讀權限會讓損害擴及全站。提權保留了救援能力，代價是多一個步驟。

### 為什麼不用 OpenFGA、SpiceDB 或 Cedar？

- 本產品同時跑在 SQLite、Postgres 和 Cloudflare D1。外部授權服務會讓單機部署多一個必要元件。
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
| 1（已完成） | AD 免邀請首登、自行連結公司帳號、複查容量、私人專案繞過 | SQLite 與 Postgres 測試、真實伺服器與瀏覽器首登 |
| 2 | `access_grants` 與單一判斷函式；新舊並行，只比對不生效 | 隨機差異測試與實際流量的差異為 0，已列出的缺陷除外 |
| 3 | 切換讀取來源，移除舊欄位、JSON 與快取 | 缺陷 1、2 的重現腳本結果為 0 |
| 4 | 平台主控台：列出所有工作區、任免管理員、提權；修缺陷 5～9 | 每個能力都有允許與拒絕測試 |
| 5 | AD 群組對應 | 在真實 AD 驗證巢狀群組、移出群組、目錄中斷 |

第二階段可以隨時停用。第三階段先保留舊欄位雙寫一個版本，才能退回。

## 5. 尚未驗證

- 真實 Active Directory。測試使用本機 LDAPS 替身，巢狀群組篩選 `1.2.840.113556.1.4.1941` 沒有測過。
- Cloudflare D1 上的並發授權。寫法與 Postgres 相同，推測也會遺失。
- 線上站的實際規模、資料庫種類和實例數，這會影響缺陷 1、2 的急迫性。
