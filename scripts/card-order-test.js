// 卡片順序：同一欄由上到下的手動順序，全專案共用（docs/adr/0001-card-order-is-not-a-card-update.md）
// 用法：node scripts/card-order-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.ts';
import { openTestDb } from './test-db.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-card-order-'));
const db = await openTestDb(path.join(temp, 'switch.db'));
const storage = dbStorage(db);
const app = createApp({ db, storage, docStorage: storage, docText: '', config: { rateLimitPerMin: '100000' } });
async function call(token, url, method = 'GET', body, status = 200) {
  const response = await app(new Request('http://localhost' + encodeURI(url), {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), 'http://localhost');
  const out = await response.json();
  assert.ok([status].flat().includes(response.status), `${method} ${url}: ${response.status} ${JSON.stringify(out)}`);
  return out;
}
const pause = () => new Promise(resolve => setTimeout(resolve, 3));

try {
  const owner = (await call(null, '/api/join', 'POST', { name: '負責人' }, 201)).token;
  const member = await call(null, '/api/join', 'POST', { name: '一般成員' }, 201);
  const viewer = await call(null, '/api/join', 'POST', { name: '唯讀成員' }, 201);
  const { id: project } = await call(owner, '/api/projects', 'POST', { name: '順序專案' }, 201);
  await call(owner, `/api/projects/${project}/members`, 'POST', { participantIds: [member.participant.participantId], role: 'member' }, 201);
  await call(owner, `/api/projects/${project}/members`, 'POST', { participantIds: [viewer.participant.participantId], role: 'viewer' }, 201);

  let n = 0;
  const create = async (title, extra = {}) => {
    await pause();
    return (await call(owner, '/api/cards', 'POST', { project, requestId: `order-${++n}`, title, status: '待處理', ...extra }, 201)).cardId;
  };
  const place = (id, body, token = owner, status = 200) => call(token, `/api/cards/${id}/board-order`, 'PUT', body, status);
  const list = async (query = 'status=open') => (await call(owner, `/api/cards?project=${project}&limit=200&${query}`)).items;
  // 使用者看到的欄內順序：數字大的在上面
  const titles = async (status = '待處理') => (await list()).filter(c => c.status === status)
    .sort((a, b) => b.boardOrder - a.boardOrder).map(c => c.title).join('');

  const a = await create('A'), b = await create('B'), c = await create('C');
  assert.equal(await titles(), 'CBA', '新卡放最上面');

  await place(a, { before: b });
  assert.equal(await titles(), 'CAB', '放在某張卡的前面');
  await place(c, { after: b });
  assert.equal(await titles(), 'ABC', '放在某張卡的後面');
  await place(c, {});
  assert.equal(await titles(), 'CAB', '沒指定位置就是最上面');

  // 篩選時看不到 X：把 C 放在 B 前面，X 不動，C 緊貼 B
  const x = await create('X');
  await place(x, { after: a });
  assert.equal(await titles(), 'CAXB');
  await place(c, { before: b });
  assert.equal(await titles(), 'AXCB', '緊貼在指定那張的前面');

  // 排序不算更新卡片
  const before = await call(owner, `/api/cards/${c}`);
  await place(c, {});
  const after = await call(owner, `/api/cards/${c}`);
  assert.equal(after.version, before.version, '版本不變');
  assert.equal(after.updatedAt, before.updatedAt, '更新時間不變');
  assert.equal(after.log.length, before.log.length, '不寫卡片紀錄');
  assert.equal(await titles(), 'CAXB');

  // 改內容不會跳位
  await pause();
  await call(owner, `/api/cards/${b}`, 'PATCH', { next: '改一下下一步', version: (await call(owner, `/api/cards/${b}`)).version });
  assert.equal(await titles(), 'CAXB', '有動靜不跳位');

  // 別人的增量同步拿得到新順序
  const since = (await call(member.token, `/api/cards?project=${project}&status=open&limit=200`)).nextSince;
  await pause();
  const moved = await place(x, {});
  const sync = cursor => call(member.token, `/api/cards?project=${project}&since=${cursor}`); // call 會編碼網址
  const delta = await sync(since);
  assert.equal(delta.items.find(card => card.cardId === x)?.boardOrder, moved.boardOrder, '增量同步帶到只改順序的卡');
  // 之後沒有別的更新，也不能每次同步都重送同一批排過的卡（剛排完的 10 秒內例外）
  await db.run('UPDATE cards SET board_moved_at = ? WHERE project = ? AND board_moved_at IS NOT NULL', new Date(Date.now() - 60_000).toISOString(), project);
  assert.deepEqual((await sync(delta.nextSince)).items.map(card => card.title), [], '排序送過就不再重送');
  assert.equal(await titles(), 'XCAB');

  // 換欄：新欄最上面；搬回來也算新進
  const doing = await create('甲', { status: '進行中' });
  await pause();
  await call(owner, `/api/cards/${b}`, 'PATCH', { status: '進行中' });
  assert.equal(await titles('進行中'), 'B甲', '換狀態放新欄最上面');
  await place(b, { after: doing });
  assert.equal(await titles('進行中'), '甲B');
  await pause();
  await call(owner, `/api/cards/${b}`, 'PATCH', { status: '待處理' });
  assert.equal(await titles(), 'BXCA', '搬回來也放最上面');

  // 同一個縫隙一直插，順序仍然正確
  const first = await create('底'), pair = [await create('一'), await create('二')];
  await place(first, { after: a });
  const answers = []; for (let i = 0; i < 120; i++) answers.push(await place(pair[i % 2], { before: first }));
  assert.ok(answers.some(({ respaced }) => respaced === true) && answers.some(card => !('respaced' in card)), '其他卡的順序值也換了的時候才說');
  assert.equal(await titles(), 'BXCA一二底', '重複插入不會擠在一起');

  // 同一毫秒建立的卡也排得開
  await db.run('UPDATE cards SET board_order = 5 WHERE project = ?', project);
  await place(first, { before: a });
  const tied = await titles();
  assert.equal(tied.indexOf('底') + 1, tied.indexOf('A'), '順序值相同時也能插入');

  // 已封存的、自己原本的順序值都不算
  const FAR = 9e15, archived = await create('封存'); await db.run("UPDATE cards SET status = '已封存', board_order = ? WHERE title = '封存'", FAR); await db.run("UPDATE cards SET board_order = ? WHERE title = 'A'", FAR);
  assert.ok(archived && (await place(a, {})).boardOrder < FAR); await db.run("DELETE FROM card_log WHERE card_seq = (SELECT seq FROM cards WHERE title = '封存')"); await db.run("DELETE FROM cards WHERE title = '封存'");

  // 權限
  await place(a, {}, member.token);
  assert.ok((await titles()).startsWith('A'), '一般成員可以排');
  await place(b, {}, viewer.token, 403);
  const ai = await call(owner, '/api/my-ais', 'POST', { projects: [project], roleKey: 'PG', role: 'PG', name: '助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' }, [200, 201]);
  const aiCard = await create('AI 的卡', { ownerId: ai.participantId });
  await place(aiCard, {}, ai.token, 403);
  const brief = await call(ai.token, `/api/cards?project=${project}&status=open&brief=1`);
  assert.equal(typeof brief.items.find(card => card.cardId === aiCard).boardOrder, 'number', 'AI 讀得到順序');

  // 不能排、不能當基準的
  await place(a, { before: a }, owner, 400);
  await place(a, { before: b, after: c }, owner, 400);
  await place(a, { before: 'NOPE-999' }, owner, 404);
  const { id: other } = await call(owner, '/api/projects', 'POST', { name: '別的專案' }, 201);
  const foreign = (await call(owner, '/api/cards', 'POST', { project: other, requestId: 'foreign', title: '別處' }, 201)).cardId;
  await place(a, { before: foreign }, owner, 400);
  const note = await create('備忘', { type: '人類紀錄' });
  await place(note, { before: a });
  await call(owner, `/api/cards/${doing}`, 'PATCH', { status: '已完成' });
  await call(member.token, `/api/cards/${doing}/verify`, 'POST', {}, [200, 403, 409]);
  await db.run("UPDATE cards SET verified_at = '2026-01-01T00:00:00.000Z', verified_by = created_by WHERE title = '甲'");
  await place(doing, {}, owner, 409);

  // 看板載入：各欄最上面的優先，跟多久沒更新無關
  await create('佔位', { status: '進行中' });
  await db.run("UPDATE cards SET updated_at = '2020-01-01T00:00:00.000Z' WHERE title = 'C'");
  await place(c, {});
  const top = await call(owner, `/api/cards?project=${project}&status=open&order=board&limit=2`);
  assert.deepEqual(top.items.map(card => card.title).sort(), ['C', '佔位'], '每一欄的第一張先載入');
  const newest = (await list()).map(card => card.updatedAt).sort().at(-1);
  assert.equal(top.nextSince, newest, '游標是整批最新的時間，不是最後一張的');
  await call(owner, `/api/cards?project=${project}&order=board`, 'GET', undefined, 400);

  // 刪掉自訂欄，搬過去的卡彼此順序不變
  const board = `/api/projects/${project}/statuses`;
  const column = (await call(owner, board, 'POST', { name: '排隊', category: '進行中' }, 201)).items.find(item => item.name === '排隊');
  const [p, q] = [await create('丙', { status: '進行中' }), await create('丁', { status: '進行中' })];
  await call(owner, `/api/cards/${q}/board-status`, 'PUT', { statusId: column.id });
  await pause();
  await call(owner, `/api/cards/${p}/board-status`, 'PUT', { statusId: column.id });
  assert.equal(await titles('進行中'), '丙丁佔位', '換到自訂欄放最上面');
  const target = (await call(owner, board)).items.find(item => item.name === '進行中');
  await call(owner, `${board}/${column.id}`, 'DELETE', { moveTo: target.id });
  assert.equal(await titles('進行中'), '丙丁佔位');

  // AI 重送目前所在的欄，不能藉此把卡移到最上面
  const mine = await create('助手做', { status: '進行中', ownerId: ai.participantId });
  await create('丑', { status: '進行中' });
  const doingColumn = (await call(owner, `/api/cards/${mine}`)).statusId ?? target.id;
  await pause();
  await call(ai.token, `/api/cards/${mine}/board-status`, 'PUT', { statusId: doingColumn });
  assert.equal(await titles('進行中'), '丑助手做丙丁佔位', '沒換欄就不動順序');

  // 等確認：待確認改成已完成（還沒驗收）仍在同一欄，不跳位；而且照樣從最上面開始載入
  const review = async () => (await call(owner, `/api/cards?project=${project}&column=待確認&order=board`)).items.map(card => card.title).join('');
  await call(ai.token, `/api/cards/${mine}`, 'PATCH', { status: '待確認' });
  await pause();
  const later = await create('後到', { status: '進行中', ownerId: ai.participantId });
  await call(ai.token, `/api/cards/${later}`, 'PATCH', { status: '待確認' });
  assert.equal(await review(), '後到助手做');
  await pause();
  await call(ai.token, `/api/cards/${mine}`, 'PATCH', { status: '已完成' });
  assert.equal(await review(), '後到助手做', '還在等確認就不跳位');
  await place(mine, {});
  const firsts = (await call(owner, `/api/cards?project=${project}&status=open&order=board&limit=3`)).items.map(card => card.title);
  assert.ok(firsts.includes('助手做'), '做完還沒驗收的卡也算在等確認欄裡一起取');

  // 預設欄有兩種記法（沒記、記了欄位編號），算同一欄
  await db.run('UPDATE cards SET status_id = ? WHERE title = ?', target.id, '丙');
  const doingOrder = (await call(owner, `/api/cards?project=${project}&status=open&order=board&limit=200`)).items.filter(card => card.status === '進行中').map(card => card.title).join('');
  assert.equal(doingOrder, '丑丙丁佔位');

  // 預設版面的待整理、待處理在畫面上是同一欄：照同一把尺取，不是各取一半
  const { id: plain } = await call(owner, '/api/projects', 'POST', { name: '預設版面' }, 201);
  for (const [title, status] of [['子', '待整理'], ['寅', '待處理'], ['卯', '待處理'], ['辰', '待處理']]) {
    await pause();
    await call(owner, '/api/cards', 'POST', { project: plain, requestId: `plain-${title}`, title, status }, 201);
  }
  await call(owner, `/api/projects/${plain}/statuses`); // 開過看板就會有預設欄位的資料
  assert.equal((await call(owner, `/api/cards?project=${plain}&status=open&order=board&limit=2`)).items.map(card => card.title).join(''), '辰卯');

  // 刪掉 AI：本來就在待處理的卡不跳位
  const idle = await create('閒置', { ownerId: ai.participantId });
  await place(idle, { after: a });
  const beforeDelete = await titles();
  await pause();
  await call(owner, `/api/my-ais/${ai.participantId}/delete`, 'POST', { confirmName: '助手' });
  assert.equal((await call(owner, `/api/cards/${idle}`)).owner, null);
  assert.equal(await titles(), '後到' + beforeDelete, '原本就在待處理的不換順序，從別欄退回來的放最上面');

  console.log('card-order-test: all passed');
} finally {
  await db.close?.();
  fs.rmSync(temp, { recursive: true, force: true });
}
