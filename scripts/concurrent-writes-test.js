// 同時送出的寫入，每一筆回成功的都要真的留下來。
// 很多設定存成一整份 JSON 或逗號清單，程式先讀、改一格、再整份寫回；兩個請求交錯時，後寫的會蓋掉先寫的。
// 每一種都同時送好幾個不同對象的修改，再從資料庫讀回來核對。
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const N = 8, ROUNDS = 3;
const kit = await contractKit('concurrent-writes');
const { db, call, ok, person, ai } = kit;
const setting = async key => JSON.parse((await db.get('SELECT value FROM app_settings WHERE key = ?', key))?.value || '{}');
const each = fn => Promise.all(Array.from({ length: N }, (_, i) => fn(i)));
const lost = {};
/** 同時送出 N 個；accepted：回成功的那幾個；kept(i)：第 i 個改的東西還在不在 */
async function race(name, write, kept) {
  lost[name] ??= [];
  const sent = await each(async i => ({ i, ...await write(i) }));
  const accepted = sent.filter(r => r.status < 300);
  assert.ok(accepted.length, `${name}：全部被拒絕 ${JSON.stringify(sent[0].body)}`);
  for (const { i } of accepted) if (!await kept(i)) lost[name].push(i);
}

try {
  const admin = await person('Admin');
  await kit.signIn(admin);
  const people = [], projects = [], ais = [];
  for (let i = 0; i < N; i++) projects.push((await ok(admin, '/api/projects', 'POST', { name: `P${i}` })).id);
  for (let i = 0; i < N; i++) people.push(await person(`Human${i}`, projects));
  for (let i = 0; i < N; i++) ais.push(await ai(admin, `Bot${i}`, [projects[i]]));

  for (let round = 0; round < ROUNDS; round++) {
    // 專案負責人、唯讀：app_settings 各一份全站的 JSON
    const admins = round % 2 === 0;
    await race('專案負責人', i => call(admin, `/api/projects/${projects[0]}/members/${people[i].id}`, 'PUT', { role: admins ? 'admin' : 'viewer' }),
      async i => ((await setting(admins ? 'project_leaders' : 'read_only'))[projects[0]] || []).includes(people[i].id));
    await race('不同專案的角色', i => call(admin, '/api/members/matrix', 'PUT', { changes: [{ id: people[i].id, projectRoles: { [projects[i]]: ['PG', 'QA', 'UX'][round] } }] }),
      async i => (await setting('project_roles'))[people[i].id]?.[projects[i]] === ['PG', 'QA', 'UX'][round]);
    // 同一個人的專案清單：participants.projects 是逗號清單
    await db.run('UPDATE participants SET projects = ? WHERE id = ?', '', people[0].id);
    await race('同一人加入不同專案', i => call(admin, `/api/projects/${projects[i]}/members`, 'POST', { participantIds: [people[0].id] }),
      async i => (await db.get('SELECT projects FROM participants WHERE id = ?', people[0].id)).projects.split(',').includes(projects[i]));
    await race('審查設定', i => call(admin, `/api/projects/${projects[i]}/review-settings`, 'PUT', { shaCheck: round % 2 === 0 }),
      async i => projects[i] in await setting('review'));
    await db.run("DELETE FROM app_settings WHERE key IN ('review', 'kb_ai')");
    await race('知識庫整理 AI', i => call(admin, `/api/projects/${projects[i]}/kb/settings`, 'PUT', { aiId: ais[i].id }),
      async i => (await setting('kb_ai'))[projects[i]] === ais[i].id);
    await race('卡片範本', i => call(admin, `/api/projects/${projects[round]}/card-templates`, 'POST', { name: `T${round}-${i}` }),
      async i => JSON.stringify(await setting(`card_templates:${projects[round]}`)).includes(`"T${round}-${i}"`));
    // 同一個人的偏好：風格和新手上路在同一份 JSON
    await race('個人偏好', i => call(admin, '/api/me/prefs', 'PUT', i % 2 ? { style: 'b' } : { onboard: { collapsed: round % 2 === 0 } }),
      async i => { const p = await setting(`prefs:${admin.id}`); return i % 2 ? p.style === 'b' : p.onboard?.collapsed === (round % 2 === 0); });
    await db.run('DELETE FROM app_settings WHERE key = ?', `prefs:${admin.id}`);
  }
  const summary = Object.entries(lost).map(([name, items]) => `${name} ${items.length}/${N * ROUNDS}`).join('、');
  assert.ok(Object.values(lost).every(items => !items.length), `回了成功卻沒留下來：${summary}`);
  console.log(`concurrent-writes-test：${Object.keys(lost).length} 種同時寫入都沒有遺失`);
} finally { await kit.close(); }
