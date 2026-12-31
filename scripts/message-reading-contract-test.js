// 讀訊息：清單的每種分頁、時間範圍、精簡版、單則、前後文、搜尋。看得到誰的訊息、附件、引用文件、請示。
// 用法：node scripts/message-reading-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('message-reading-contract');
const { db, call, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案';
const bytes = text => new TextEncoder().encode(text);
try {
  // 隔離從 10 小時前開始：更早的訊息，那時已經加入的人都看得到。程式會記住這個時間，所以最先設
  await db.run("UPDATE app_settings SET value = ? WHERE key = 'isolation_since'", new Date(Date.now() - 10 * 3600_000).toISOString());
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), ben = await person('Ben', [B]);
  const bot = await ai(lead, 'Bot', [A]), other = await ai(amy, 'Other', [A]);
  await db.run('UPDATE participants SET created_at = ? WHERE id = ?', new Date(Date.now() - 250 * 3600_000).toISOString(), amy.id);
  const everyone = [admin, lead, amy, ben, bot, other];
  let sent = 0;
  const send = async (who, text, more = {}) => { const { messageId } = await ok(who, '/api/messages', 'POST', { project: A, text, requestId: `m-${++sent}`, ...more }); assert.ok(messageId); return messageId; };
  /** 第 n 則訊息改成幾小時前發的；其他照原來的順序 */
  const hoursAgo = (id, hours) => db.run('UPDATE messages SET created_at = ? WHERE id = ?', new Date(Date.now() - hours * 3600_000).toISOString(), id);

  // ---------- 各種訊息 ----------
  const first = await send(lead, 'Hello everyone', { audience: 'all' });
  const ask = await send(lead, 'Please look at the login page', { recipientIds: [bot.id, amy.id], replyFrom: [bot.id] });
  const reply = await send(bot, '[進度] Looking at the login page', { replyToMessageId: ask });
  const inB = await send(ben, 'Only for project B: login', { project: B });
  const toAll = await send(lead, 'For all projects: login', { project: 'all' });
  const long = await send(amy, `Long one ${'word '.repeat(60)}`);
  const question = await send(bot, '[需確認] Can I push main?\n選項：\nA. Yes\nB. No', { recipientIds: [lead.id], replyFrom: [lead.id] });
  const settled = await send(bot, '[需確認] Which color?', { recipientIds: [lead.id], replyFrom: [lead.id] });
  await ok(lead, `/api/decisions/${settled}/resolve`, 'POST', {});
  const special = await send(lead, 'Search 100%_sure and back\\slash 特別休假');
  const upload = async name => (await ok(lead, `/api/files?name=${name}&declared=true&post=false&project=${A}`, 'POST', bytes(name))).file.fileId;
  const one = await send(lead, 'One file', { fileIds: [await upload('one.txt')] });
  const two = await send(lead, 'Two files', { fileIds: [await upload('a.txt'), await upload('b.txt')] });
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A] }] });
  const docs = [];
  for (const name of ['kept.md', 'removed.md', 'hidden.md']) docs.push((await ok(lead, `/api/projects/${A}/docs?name=${name}&declared=true`, 'POST', bytes(`# ${name}`))).doc.docId);
  const withDocs = await send(lead, 'See the documents', { docIds: docs });
  await ok(lead, `/api/projects/${A}/docs/${docs[1]}`, 'DELETE');
  const card = await ok(lead, '/api/cards', 'POST', { project: A, title: 'Login', requestId: 'card', ownerId: bot.id });
  await db.run('INSERT INTO card_attachments (doc_id, card_seq, human_only) SELECT ?, seq, 1 FROM cards LIMIT 1', docs[2]);
  const onCard = await send(lead, 'About the card', { cardId: card.cardId });
  const deleted = await send(amy, 'Deleted login text', { recipientIds: [lead.id] });
  await db.run("UPDATE messages SET deleted_at = '2026-01-01T00:00:00.000Z', deleted_by = ? WHERE id = ?", amy.id, deleted);
  const broken = await send(lead, 'Broken saved lists');
  await db.run("UPDATE messages SET doc_ids = '{', reply_from = '[' WHERE id = ?", broken);
  const flow = await send(lead, '[通知] Sent by the platform', { recipientIds: [bot.id] });
  await db.run("UPDATE messages SET request_id = 'flowv2_x' WHERE id = ?", flow);
  const all = [first, ask, reply, inB, toAll, long, question, settled, special, one, two, withDocs, onCard, deleted, broken, flow];
  // 越早的越舊，中間空一大段
  for (const [i, id] of all.entries()) await hoursAgo(id, i < 6 ? 200 - i : 16 - i + 0.5);

  // ---------- 單則、前後文 ----------
  for (const who of everyone) for (const id of all) await call(who, `/api/messages/${id}`);
  await fails(404, 'NOT_FOUND', lead, '/api/messages/msg_nope');
  for (const who of [lead, amy, ben]) for (const id of [first, inB, special, flow]) for (const n of ['', '?n=2', '?n=0', '?n=999', '?n=x']) await call(who, `/api/messages/${id}/around${n}`);
  await fails(404, 'NOT_FOUND', lead, '/api/messages/msg_nope/around');

  // ---------- 清單 ----------
  const list = (who, params = '') => call(who, `/api/messages${params}`);
  for (const who of everyone) for (const params of ['', '?limit=3', '?limit=3&brief=1', '?brief=true', `?project=${A}`, `?project=${B}`, '?project=mine', '?project=all', '?project=nope', '?span=24', '?span=24&min=5', '?span=1&min=5&limit=3', `?span=24&project=${A}`]) await list(who, params);
  for (const params of ['?limit=0', '?limit=101', '?limit=x', '?span=24&limit=300', '?span=24&limit=301', '?after=nope', '?before=nope', '?cursor=x', '?nope=1', '?after=cur_e30', '?beforeId=nope&span=5', '?beforeId=nope']) await list(lead, params);
  /** 一頁一頁翻到底 */
  async function walk(who, start, next) {
    const seen = [];
    let params = start;
    for (let page = 0; page < 40; page++) {
      const { body } = await list(who, params);
      seen.push(...body.items.map(item => item.messageId));
      params = next(body);
      if (!params) return seen;
    }
    assert.fail(`${start} 翻不完`);
  }
  for (const who of [lead, amy, ben, bot]) {
    const newestFirst = await walk(who, '?limit=4', body => body.hasMore && `?limit=4&before=${body.olderCursor}`);
    assert.equal(new Set(newestFirst).size, newestFirst.length);
    const zero = `cur_${btoa('{"s":0}')}`;
    const oldestFirst = await walk(who, `?limit=4&after=${zero}`, body => body.hasMore && `?limit=4&after=${body.nextCursor}`);
    assert.deepEqual([...oldestFirst].sort(), [...newestFirst].sort());
    await walk(who, '?span=5', body => body.hasMore && `?span=5&before=${body.olderCursor}`);
    await walk(who, '?span=48&limit=2', body => body.hasMore && `?span=48&limit=2&${body.items.length ? `beforeId=${body.items[0].messageId}` : `before=${body.olderCursor}`}`);
  }
  const latest = (await list(lead, '?limit=1')).body.nextCursor;
  for (const who of [lead, ben]) for (const params of [`?after=${latest}`, `?after=${latest}&project=${B}`, `?after=${latest}&span=5`]) await list(who, params);

  // ---------- 時間範圍 ----------
  const at = hours => new Date(Date.now() - hours * 3600_000).toISOString();
  for (const [since, until] of [['x', null], [null, 'x'], ['', null], [at(1), at(2)], [at(1), at(1)]]) await list(lead, `?${since === null ? '' : `since=${since}`}${until === null ? '' : `&until=${until}`}`);
  for (const who of [lead, amy, ben]) for (const range of [`since=${at(12)}`, `until=${at(100)}`, `since=${at(300)}&until=${at(7)}`, `since=${at(300)}&until=${at(7)}&project=${A}`, `since=${at(0)}`]) await list(who, `?${range}`);
  await walk(lead, `?since=${at(300)}&limit=3`, body => body.hasMore && `?since=${at(300)}&limit=3&beforeId=${body.items[0].messageId}`);
  await walk(amy, `?since=${at(300)}&limit=3`, body => body.hasMore && `?since=${at(300)}&limit=3&before=${body.olderCursor}`);
  await list(lead, `?since=${at(300)}&beforeId=nope`); await list(lead, `?since=${at(300)}&limit=301`);

  // ---------- 搜尋 ----------
  const search = async (who, params, path = '/api/search/messages') => { await db.run("DELETE FROM app_settings WHERE key LIKE 'sq:%'"); return call(who, `${path}?${params}`); };
  for (const who of everyone) for (const q of ['login', 'LOGIN', '特別休假']) { await search(who, `q=${q}`); await search(who, `q=${q}`, '/api/search'); }
  for (const params of ['q=', 'q=a', `q=${'x'.repeat(51)}`, 'q=login&limit=0', 'q=login&limit=51', 'q=100%25_', 'q=k\\s', 'q=login&project=nope', `q=login&project=${B}`, 'q=login&before=4', 'q=login&before=x', 'q=word&limit=1']) for (const path of ['/api/search/messages', '/api/search']) await search(lead, params, path);
  for (const params of ['q=1', `q=1&project=${A}`, 'q=login&only=cards', 'q=login&only=messages', 'q=login&cardOffset=1', 'q=login&cardOffset=x', 'q=login&limit=1']) await search(lead, params, '/api/search');
  let before = '', pages = 0;
  do { const { body } = await search(lead, `q=login&limit=1${before && `&before=${before}`}`); before = body.nextBefore; pages++; } while (before && pages < 20);
  assert.ok(pages > 2 && pages < 20, String(pages));
  // 每分鐘 10 次，翻下一頁不算
  await db.run("DELETE FROM app_settings WHERE key LIKE 'sq:%'");
  for (let i = 0; i < 11; i++) { const { status, body } = await kit.call(amy, `/api/search?q=login${i === 5 ? '&before=9' : ''}`); if (i === 10) assert.equal(status, 200, JSON.stringify(body)); }
  assert.equal((await db.get('SELECT value FROM app_settings WHERE key = ?', `sq:${amy.id}`)).value.replace(/\d{13}/, 0), '{"start":0,"n":10}');
  const { status, body } = await kit.call(amy, '/api/search/messages?q=login');
  assert.deepEqual([status, body.error.code], [429, 'SEARCH_LIMIT']);

  // ---------- 等回覆的訊息後來怎麼了 ----------
  await send(lead, '[回覆] Yes, push it', { replyToMessageId: question });
  await send(amy, 'Not the one who was asked', { replyToMessageId: ask });
  const closed = (who, ids) => call(who, `/api/response-items/closed${ids === undefined ? '' : `?messages=${ids}`}`);
  for (const who of everyone) await closed(who, all.join(','));
  for (const ids of [undefined, '', 'x', `${ask},x`, 'msg_nope', Array(41).fill(ask).join(',')]) await closed(lead, ids);
  await call(lead, '/api/response-items/closed?nope=1');

  // ---------- 私人專案 ----------
  await ok(admin, `/api/projects/${B}/visibility`, 'PUT', { visibility: 'private' });
  for (const who of everyone) { await list(who); await call(who, `/api/messages/${inB}`); await search(who, 'q=login'); }
  console.log('message-reading-contract-test：全部通過');
} finally {
  await kit.close();
}
