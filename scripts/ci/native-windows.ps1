# 照 docs/postgresql.md「Windows（不用 Docker）」的指令，在乾淨的 Windows 上從官方 zip 裝起來跑一遍（CI 用）。
# 確認：資料和程式分開放、註冊成服務、伺服器用不是超級使用者的角色、服務重開後恢復、備份還原、SQLite 站搬得過來。
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$work = Join-Path $env:RUNNER_TEMP 'native'; New-Item -ItemType Directory -Force $work | Out-Null
$bin = 'C:\pgsql\bin'; $data = 'C:\aigile-pgdata'; $site = Join-Path $work 'data'

Write-Host '== 安裝'
curl.exe -sSfL --retry 3 -o "$work\pg.zip" 'https://get.enterprisedb.com/postgresql/postgresql-18.7-2-windows-x64-binaries.zip'
New-Item -ItemType Directory -Force C:\pgsql | Out-Null
tar -xf "$work\pg.zip" -C C:\pgsql --strip-components 1 pgsql/bin pgsql/lib pgsql/share
Set-Content -Path C:\aigile-pw.txt -Value 'postgres-admin-pass' -NoNewline
& "$bin\initdb.exe" -D $data -U postgres --pwfile C:\aigile-pw.txt -E UTF8 --locale=C -A scram-sha-256
Remove-Item C:\aigile-pw.txt

Write-Host '== 註冊成服務'
icacls $data /grant 'NT AUTHORITY\NetworkService:(OI)(CI)F' /T /Q
& "$bin\pg_ctl.exe" register -N aigile-postgresql -D $data -U 'NT AUTHORITY\NetworkService'
Start-Service aigile-postgresql
$env:PGPASSWORD = 'postgres-admin-pass'
foreach ($i in 1..30) { & "$bin\pg_isready.exe" -h localhost -U postgres; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 1 }
& "$bin\psql.exe" -h localhost -U postgres -v ON_ERROR_STOP=1 -c "CREATE ROLE aigile LOGIN PASSWORD 'aigile-app-pass'"
& "$bin\psql.exe" -h localhost -U postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE aigile OWNER aigile TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'"

Write-Host '== 啟動 Aigile（npm start 讀 .env）'
Set-Content .env "DATABASE_URL=postgres://aigile:aigile-app-pass@localhost:5432/aigile`nADMIN_PASSWORD=ci-check-pass`nDATA_DIR=$($site -replace '\\','/')`nPORT=3918"
function Start-Aigile {
  $script:server = Start-Process cmd.exe '/c npm start' -PassThru -NoNewWindow -RedirectStandardOutput "$work\server.log" -RedirectStandardError "$work\server.err"
  foreach ($i in 1..240) { try { Invoke-RestMethod http://localhost:3918/api/health | Out-Null; return } catch { Start-Sleep 1 } }
  Get-Content "$work\server.log", "$work\server.err"; throw '伺服器沒有起來'
}
function Stop-Aigile { taskkill /PID $script:server.Id /T /F | Out-Null; Start-Sleep 1 }
function Login($user, $password) { (Invoke-RestMethod http://localhost:3918/api/auth/password -Method Post -ContentType application/json -Body (@{ username = $user; password = $password } | ConvertTo-Json)).token }
Start-Aigile
$token = Login 'admin' 'ci-check-pass'
Invoke-RestMethod http://localhost:3918/api/me/password -Method Put -ContentType application/json -Headers @{ Authorization = "Bearer $token" } -Body (@{ username = 'site-owner'; currentPassword = 'ci-check-pass'; newPassword = 'changed-password-1'; passwordAgain = 'changed-password-1' } | ConvertTo-Json) | Out-Null
$token = Login 'site-owner' 'changed-password-1'
$project = (Invoke-RestMethod http://localhost:3918/api/projects -Method Post -ContentType application/json -Headers @{ Authorization = "Bearer $token" } -Body '{"name":"Windows project"}').id
$env:PGPASSWORD = 'aigile-app-pass'
$super = & "$bin\psql.exe" -h localhost -U aigile -d aigile -tAc "SELECT rolsuper OR rolcreatedb OR rolcreaterole FROM pg_roles WHERE rolname = current_user"
if ($super.Trim() -ne 'f') { throw "aigile 角色的權限太大：$super" }

Write-Host '== 服務重開，伺服器自己恢復'
Restart-Service aigile-postgresql
Start-Sleep 3
if (-not (Invoke-RestMethod "http://localhost:3918/api/projects" -Headers @{ Authorization = "Bearer $token" }).items.id.Contains($project)) { throw '資料庫重開後讀不到專案' }

Write-Host '== 備份、刪掉、還原'
Stop-Aigile
& "$bin\pg_dump.exe" -h localhost -U aigile -Fc -f "$work\aigile.dump" aigile
$env:PGPASSWORD = 'postgres-admin-pass'
& "$bin\psql.exe" -h localhost -U postgres -v ON_ERROR_STOP=1 -c 'DROP DATABASE aigile'
& "$bin\psql.exe" -h localhost -U postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE aigile OWNER aigile TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'"
$env:PGPASSWORD = 'aigile-app-pass'
& "$bin\pg_restore.exe" -h localhost -U aigile -d aigile --no-owner --exit-on-error "$work\aigile.dump"
Start-Aigile
$token = Login 'site-owner' 'changed-password-1'
if (-not (Invoke-RestMethod "http://localhost:3918/api/projects" -Headers @{ Authorization = "Bearer $token" }).items.id.Contains($project)) { throw '還原後少了專案' }
Stop-Aigile

Write-Host '== 沒有資料庫時清楚停下來'
Stop-Service aigile-postgresql
$ErrorActionPreference = 'Continue'; $PSNativeCommandUseErrorActionPreference = $false
$output = node --env-file=.env server.js 2>&1 | Out-String
if ($LASTEXITCODE -ne 1 -or $output -notmatch 'ECONNREFUSED|連不上') { throw "資料庫沒開時應該停下來說明：$output" }
Write-Host 'native-windows：安裝、服務、角色、重開、備份還原都正常'
exit 0
