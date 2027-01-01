// 驗收測試：Docker 與 docker compose 一行啟動、發佈映像、CI（檔案內容檢查；測試不跑 Docker、不連 GitHub）
// 實際 build 與啟動在開發時驗過：docker compose up 後 admin 登入、非 root、資料在 volume、重啟資料還在、ADMIN_PASSWORD、健康檢查
// 1. Dockerfile：Node 26 官方映像、非 root 執行、資料在 /data volume、啟動 server.js、有健康檢查；只裝執行要用的套件（npm ci 照 package-lock）
// 2. docker-compose.yml：3000 埠、volume、內附 PostgreSQL 18、環境變數有設才帶。實際安裝和升級由 scripts/ci/docker.mjs 用真的 Docker 跑
// 3. .dockerignore 排除 data、.aigile、node_modules、密鑰檔
// 4. README 的快速開始是 Docker，本機第二
// 5. 打 v* 標籤自動建 amd64／arm64 映像推到 ghcr.io，標版本號與 latest；README 中英文都有「不用 clone 直接用映像」（docker run 與 compose，資料掛 volume）
// 6. CI 在 ubuntu、windows 跑全部測試（Node 24 和 26），最低版本另外跑，檢查 checkout 是 LF、找得到瀏覽器
// 用法：node scripts/docker-files-test.js
import fs from 'node:fs';
import assert from 'node:assert';

const read = f => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
try {
  const df = read('Dockerfile');
  assert.match(df, /^FROM node:26(-alpine|-slim)?\s*$/m, 'Node 26 官方映像');
  assert.match(df, /^USER node\s*$/m, '非 root 執行');
  assert.ok(df.indexOf('USER node') > df.indexOf('chown node:node /data'), '先把 /data 給 node 使用者再切換');
  assert.match(df, /DATA_DIR=\/data/, '資料放 /data');
  assert.match(df, /VOLUME \["\/data"\]/, '/data 是 volume');
  assert.match(df, /EXPOSE 3000/);
  assert.match(df, /HEALTHCHECK[\s\S]*\/api\/health/, '健康檢查');
  assert.match(df, /CMD \["node", "server\.js"\]/);
  // 照 package-lock 固定版本裝，不裝開發用的；先複製 package*.json 再 npm ci（改程式不用重裝）
  // 兩段式：第一段裝開發套件建置網頁，執行映像（最後一段）只裝執行要用的
  const stages = df.split(/^(?=FROM )/m).filter(s => s.startsWith('FROM '));
  assert.equal(stages.length, 2, '兩段式建置');
  assert.match(stages[0], /AS web[\s\S]*npm ci[\s\S]*npm run web:build/, '第一段建置網頁');
  assert.match(stages[0], /^COPY src\/messages\/questions\.ts src\/messages\/legacy-git-approval\.ts src\/messages\/\s*$/m, '網頁建置帶共用解析');
  assert.match(stages[1], /COPY --from=web \/app\/dist \.\/dist/, '執行映像帶建置好的網頁');
  const installs = stages[1].split(/\r?\n/).filter(l => !l.trim().startsWith('#') && /npm (install|ci)/.test(l));
  assert.equal(installs.length, 1, '執行映像只有一行安裝');
  assert.match(installs[0], /npm ci --omit=dev/, '用 npm ci 照 package-lock 裝，不裝開發用的');
  assert.ok(stages[1].indexOf('COPY package.json package-lock.json') < stages[1].indexOf('npm ci'), '先複製 package*.json 再安裝');
  const pkg = JSON.parse(read('package.json'));
  // 執行一定要的套件要少而且有理由（CONTRIBUTING「相依套件」），版本固定；要加就連這裡一起改。npm start 會自動安裝（runtime-deps-test 驗）
  assert.deepEqual(Object.keys(pkg.dependencies), ['drizzle-orm', 'hono', 'pg', 'zod'], '必要套件只有 drizzle-orm、hono、pg、zod');
  assert.equal(pkg.devDependencies['drizzle-kit'], pkg.dependencies['drizzle-orm'], 'drizzle-kit 和 drizzle-orm 同一版');
  for (const [name, version] of Object.entries(pkg.dependencies)) {
    assert.match(version, /^\d+\.\d+\.\d+(-rc\.\d+)?$/, `${name} 版本固定`);
    assert.equal(JSON.parse(read('package-lock.json')).packages[`node_modules/${name}`].version, version, `${name} 與鎖檔版本相同`);
  }
  assert.equal(pkg.optionalDependencies.unpdf, '1.9.1', 'PDF 抽字套件版本固定');
  assert.deepEqual(Object.keys(pkg.optionalDependencies || {}).sort(), ['ldapts', 'unpdf'], '選用套件涵蓋公司目錄與 PDF');
  assert.equal(JSON.parse(read('package-lock.json')).packages['node_modules/ldapts'].version, pkg.optionalDependencies.ldapts, '目錄套件與鎖檔版本相同');
  const dc = read('docker-compose.yml');
  assert.match(dc, /"\$\{HOST_PORT:-3000\}:3000"/, '3000 埠（可換）');
  assert.match(dc, /aigile-data:\/data/, '資料放 volume');
  assert.match(dc, /^volumes:\s*\n\s+aigile-data:/m, '宣告 volume');
  for (const v of ['ADMIN_PASSWORD', 'ROOM_CODE', 'OPEN_JOIN', 'UPDATE_CHECK', 'DATABASE_SCHEMA']) assert.match(dc, new RegExp(`^\\s+- ${v}\\s*$`, 'm'), `${v} 有設才帶進容器`);
  assert.ok(!dc.split(/\r?\n/).some(l => !l.trim().startsWith('#') && /ADMIN_PASSWORD\s*[:=]\s*\S/.test(l)), 'compose 裡不寫死密碼');

  assert.match(dc, /image: postgres:18-alpine[\s\S]*aigile-pg:\/var\/lib\/postgresql$/m, '內附 PostgreSQL 18，資料放 volume');
  assert.match(dc, /condition: service_healthy/, '等資料庫健康才啟動');
  assert.equal(dc.match(/^\s+ports:/gm).length, 1, '只有伺服器的埠對外開');
  assert.match(dc, /請在 \.env 設 POSTGRES_PASSWORD/, '沒設資料庫密碼就停下來說明');
  assert.match(read('docker-compose.postgres.yml'), /image: postgres:17-alpine\s+volumes: !override\s+- aigile-pg:\/var\/lib\/postgresql\/data/, '原本的 17 站照原本的指令繼續用');

  const di = read('.dockerignore').split(/\r?\n/).map(l => l.trim());
  for (const x of ['data/', '.aigile/', 'node_modules/', '.git/', '.env', '.dev.vars']) assert.ok(di.includes(x), '.dockerignore 排除 ' + x);
  // 測試、說明圖不進映像；伺服器執行時讀的 scripts／docs 檔、README 寫的管理工具要留下
  for (const x of ['scripts/*', 'docs/*', '.github/']) assert.ok(di.includes(x), '.dockerignore 排除 ' + x);
  const server = read('server-main.js');
  const needed = new Set([
    ...[...(read('server.js') + server).matchAll(/(?:from|import) '\.\/(scripts\/[^']+)'/g)].map(m => m[1]),
    ...[...server.matchAll(/path\.join\(ROOT, 'docs', '([^']+)'\)/g)].map(m => 'docs/' + m[1]),
    ...[...server.matchAll(/path\.join\(ROOT, '(docs\/[^']+)'\)/g)].map(m => m[1]),
    'scripts/ad-check.js', // README 教的 npm run ad:check
    'scripts/admin-rescue.js', // README 教的管理員救援
  ]);
  assert.ok(needed.size >= 6, '找得到伺服器要讀的檔：' + [...needed]);
  for (const f of needed) {
    assert.ok(fs.existsSync(new URL('../' + f, import.meta.url)), f + ' 存在');
    assert.ok(di.includes('!' + f), `.dockerignore 留下執行要用的 ${f}`);
  }
  for (const f of di.filter(l => l.startsWith('!'))) assert.ok(fs.existsSync(new URL('../' + f.slice(1), import.meta.url)), `.dockerignore 留下的 ${f.slice(1)} 要存在`);
  assert.ok(!/no npm dependencies/.test(read('.github/workflows/release.yml')), 'release.yml 不再寫「映像沒有 npm 相依」');

  const readme = read('README.md');
  assert.match(readme, /## 快速開始（Docker）[\s\S]*docker compose up -d[\s\S]*## 本機啟動/, 'README：Docker 第一、本機第二');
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
  assert.ok(rel.indexOf('scripts/ci/docker.mjs') > 0 && rel.indexOf('scripts/ci/docker.mjs') < rel.indexOf('push: true'), '發佈：推之前先啟動檢查健康');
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
  assert.match(ci, /runs-on: \$\{\{ matrix\.os \}\}/, 'CI：照 matrix 跑');
  assert.match(ci, /fail-fast: false/, 'CI：一個平台失敗其他照跑');
  assert.match(ci, /postgres: \[17, 18\]/, 'CI：最新和最舊支援的 PostgreSQL');
  assert.match(ci, /node-version: \$\{\{ matrix\.postgres == 17 && 24 \|\| 26 \}\}/, 'CI：Node 24 和 26 都跑全部測試');
  const [oldest] = pkg.engines.node.match(/\d+\.\d+/);
  assert.match(ci, new RegExp(`oldest-node:[\\s\\S]*?node-version: ${oldest}\\.0\\n`), 'CI：package.json 寫的最低版本');
  // 伺服器不再支援 22；只有啟動器（裝在每個人自己的電腦）還要能用
  assert.equal(ci.match(/node-version: 22/g)?.length, 1); assert.match(ci, /node-version: 22\.0\.0\n\s+- name: Load the launcher on Node 22/);
  assert.match(ci, /git ls-files --eol[\s\S]*w\/crlf/, 'CI：檢查 checkout 是 LF');
  assert.match(ci, /findBrowser/, 'CI：找不到瀏覽器就失敗，不默默略過畫面測試');
  assert.match(ci, /npm test/);
  assert.match(ci, /needs: \[suite, upgrades, oldest-node, native-windows\]\n\s+if: always\(\)[\s\S]*check: \[test \(ubuntu-latest\), test \(windows-latest\), test-postgres\]/, 'CI：main 必要檢查要等每一份都通過');
  assert.match(ci, /scripts\/ci\/docker\.mjs/, 'CI：用真的 Docker 跑安裝和升級');
  console.log('docker-files-test：全部通過');
} catch (e) {
  console.error('docker-files-test 失敗：', e.message);
  process.exitCode = 1;
}
