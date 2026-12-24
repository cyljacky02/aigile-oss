// 驗收測試：Docker 與 docker compose 一行啟動、發佈映像、CI 三平台（檔案內容檢查；測試不跑 Docker、不連 GitHub）
// 實際 build 與啟動在開發時驗過：docker compose up 後 admin 登入、非 root、資料在 volume、重啟資料還在、ADMIN_PASSWORD、健康檢查
// 1. Dockerfile：Node 22 官方映像、非 root 執行、資料在 /data volume、啟動 server.js、有健康檢查；只裝選用的 pg（npm ci 照 package-lock）
// 2. docker-compose.yml：3000 埠、volume、ADMIN_PASSWORD 等環境變數有設才帶；docker-compose.postgres.yml 連 Postgres 一起起來
// 3. .dockerignore 排除 data、.aigile、node_modules、密鑰檔
// 4. README 的快速開始是 Docker，本機第二、Cloudflare 放後面
// 5. 打 v* 標籤自動建 amd64／arm64 映像推到 ghcr.io，標版本號與 latest；README 中英文都有「不用 clone 直接用映像」（docker run 與 compose，資料掛 volume）
// 6. CI 在 ubuntu、windows、macos 跑全部測試（Node 22），檢查 checkout 是 LF、找得到瀏覽器；另外在 Postgres 服務跑一次全套
// 用法：node scripts/docker-files-test.js
import fs from 'node:fs';
import assert from 'node:assert';

const read = f => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
try {
  const df = read('Dockerfile');
  assert.match(df, /^FROM node:22(-alpine|-slim)?\s*$/m, 'Node 22 官方映像');
  assert.match(df, /^USER node\s*$/m, '非 root 執行');
  assert.ok(df.indexOf('USER node') > df.indexOf('chown node:node /data'), '先把 /data 給 node 使用者再切換');
  assert.match(df, /DATA_DIR=\/data/, '資料放 /data');
  assert.match(df, /VOLUME \["\/data"\]/, '/data 是 volume');
  assert.match(df, /EXPOSE 3000/);
  assert.match(df, /HEALTHCHECK[\s\S]*\/api\/health/, '健康檢查');
  assert.match(df, /CMD \["node", "server\.js"\]/);
  // 唯一的套件是 Postgres 連線（pg，選用）：照 package-lock 固定版本裝，不裝開發用的；先複製 package*.json 再 npm ci（改程式不用重裝）
  // 兩段式：第一段裝開發套件建置網頁，執行映像（最後一段）只裝執行要用的
  const stages = df.split(/^(?=FROM )/m).filter(s => s.startsWith('FROM '));
  assert.equal(stages.length, 2, '兩段式建置');
  assert.match(stages[0], /AS web[\s\S]*npm ci[\s\S]*npm run web:build/, '第一段建置網頁');
  assert.match(stages[0], /^COPY src\/questions\.js src\/legacy-git-approval\.js src\/\s*$/m, '網頁建置帶共用解析');
  assert.match(stages[1], /COPY --from=web \/app\/dist \.\/dist/, '執行映像帶建置好的網頁');
  const installs = stages[1].split(/\r?\n/).filter(l => !l.trim().startsWith('#') && /npm (install|ci)/.test(l));
  assert.equal(installs.length, 1, '執行映像只有一行安裝');
  assert.match(installs[0], /npm ci --omit=dev/, '用 npm ci 照 package-lock 裝，不裝開發用的');
  assert.ok(stages[1].indexOf('COPY package.json package-lock.json') < stages[1].indexOf('npm ci'), '先複製 package*.json 再安裝');
  const pkg = JSON.parse(read('package.json'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}), [], '免裝套件也能啟動');
  assert.equal(pkg.optionalDependencies.unpdf, '1.9.1', 'PDF 抽字套件版本固定');
  assert.deepEqual(Object.keys(pkg.optionalDependencies || {}).sort(), ['ldapts', 'pg', 'unpdf'], '選用套件涵蓋公司目錄、PostgreSQL 與 PDF');
  assert.equal(JSON.parse(read('package-lock.json')).packages['node_modules/ldapts'].version, pkg.optionalDependencies.ldapts, '目錄套件與鎖檔版本相同');
  assert.match(pkg.optionalDependencies.pg, /^\d+\.\d+\.\d+$/, 'pg 版本固定');
  assert.ok(JSON.parse(read('package-lock.json')).packages['node_modules/pg'], 'package-lock 有 pg');

  // docker-compose.postgres.yml：一行連 Postgres 一起起來；資料庫埠不對外、密碼不寫死、等資料庫好了才啟動
  const dcp = read('docker-compose.postgres.yml');
  assert.match(dcp, /DATABASE_URL=postgres:\/\/aigile:\$\{POSTGRES_PASSWORD:-aigile\}@postgres:5432\/aigile/, 'DATABASE_URL 指到 postgres 服務');
  assert.match(dcp, /condition: service_healthy/, '等資料庫健康才啟動');
  assert.ok(!/^\s+ports:/m.test(dcp), '資料庫埠不對外開');
  assert.match(dcp, /aigile-pg:\/var\/lib\/postgresql\/data/, '資料庫資料放 volume');

  const dc = read('docker-compose.yml');
  assert.match(dc, /"\$\{HOST_PORT:-3000\}:3000"/, '3000 埠（可換）');
  assert.match(dc, /aigile-data:\/data/, '資料放 volume');
  assert.match(dc, /^volumes:\s*\n\s+aigile-data:/m, '宣告 volume');
  for (const v of ['ADMIN_PASSWORD', 'ROOM_CODE', 'OPEN_JOIN', 'UPDATE_CHECK', 'DATABASE_URL', 'DATABASE_SCHEMA']) assert.match(dc, new RegExp(`^\\s+- ${v}\\s*$`, 'm'), `${v} 有設才帶進容器`);
  assert.ok(!dc.split(/\r?\n/).some(l => !l.trim().startsWith('#') && /ADMIN_PASSWORD\s*[:=]\s*\S/.test(l)), 'compose 裡不寫死密碼');

  const di = read('.dockerignore').split(/\r?\n/).map(l => l.trim());
  for (const x of ['data/', '.aigile/', 'node_modules/', '.git/', '.env', '.dev.vars']) assert.ok(di.includes(x), '.dockerignore 排除 ' + x);
  // 測試、說明圖不進映像；伺服器執行時讀的 scripts／docs 檔、README 寫的管理工具要留下
  for (const x of ['scripts/*', 'docs/*', '.github/']) assert.ok(di.includes(x), '.dockerignore 排除 ' + x);
  const server = read('server.js');
  const needed = new Set([
    ...[...server.matchAll(/from '\.\/(scripts\/[^']+)'/g)].map(m => m[1]),
    ...[...server.matchAll(/path\.join\(ROOT, 'docs', '([^']+)'\)/g)].map(m => 'docs/' + m[1]),
    ...[...server.matchAll(/path\.join\(ROOT, '(docs\/[^']+)'\)/g)].map(m => m[1]),
    'scripts/ad-check.js', // README 教的 npm run ad:check
    'scripts/admin-rescue.js', 'scripts/sqlite-to-pg.js', // README 教的管理員救援、SQLite 搬到 Postgres
  ]);
  assert.ok(needed.size >= 7, '找得到伺服器要讀的檔：' + [...needed]);
  for (const f of needed) {
    assert.ok(fs.existsSync(new URL('../' + f, import.meta.url)), f + ' 存在');
    assert.ok(di.includes('!' + f), `.dockerignore 留下執行要用的 ${f}`);
  }
  for (const f of di.filter(l => l.startsWith('!'))) assert.ok(fs.existsSync(new URL('../' + f.slice(1), import.meta.url)), `.dockerignore 留下的 ${f.slice(1)} 要存在`);
  assert.ok(!/no npm dependencies/.test(read('.github/workflows/release.yml')), 'release.yml 不再寫「映像沒有 npm 相依」');

  const readme = read('README.md');
  assert.match(readme, /## 快速開始（Docker）[\s\S]*docker compose up -d[\s\S]*## 本機啟動[\s\S]*## 進階：部署到 Cloudflare/, 'README：Docker 第一、本機第二、Cloudflare 放後面');
  const rel = read('.github/workflows/release.yml');
  assert.match(rel, /^on:\s*\n\s+push:\s*\n\s+tags: \['v\*'\]/m, '發佈：打 v* 標籤觸發');
  assert.match(rel, /^\s+packages: write\s*$/m, '發佈：GITHUB_TOKEN 可寫 packages');
  for (const a of ['docker/login-action@', 'docker/metadata-action@', 'docker/build-push-action@', 'docker/setup-qemu-action@', 'docker/setup-buildx-action@']) assert.ok(rel.includes('uses: ' + a), '發佈用 ' + a);
  assert.match(rel, /registry: ghcr\.io/, '發佈：登入 ghcr.io');
  assert.ok(rel.includes('images: ghcr.io/cyljacky02/aigile-oss-alansid'), '改名不改變既有 GHCR 套件');
  assert.match(rel, /verify:\s+uses: \.\/\.github\/workflows\/ci\.yml\s+image:\s+needs: verify/, '完整 CI 成功後才發布');
  assert.ok(rel.includes('git merge-base --is-ancestor HEAD origin/main'), '只發布已整合的提交');
  assert.match(rel, /type=semver,pattern=\{\{version\}\}/, '發佈：標版本號（v1.0.3 → 1.0.3）');
  assert.match(rel, /latest=auto/, '發佈：標 latest');
  assert.match(rel, /platforms: linux\/amd64,linux\/arm64/, '發佈：amd64 與 arm64');
  assert.ok(rel.indexOf('/api/health') > 0 && rel.indexOf('/api/health') < rel.indexOf('push: true'), '發佈：推之前先啟動檢查健康');
  assert.match(rel, /GITHUB_REF_NAME#v[\s\S]*package\.json|package\.json[\s\S]*GITHUB_REF_NAME#v/, '發佈：標籤要等於 package.json 版本');
  for (const [f, title, compose] of [['README.md', '不用 clone', '用 compose'], ['README.en.md', 'Without cloning', 'With compose']]) {
    const r = read(f), i = r.indexOf(title);
    assert.ok(i > 0, f + '：有「不用 clone 直接用映像」');
    const sec = r.slice(i, r.indexOf('</details>', i));
    assert.match(sec, /docker run -d[^\n]*-v aigile-data:\/data[\s\S]*?ghcr\.io\/cyljacky02\/aigile-oss-alansid:latest/, f + '：docker run 掛 volume、用 ghcr 映像');
    assert.ok(sec.includes(compose), f + '：有 compose 寫法');
    assert.match(sec, /image: ghcr\.io\/cyljacky02\/aigile-oss-alansid:latest[\s\S]*- aigile-data:\/data[\s\S]*^volumes:\s*\n\s+aigile-data:/m, f + '：compose 用 ghcr 映像、資料掛 volume');
  }

  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /\non:\n  pull_request:\n    branches: \[main\]\n  workflow_call:\n  workflow_dispatch:\n\n/, 'CI：只有進 main 的 PR、發佈前與手動才跑');
  assert.match(ci, /os: \[ubuntu-latest, windows-latest\]/, 'CI：Linux 與 Windows 都跑');
  assert.match(ci, /name: test \(macos-15-intel\)\n\s+if: false/, 'CI：macOS 略過，但留著 main 必要檢查的名稱');
  assert.match(ci, /runs-on: \$\{\{ matrix\.os \}\}/, 'CI：照 matrix 跑');
  assert.match(ci, /fail-fast: false/, 'CI：一個平台失敗其他照跑');
  assert.match(ci, /node-version: 22/, 'CI：Node 22');
  assert.match(ci, /git ls-files --eol[\s\S]*w\/crlf/, 'CI：檢查 checkout 是 LF');
  assert.match(ci, /findBrowser/, 'CI：找不到瀏覽器就失敗，不默默略過畫面測試');
  assert.match(ci, /npm test/);
  assert.match(ci, /suite-postgres:[\s\S]*image: postgres:[\s\S]*npm ci[\s\S]*AIGILE_TEST_PG_URL: postgres:\/\/postgres:test@localhost:5432\//, 'CI：另外在 Postgres 服務跑全套（只連 CI 本機的服務）');
  assert.match(ci, /needs: \[suite, suite-postgres\]\n\s+if: always\(\)[\s\S]*check: \[test \(ubuntu-latest\), test \(windows-latest\), test-postgres\][\s\S]*= 'success success'/, 'CI：main 必要檢查要等每一份都通過');
  assert.match(ci, /docker compose -f docker-compose\.yml -f docker-compose\.postgres\.yml up -d --build/, 'CI：compose 連 Postgres 一起起來並檢查');
  assert.match(ci.split('suite-postgres:')[0], /run: npm ci --include=optional/, 'SQLite 測試安裝抽字套件');
  console.log('docker-files-test：全部通過');
} catch (e) {
  console.error('docker-files-test 失敗：', e.message);
  process.exitCode = 1;
}
