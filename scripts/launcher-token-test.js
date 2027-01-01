// 本機啟動器開 AI 時的 Token：手上的還能用就沿用，不然換新的；同時有兩台來拿，或 AI 剛被停用、移交，就不能換。
// 用法：node scripts/launcher-token-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';
import { tokenKey } from '../src/tokens.ts';
import { openOrm } from '../src/db/client.ts';
import { onboardingInstructions } from '../src/ai/onboarding-facts.ts';

const kit = await contractKit('launcher-token');
const { db, ok, person, ai } = kit;
const A = '預設專案';
try {
  const boss = await person('Boss', [A]), other = await person('Other', [A]), bot = await ai(boss, 'Bot', [A]);
  let made = 0;
  const { forLauncher } = onboardingInstructions({ orm: openOrm(db), nowIso: () => new Date().toISOString(), settingsOf: ({ duties, style, autonomy, must_confirm: mustConfirm, handoff }) => ({ duties, style, autonomy, mustConfirm, handoff }),
    projectsOf: ({ projects }) => projects.split(','), PROJECTS: [A], nameOf: id => id, groupName: async () => 'Team', repositories: { readAll: async () => ({}) }, grants: { read: async () => ({ items: [], until: null }) }, readWorkflows: async () => ({}), readMemory: async () => null,
    live: true, setupSha256: 'x', assertToolOn: async () => {}, newToken: () => `new-token-${++made}`, tokenKey, tokenTtlMs: 3600_000, invalidatePeople() {} });
  const read = () => db.get('SELECT * FROM participants WHERE id = ?', bot.id), start = (row, current) => forLauncher(row, 'http://site.test', 'codex', current);
  const refused = work => assert.rejects(work, error => error.status === 409 && error.code === 'AI_CHANGED');

  const before = await read();
  assert.ok((await start(before, bot.token)).includes(bot.token)); assert.deepEqual([made, (await read()).token], [0, before.token], '還能用就沿用');
  for (const current of [undefined, 5, 'wrong', 'x'.repeat(257)]) {
    const text = await start(await read(), current), row = await read();
    assert.ok(text.includes(`new-token-${made}`)); assert.equal(row.token, await tokenKey(`new-token-${made}`)); assert.ok(row.token_expires_at > Date.now());
  }
  assert.equal(made, 4);
  // 過期的要換
  await db.run('UPDATE participants SET token_expires_at = 1 WHERE id = ?', bot.id);
  assert.ok((await start(await read(), 'new-token-4')).includes('new-token-5'));
  // 兩台同時拿：先到的換到，後到的那份資料已經舊了
  const stale = await read(); await start(stale); const winner = (await read()).token; await refused(start(stale)); assert.equal((await read()).token, winner);
  for (const change of ["status = 'disabled'", `owner_id = '${other.id}'`]) {
    const row = await read(); await db.run(`UPDATE participants SET ${change} WHERE id = ?`, bot.id); await refused(start(row)); assert.equal((await read()).token, winner);
    await db.run("UPDATE participants SET status = 'active', owner_id = ? WHERE id = ?", boss.id, bot.id);
  }
  await ok({ name: 'Bot', token: `new-token-${made - 3}` }, '/api/me?brief=1');
  console.log('launcher-token-test：全部通過');
} finally {
  await kit.close();
}
