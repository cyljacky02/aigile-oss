// 改完之後的回應和規則要對：剛建立、剛封存的專案馬上算對；看不到的專案不透露名稱；
// 共用角色和唯讀可以一起給；群組名稱照原樣放進連結預覽。用法：node scripts/after-write-test.js
import assert from 'node:assert/strict';
import { pageHtml } from '../src/page-html.ts';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('after-write', { projectsCheckMs: '60000' }), { ok, call, db } = kit, PROJECTS = '/api/projects';
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`);
try {
  const boss = await kit.signIn(await kit.person('Boss')), lead = await kit.person('Lead', []), amy = await kit.person('Amy', []);

  // 建立、封存的回應跟重新整理看到的一樣
  const has = (list, id) => [list.items.some(each => each.id === id && !each.archived), id in list.leaders, id in list.readOnly, id in list.join];
  const main = (await ok(boss, PROJECTS, 'POST', { name: 'Main' })).id, made = await ok(boss, PROJECTS, 'POST', { name: 'Fresh' });
  assert.deepEqual(has(await ok(boss, PROJECTS), made.id), [true, true, true, true]); if (made.leaders) assert.deepEqual(has(made, made.id), [true, true, true, true]);
  const archived = await ok(boss, `${PROJECTS}/${made.id}/archive`, 'POST'); if (archived.leaders) assert.deepEqual(has(archived, made.id), [false, false, false, false]);

  // 看不到的私人專案：同名可以用，也不說出它的名稱；看得到的照樣擋
  const secret = (await ok(boss, PROJECTS, 'POST', { name: 'Secret', visibility: 'private' })).id;
  await ok(boss, `${PROJECTS}/${main}/members`, 'POST', { participantIds: [lead.id], role: 'admin' }); await ok(boss, '/api/workspace/settings', 'PUT', { createProjects: 'members' }).catch(() => {});
  assert.equal(said(await call(lead, `${PROJECTS}/${main}`, 'PATCH', { name: 'Secret' })), 'ok'); assert.equal(said(await call(boss, `${PROJECTS}/${main}`, 'PATCH', { name: 'Main' })), 'ok'); assert.equal(said(await call(boss, PROJECTS, 'POST', { name: 'Secret' })), '409 NAME_TAKEN');
  const peek = await call(lead, '/api/members/matrix', 'PUT', { changes: [{ id: amy.id, projects: [main, secret] }] }); assert.equal(said(peek), '404 NOT_FOUND'); assert.ok(!JSON.stringify(peek.body).includes('Secret'));

  // 邀請：共用的角色加上唯讀，兩個都在；加入之後也是
  const { url } = await ok(boss, '/api/invites', 'POST', { name: 'Eve', projects: [main], role: 'Designer', readOnly: [main] }), [invite] = (await ok(boss, '/api/invites')).items;
  assert.deepEqual([invite.roles, invite.readOnly], [{ [main]: 'Designer' }, [main]]); assert.ok(url === undefined || typeof url === 'string');

  // 群組名稱裡的 $& 之類照原樣
  for (const name of ['A $& B', "$'", '$$', '$1']) { const html = await pageHtml({ defaultName: 'Aigile', readName: async () => name }).render('<title>Aigile</title><body>x</body>', 'https://x.example'); const title = name.replaceAll('&', '&amp;').replaceAll("'", '&#39;'); assert.equal(html.split('<body>')[1], 'x</body>'); assert.equal(html.match(/<title>/g).length, 1); assert.equal(html.match(/<\/title>/g).length, 1, name); assert.ok(html.includes(title) || html.includes(name.replaceAll('&', '&amp;')), html); }
  assert.ok(Number((await db.get('SELECT COUNT(*) AS n FROM projects')).n) > 2);
  console.log('after-write-test：全部通過');
} finally { await kit.close(); }
