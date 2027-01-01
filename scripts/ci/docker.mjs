// 用真的 Docker 走一遍每一種安裝和升級（CI 的 docker 工作；本機也能跑）。照 docs/postgresql.md 的指令。
//   node scripts/ci/docker.mjs            全部
//   node scripts/ci/docker.mjs external     只跑名稱含這些字的；--no-build：用現成的 aigile-switch:local 映像
// 用自己的 compose 專案名稱和埠，不碰其他容器和 volume。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url)), port = process.env.HOST_PORT || '3917', base = `http://127.0.0.1:${port}`;
const PROJECT = 'aigile-ci', RELEASED = 'ghcr.io/cyljacky02/aigile-oss-alansid:2.1.1';
const PG17 = ['-f', 'docker-compose.yml', '-f', 'docker-compose.postgres.yml'], EXTERNAL = ['-f', 'docker-compose.yml', '-f', 'docker-compose.external.yml'];
const env = { ...process.env, COMPOSE_PROJECT_NAME: PROJECT, HOST_PORT: port, POSTGRES_PASSWORD: 'p@ss/w:rd#1', ADMIN_PASSWORD: 'ci-check-pass' };
delete env.DATABASE_URL;

function run(args, { extra = {}, fails = false, input, encoding = 'utf8' } = {}) {
  const r = spawnSync('docker', args, { cwd: root, env: { ...env, ...extra }, input, encoding, maxBuffer: 1e9 });
  if (!fails && r.status !== 0) throw new Error(`docker ${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
  return { ok: r.status === 0, out: r.stdout, all: `${r.stdout}${r.stderr}` };
}
const compose = (args, options) => run(['compose', ...args], options);
const until = async (what, check, seconds = 90) => {
  for (const end = Date.now() + seconds * 1000; ;) {
    if (await check().catch(() => false)) return;
    if (Date.now() > end) throw new Error(`等太久：${what}\n${compose(['logs', '--tail', '40'], { fails: true }).all}`);
    await new Promise(done => setTimeout(done, 500));
  }
};
const healthy = () => until('伺服器健康', async () => (await fetch(base + '/api/health')).ok);
async function api(token, url, method = 'GET', body) {
  const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
const login = async (username, password) => {
  const { status, body } = await api(null, '/api/auth/password', 'POST', { username, password });
  assert.equal(status, 200, `${username} 登入：${JSON.stringify(body)}`);
  return body.token;
};
const owner = { username: 'site-owner', password: 'changed-password-1' };

/** 第一次登入、改帳密、建專案、發訊息、上傳文件；之後用 check 確認都還在 */
async function fill() {
  const first = await login('admin', env.ADMIN_PASSWORD);
  assert.ok((await api(first, '/api/me/password', 'PUT', { username: owner.username, currentPassword: env.ADMIN_PASSWORD, newPassword: owner.password, passwordAgain: owner.password })).status < 300);
  const token = await login(owner.username, owner.password);
  const project = (await api(token, '/api/projects', 'POST', { name: '搬家專案' })).body;
  assert.ok(project.id, JSON.stringify(project));
  assert.equal((await api(token, '/api/messages', 'POST', { requestId: 'before', project: project.id, text: '之前的訊息' })).status, 201);
  const uploaded = await fetch(`${base}/api/projects/${project.id}/docs?name=plan.txt`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '文件內容' });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  return { project: project.id, doc: (await uploaded.json()).doc.docId };
}
async function check({ project, doc }) {
  const token = await login(owner.username, owner.password);
  assert.ok((await api(token, `/api/messages?project=${project}&limit=50`)).body.items.some(m => m.text === '之前的訊息'), '訊息還在');
  const file = await fetch(`${base}/api/projects/${project}/docs/${doc}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(await file.text(), '文件內容', '文件還在');
  assert.equal((await api(token, '/api/messages', 'POST', { requestId: 'after-' + Date.now(), project, text: '之後的訊息' })).status, 201, '可以繼續寫');
}
const query = sql => compose(['exec', '-T', 'postgres', 'psql', '-U', 'aigile', '-d', 'aigile', '-tAc', sql]).out.trim();
const reset = () => {
  run(['rm', '-f', 'aigile-ci-old', 'aigile-ci-pg'], { fails: true });
  compose(['down', '-v', '--remove-orphans'], { fails: true });
  for (const name of ['aigile-data', 'aigile-pg', 'aigile-pg17']) run(['volume', 'rm', `${PROJECT}_${name}`], { fails: true }); // 不是 compose 建的 volume，down -v 不會刪
};
const released = args => run(['run', '-d', '--name', 'aigile-ci-old', '-p', `${port}:3000`, '-v', `${PROJECT}_aigile-data:/data`, '-e', 'ADMIN_PASSWORD', ...args, RELEASED]);
const retire = () => { run(['stop', '-t', '20', 'aigile-ci-old']); run(['rm', 'aigile-ci-old']); };

const scenarios = {
  async 'missing password'() {
    const r = compose(['up', '-d'], { fails: true, extra: { POSTGRES_PASSWORD: '' } });
    assert.ok(!r.ok && /POSTGRES_PASSWORD/.test(r.all), '沒設密碼要停下來說明');
  },
  async 'new installation, restart, backup and restore'() {
    compose(['up', '-d']);
    await healthy();
    const site = await fill();
    assert.match(query('SHOW server_version'), /^18\./);
    assert.doesNotMatch(compose(['port', 'postgres', '5432'], { fails: true }).out, /:[1-9]\d*\s*$/, '資料庫的埠不對外開');
    // 資料庫重開：伺服器不用重開就恢復
    compose(['restart', 'postgres']);
    await healthy();
    await until('資料庫重開後能寫', async () => { await check(site); return true; });
    // 備份：資料庫加文件資料夾。整個刪掉再還原
    const dump = compose(['exec', '-T', 'postgres', 'pg_dump', '-U', 'aigile', '-Fc', '--compress=zstd', 'aigile'], { encoding: 'buffer' }).out;
    const files = compose(['exec', '-T', 'aigile', 'tar', '-C', '/data', '-cf', '-', 'docs'], { encoding: 'buffer' }).out;
    compose(['down', '-v']);
    compose(['up', '-d', '--wait', 'postgres']);
    compose(['exec', '-T', 'postgres', 'pg_restore', '-U', 'aigile', '-d', 'aigile', '--no-owner', '--exit-on-error'], { input: dump });
    compose(['run', '--rm', '-T', '--no-deps', 'aigile', 'tar', '-C', '/data', '-xf', '-'], { input: files });
    compose(['up', '-d']);
    await healthy();
    await check(site);
  },
  async 'postgresql 17 site from 2.1.1'() {
    const old = { extra: { POSTGRES_PASSWORD: 'aigile' } }; // 2.1.1 的預設密碼
    compose([...PG17, 'up', '-d', '--wait', 'postgres'], old);
    released(['--network', `${PROJECT}_default`, '-e', 'DATABASE_URL=postgres://aigile:aigile@postgres:5432/aigile']);
    await healthy();
    const site = await fill();
    retire();
    // 照原本的指令升級程式，資料庫留在 17
    compose([...PG17, 'up', '-d'], old);
    await healthy();
    assert.match(query('SHOW server_version'), /^17\./);
    await check(site);
    // 直接換成 18：資料庫拒絕啟動，資料不受影響
    compose(['up', '-d'], { ...old, fails: true });
    await until('18 不接受 17 的資料', async () => /there appears to be PostgreSQL data/.test(compose(['logs', 'postgres'], old).all));
    // 文件裡的升級步驟
    compose(['down'], old);
    compose([...PG17, 'up', '-d', '--wait', 'postgres'], old);
    const dump = compose([...PG17, 'exec', '-T', 'postgres', 'pg_dump', '-U', 'aigile', '-Fc', 'aigile'], { ...old, encoding: 'buffer' }).out;
    compose([...PG17, 'down'], old);
    run(['volume', 'create', `${PROJECT}_aigile-pg17`]);
    run(['run', '--rm', '-v', `${PROJECT}_aigile-pg:/from`, '-v', `${PROJECT}_aigile-pg17:/to`, 'postgres:17-alpine', 'sh', '-c', 'cp -a /from/. /to/ && find /from -mindepth 1 -delete']);
    compose(['up', '-d', '--wait', 'postgres'], old);
    compose(['exec', '-T', 'postgres', 'pg_restore', '-U', 'aigile', '-d', 'aigile', '--no-owner', '--exit-on-error'], { ...old, input: dump });
    compose(['up', '-d'], old);
    await healthy();
    assert.match(query('SHOW server_version'), /^18\./);
    await check(site);
  },
  async 'too old postgresql'() {
    run(['run', '-d', '--name', 'aigile-ci-pg', '-e', 'POSTGRES_PASSWORD=own', '-e', 'POSTGRES_USER=team', '-e', 'POSTGRES_DB=shared', 'postgres:16-alpine']);
    const external = { extra: { POSTGRES_PASSWORD: '', DATABASE_URL: 'postgres://team:own@aigile-ci-pg:5432/shared' } };
    await until('外部資料庫', async () => run(['exec', 'aigile-ci-pg', 'pg_isready', '-h', '127.0.0.1', '-U', 'team'], { fails: true }).ok);
    compose([...EXTERNAL, 'create'], external);
    run(['network', 'connect', `${PROJECT}_default`, 'aigile-ci-pg']);
    compose([...EXTERNAL, 'up', '-d'], external);
    await until('說明 PostgreSQL 太舊', async () => /PostgreSQL 16 太舊/.test(compose([...EXTERNAL, 'logs', 'aigile'], external).all));
    assert.equal(run(['exec', 'aigile-ci-pg', 'psql', '-U', 'team', '-d', 'shared', '-tAc', "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public'"]).out.trim(), '0', '資料庫沒有被動過');
    compose([...EXTERNAL, 'down', '-v'], external);
  },
  async 'external database'() {
    run(['run', '-d', '--name', 'aigile-ci-pg', '-e', 'POSTGRES_PASSWORD=own', '-e', 'POSTGRES_USER=team', '-e', 'POSTGRES_DB=shared', 'postgres:17-alpine']);
    const external = { extra: { POSTGRES_PASSWORD: '', DATABASE_URL: 'postgres://team:own@aigile-ci-pg:5432/shared', DATABASE_SCHEMA: 'aigile' } };
    await until('外部資料庫', async () => run(['exec', 'aigile-ci-pg', 'pg_isready', '-h', '127.0.0.1', '-U', 'team'], { fails: true }).ok);
    compose([...EXTERNAL, 'up', '-d'], external);
    // 資料庫這時候還連不到：伺服器會結束、由 compose 重開，直到連上
    await until('連不上時說明原因', async () => /連不上|ENOTFOUND|EAI_AGAIN/.test(compose([...EXTERNAL, 'logs', 'aigile'], external).all));
    run(['network', 'connect', `${PROJECT}_default`, 'aigile-ci-pg']);
    await healthy();
    await check(await fill());
    assert.equal(compose([...EXTERNAL, 'ps', '--services'], external).out.trim(), 'aigile', '沒有另外開內附的資料庫');
    compose([...EXTERNAL, 'down', '-v'], external);
  },
};

const args = process.argv.slice(2), wanted = args.filter(arg => arg !== '--no-build');
try {
  reset();
  if (!args.includes('--no-build')) compose(['build']);
  for (const [name, work] of Object.entries(scenarios)) {
    if (wanted.length && !wanted.some(word => name.includes(word))) continue;
    const started = Date.now();
    try { await work(); console.log(`✓ ${name}（${((Date.now() - started) / 1000).toFixed(0)} 秒）`); }
    catch (error) { console.error(`✗ ${name}`); throw error; }
    finally { reset(); }
  }
} finally { reset(); }
