// AD 免邀請首登、自行連結、名單複查容量，以及成員批次寫入不得碰到看不見的私人專案。
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-directory-admission-'));
const site = 'http://localhost', localPassword = 'local-fixture-password', companyPassword = 'company-fixture-password';
const guid = n => `03278e6f-3e51-46c6-8e43-${String(n).padStart(12, '0')}`;
const person = (n, login, displayName) => ({ id: guid(n), login, displayName, enabled: true });
const databases = [];
const CROWD = Number(process.env.DIRECTORY_CROWD) || 500; // Windows 每次提交較慢，人數和分鐘數不宜再加

async function openSite(name, admission, people) {
  const db = await openTestDb(path.join(temp, name + '.db'));
  databases.push(db);
  const state = { down: false, lookups: 0 };
  const directory = {
    scope: 'admission-fixture', allowInsecureHttp: true, admission,
    async verify({ login, password }) {
      const hit = people.find(p => p.enabled && [p.login, p.login + '@corp.test', 'CORP\\' + p.login].includes(login));
      return hit && password === companyPassword ? { id: hit.id, displayName: hit.displayName, login: hit.login } : null;
    },
    async lookupByLogin(login) { return people.find(p => p.login === login) || null; },
    async lookupById(id) {
      state.lookups++;
      if (state.down) throw new Error('fixture outage');
      return people.find(p => p.id === id) || null;
    },
  };
  const app = createApp({ db, config: { directory, rateLimitPerMin: '1000000', authFailLimit: 1000 } });
  async function call(token, route, method = 'GET', body, status = 200) {
    const res = await app(new Request(site + route, {
      method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), site);
    const result = await res.json();
    assert.equal(res.status, status, `${method} ${route} ${JSON.stringify(result)}`);
    return result;
  }
  const company = (username, status = 200, password = companyPassword) => call(null, '/api/auth/directory', 'POST', { username, password }, status);
  async function local(name, username) {
    const joined = await call(null, '/api/join', 'POST', { name }, 201);
    await call(joined.token, '/api/me/password', 'PUT', { username, newPassword: localPassword });
    const { token } = await call(null, '/api/auth/password', 'POST', { username, password: localPassword });
    await call(token, '/api/auth/reauth', 'POST', { password: localPassword });
    return { token, id: joined.participant.participantId };
  }
  return { db, app, call, company, local, state };
}

try {
  { // 預設仍要邀請；auto 但還沒有管理員時也不放行
    const closed = await openSite('invite', undefined, [person(1, 'alice', 'Alice Chen')]);
    await closed.local('Root', 'root');
    assert.equal((await closed.company('alice', 403)).error.code, 'DIRECTORY_INVITE_REQUIRED');
    assert.equal((await closed.call(null, '/api/health')).directoryAutoJoin, undefined);
    const empty = await openSite('empty', 'auto', [person(1, 'alice', 'Alice Chen')]);
    await empty.company('alice', 403);
    assert.equal(await empty.db.get("SELECT 1 FROM participants WHERE kind = 'human'"), null);
  }

  const people = [person(1, 'alice', 'Alice Chen'), person(2, 'alice2', 'Alice Chen'), person(3, 'wang', '王 小明'),
    person(4, 'odd', '所有人'), person(5, 'taken', 'Taken Person'), person(6, 'racer', 'Racer')];
  const { db, call, company, local } = await openSite('auto', 'auto', people);
  const root = await local('Root', 'root');
  assert.equal((await call(null, '/api/health')).directoryAutoJoin, true);
  const first = await company('alice');
  assert.equal(first.participant.name, 'Alice-Chen');
  const me = await call(first.token, '/api/me');
  assert.deepEqual([me.projects, me.isAdmin], [[], undefined]);
  await call(first.token, '/api/projects', 'POST', { name: 'NotAllowed' }, 403);
  for (const spelling of ['alice', 'alice@corp.test', 'CORP\\alice']) {
    assert.equal((await company(spelling)).participant.participantId, first.participant.participantId, '不同登入寫法是同一人');
  }
  assert.equal((await company('alice2')).participant.name, 'Alice-Chen-2');
  assert.equal((await company('wang')).participant.name, '王-小明');
  assert.equal((await company('odd')).participant.name, 'odd');
  await company('alice', 400, 'wrong-password');
  await company('nobody', 400);
  const raced = await Promise.all(Array.from({ length: 8 }, () => company('racer')));
  assert.equal(new Set(raced.map(r => r.participant.participantId)).size, 1, '同時首登只建立一人');
  assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM participants WHERE LOWER(name) IN ('racer', 'racer-2')")).n), 1);
  assert.equal((await call(root.token, '/api/audit-log?action=directory.admit')).items.length, 5);

  // 平台停用的人不能靠首登回來
  await call(root.token, `/api/participants/${first.participant.participantId}/disable`, 'POST', {});
  await company('alice', 400);

  // 同名本機帳號：不合併、不重複建立；本人兩邊都驗過後可以自行連結
  const taken = await local('TakenLocal', 'taken');
  assert.equal((await company('taken@corp.test', 409)).error.code, 'DIRECTORY_LINK_REQUIRED');
  const linkPath = '/api/me/directory-identity', credentials = { username: 'taken', password: companyPassword };
  assert.deepEqual(await call(taken.token, linkPath), { enabled: true, linked: false });
  await call(taken.token, linkPath, 'POST', { ...credentials, password: 'wrong' }, 400);
  await call(taken.token, linkPath, 'POST', { username: 'wang', password: companyPassword }, 409);
  await call(taken.token, linkPath, 'POST', credentials);
  assert.equal((await call(taken.token, linkPath)).linked, true);
  assert.equal((await company('taken')).participant.participantId, taken.id);
  const stale = await local('NoReauth', 'noreauth');
  await db.run('UPDATE devices SET reauth_at = 0 WHERE participant_id = ?', stale.id);
  assert.equal((await call(stale.token, linkPath, 'POST', credentials, 403)).error.code, 'REAUTH_REQUIRED');

  // 私人專案：只帶別的專案的負責人不能用批次寫入加入，也不能在存其他變更時誤清看不見的資格
  const owner = await local('Owner', 'owner'), lead = await local('Lead', 'lead');
  await call(root.token, `/api/participants/${owner.id}/workspace-role`, 'PUT', { role: 'admin' });
  const secret = (await call(owner.token, '/api/projects', 'POST', { name: 'Secret', visibility: 'private' }, 201)).id;
  const open = (await call(owner.token, '/api/projects', 'POST', { name: 'Open' }, 201)).id;
  await call(owner.token, `/api/projects/${open}/members`, 'POST', { participantIds: [lead.id], role: 'admin' }, 201);
  await call(owner.token, `/api/projects/${secret}/members`, 'POST', { participantIds: [taken.id], role: 'admin' }, 201);
  const matrix = change => ['/api/members/matrix', 'PUT', { changes: [change] }];
  await call(lead.token, ...matrix({ id: lead.id, projects: [open, secret] }), 403);
  await call(lead.token, ...matrix({ id: stale.id, readOnlyIn: [secret] }), 404);
  await call(lead.token, ...matrix({ id: stale.id, projectRoles: { [secret]: 'QA' } }), 404);
  await call(lead.token, ...matrix({ id: taken.id, projects: [open] }));
  const secretMembers = async () => (await call(owner.token, `/api/projects/${secret}/members`)).members;
  assert.equal((await secretMembers()).find(m => m.participantId === taken.id)?.role, 'admin', '看不見的資格原樣保留');
  await call(lead.token, `/api/projects/${secret}`, 'PATCH', { name: 'Leak' }, 404);
  // 不屬於它的工作區管理員有完整權限，包括邀請，但不會變成成員
  assert.equal((await call(root.token, `/api/projects/${secret}/members`)).canManage, true);
  await call(root.token, '/api/invites', 'POST', { name: 'Guest', projects: [secret] }, 201);
  assert.ok(!(await secretMembers()).some(m => m.participantId === root.id));

  // 超過舊版上限（375 人）時，每個人都要在 15 分鐘的確認期限內輪到；目錄全斷時不逐人等逾時
  const crowd = Array.from({ length: CROWD }, (_, i) => person(1000 + i, 'u' + i, 'User ' + i));
  const big = await openSite('big', 'auto', crowd);
  await big.local('Root', 'root');
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    await big.db.batch(crowd.map((p, i) => ['INSERT INTO directory_identities (scope, directory_id, participant_id, display_name, confirmed_at) VALUES (?,?,?,?,?)',
      ['admission-fixture', p.id, 'crowd_' + i, p.displayName, now]]));
    let oldest = 0;
    for (let minute = 0; minute < 16; minute++) {
      now += 60_000;
      await big.app.refreshDirectory();
      oldest = Math.max(oldest, now - Number((await big.db.get('SELECT MIN(confirmed_at) AS at FROM directory_identities')).at));
    }
    assert.ok(oldest < 7 * 60_000, `最舊的確認時間 ${oldest / 60_000} 分鐘`);
    big.state.down = true;
    big.state.lookups = 0;
    now += 60_000;
    await big.app.refreshDirectory();
    assert.ok(big.state.lookups < 10, `目錄中斷仍查了 ${big.state.lookups} 次`);
    console.log(`directory-admission-test: ${CROWD} identities, oldest confirmation ${oldest / 60_000} min`);
  } finally { Date.now = realNow; }
  console.log('directory-admission-test: auto admission, linking, private membership and refresh capacity passed');
} finally {
  for (const db of databases) await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
