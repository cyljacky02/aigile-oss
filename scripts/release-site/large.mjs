// 大的站：兩萬則訊息、三千張卡。兩個一樣的站，一個留在 2.1.1、一個升級，同一頁輪流問兩邊，機器忙的時候才不會只拖慢一邊。
// 每一種列先用 2.1.1 的 API 做出幾筆真的，再在資料庫裡複製，只換代號、標題和時間（一筆一筆用 API 做要好幾分鐘）。
import fs from 'node:fs';
import path from 'node:path';
import { firstAdmin } from './backup.mjs';
import { DAY } from './fill.mjs';
import { startSite } from './server.mjs';

const MESSAGES = 20_000, CARDS = 3_000, ROUNDS = 25, TOO_SLOW = 1.5, TOO_MANY_MS = 20;
const SETTINGS = { name: 'Bot', roleKey: 'PG', role: 'PG', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' };

async function fill(site, db, adminPassword) {
  const boss = await firstAdmin(site, adminPassword), { ok } = site, project = (await ok(boss, '/api/projects')).items[0].id;
  let n = 0;
  const id = () => `large-${++n}`, amy = await ok(null, '/api/join', 'POST', { name: 'Amy' }), amyId = amy.participant.participantId;
  await ok(boss, `/api/participants/${amyId}/projects`, 'PUT', { projects: [project] });
  const bot = await ok(boss, '/api/my-ais', 'POST', { ...SETTINGS, projects: [project] }), statuses = ['待整理', '待處理', '進行中', '待確認', '受阻', '已完成', '已完成', '已完成', '已封存', '已封存'];
  for (const status of statuses) {
    const { cardId, version } = await ok(boss, '/api/cards', 'POST', { project, type: '工作', title: `卡 ${status}`, reason: '原因'.repeat(40), requestId: id(), ownerId: n % 2 ? bot.participantId : amyId });
    if (status !== '已封存') await ok(boss, `/api/cards/${cardId}`, 'PATCH', { version, status, statusReason: 'x', ...(status === '受阻' ? { blocker: 'x' } : {}) });
    for (let i = 0; i < 5; i++) await ok([boss, amy, bot][i % 3], '/api/messages', 'POST', { project, cardId, text: `${i ? '討論' : '[進度]'} ${'內容 '.repeat(20)}`, requestId: id(), recipientIds: [i % 2 ? amyId : bot.participantId], replyFrom: [] });
  }
  // 封存和訊息的時間散在一年裡
  const shape = async table => (await db(`SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name <> 'rowid'`)).map(({ name }) => name);
  const clone = async (table, change, source) => { const columns = await shape(table); await db(`INSERT INTO ${table} (${columns.join(', ')}) SELECT ${columns.map(name => change[name] ?? `t.${name}`).join(', ')} FROM ${source}`); };
  const at = (share, column = 't.created_at') => `to_char((${column})::timestamptz AT TIME ZONE 'UTC' - ((${share}) * interval '360 days'), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  const copies = CARDS / statuses.length - 1, [{ top, base }] = await db('SELECT max(seq) AS top, min(seq) AS base FROM cards'), age = `(g.n::float / ${copies})`, seq = `${Number(top)} + (g.n - 1) * ${statuses.length} + t.seq - ${Number(base)} + 1`;
  await db("UPDATE cards SET status = '已封存' WHERE title = '卡 已封存'");
  await clone('cards', { seq, uid: "t.uid || '-' || g.n", request_id: "t.request_id || '-' || g.n", proj_no: `t.proj_no + g.n * ${statuses.length}`, title: "t.title || ' ' || g.n", board_order: 't.board_order - g.n', created_at: at(age), updated_at: at(age, 't.updated_at') }, `cards t, generate_series(1, ${copies}) g(n) ORDER BY g.n, t.seq`);
  await clone('card_log', { id: `(SELECT max(id) FROM card_log) + (g.n - 1) * (SELECT count(*) FROM card_log) + row_number() OVER (PARTITION BY g.n ORDER BY t.id)`, card_seq: seq.replace('t.seq', 't.card_seq') }, `card_log t, generate_series(1, ${copies}) g(n)`);
  const each = Number((await db('SELECT count(*) AS n FROM messages'))[0].n), rounds = Math.ceil(MESSAGES / each) - 1, [{ last }] = await db('SELECT max(seq) AS last FROM messages');
  await db(`CREATE TEMP TABLE real_messages AS SELECT *, row_number() OVER (ORDER BY seq) AS place FROM messages`);
  // 舊的排前面：原本那幾筆最新，所以流水號整個往後移
  await db(`UPDATE messages SET seq = seq + ${rounds * each + 1000}`);
  await clone('messages', { seq: `${Number(last)} + (g.n - 1) * ${each} + t.place`, id: "t.id || '-' || g.n", request_id: "t.request_id || '-' || g.n", reply_to: 'NULL', created_at: at(`1 - g.n::float / ${rounds + 1}`) }, `real_messages t, generate_series(1, ${rounds}) g(n) ORDER BY g.n, t.place`);
  await clone('message_recipients', { message_id: "t.message_id || '-' || g.n" }, `message_recipients t, generate_series(1, ${rounds}) g(n)`);
  await clone('notifications', { id: "t.id || '-' || g.n", message_id: "t.message_id || '-' || g.n", status: `CASE WHEN g.n > ${rounds - 2} THEN 'pending' ELSE 'acked' END`, acked_at: `CASE WHEN g.n > ${rounds - 2} THEN NULL ELSE t.created_at END`, created_at: at(`1 - g.n::float / ${rounds + 1}`) }, `notifications t, generate_series(1, ${rounds}) g(n)`);
  await clone('card_msgs', { card_seq: seq.replace('t.seq', 't.card_seq').replaceAll('g.n', `(g.n % ${copies} + 1)`), message_id: "t.message_id || '-' || g.n" }, `card_msgs t, generate_series(1, ${rounds}) g(n)`);
  await db('DROP TABLE real_messages');
  for (const [table, column] of [['messages', 'seq'], ['cards', 'seq'], ['card_log', 'id']]) await db(`SELECT setval(pg_get_serial_sequence('${table}', '${column}'), (SELECT max(${column}) FROM ${table}))`);
  return { boss, amy: { name: 'Amy', token: amy.token }, bot: { name: 'Bot', token: bot.token }, project };
}

const ago = days => new Date(Date.now() - days * DAY).toISOString();
const pagesOf = ({ boss, amy, bot, project }, card, message) => Object.entries({
  訊息: [amy, '/api/messages?limit=50'], 舊訊息: [amy, `/api/messages?since=${ago(250)}&until=${ago(240)}`], 前後文: [amy, `/api/messages/${message.messageId}/around?n=20`], AI讀訊息: [bot, '/api/messages?limit=50&brief=1'],
  看板: [amy, `/api/cards?project=${project}&status=open&order=board&limit=200`], 卡片列表: [amy, '/api/cards?limit=200'], 已封存: [amy, '/api/cards?status=已封存&limit=100'], 卡片增量: [amy, `/api/cards?since=${ago(30)}`], 一張卡: [amy, `/api/cards/${card}`], 卡片找字: [amy, '/api/cards?q=123'],
  全站找字: [amy, '/api/search?q=討論'], 找不到的字: [amy, '/api/search?q=沒有這個字'], 收件匣: [amy, '/api/response-items'], 通知: [bot, '/api/notifications?limit=50'], 通知數: [bot, '/api/notifications/count?wake=1'],
  團隊狀態: [amy, '/api/team-status'], 專案: [amy, '/api/projects'], 成員: [amy, '/api/participants'], 專案統計: [amy, `/api/projects/${project}/card-stats?days=${ago(7).slice(0, 10)}`], 時間軸: [amy, `/api/projects/${project}/timeline?from=${ago(30)}&to=${ago(0)}`], 處理時間: [amy, `/api/projects/${project}/card-timing?days=30`], 備份清單: [boss, '/api/admin/backup?files=1'],
});
const median = list => list.toSorted((a, b) => a - b)[Math.floor(list.length / 2)];

export async function large({ old, code, env, pool, newSchema, temp, say, admin }) {
  const now = Date.now(), sites = [];
  for (const name of ['stay', 'move']) {
    const schema = await newSchema(`large_site_${name}`), data = path.join(temp, `large-${name}`); fs.mkdirSync(data);
    const more = { ...env, DATA_DIR: data, DATABASE_SCHEMA: schema }, site = await startSite({ dir: old, env: more, clock: { now } }), client = await pool.connect();
    try {
      await client.query(`SET search_path TO "${schema}"`);
      const people = await fill(site, async sql => (await client.query(sql)).rows, admin); await site.stop();
      await client.query('ANALYZE'); sites.push({ more, people });
      if (name === 'stay') say(`大的站：${(await client.query('SELECT (SELECT count(*) FROM messages) AS m, (SELECT count(*) FROM cards) AS c, (SELECT count(*) FROM notifications) AS n')).rows.map(({ m, c, n }) => `${m} 則訊息、${c} 張卡、${n} 則通知`)}`);
    } finally { await client.query('SET search_path TO DEFAULT'); client.release(); }
  }
  const [stay, move] = sites, clock = { now: now + 60_000 };
  const first = await startSite({ dir: code, env: move.more, clock }); await first.stop();
  stay.site = await startSite({ dir: old, env: stay.more, clock }); move.site = await startSite({ dir: code, env: move.more, clock });
  say(`啟動：第一次（含升級）${Math.round(first.ms)} 毫秒，之後 ${Math.round(move.site.ms)} 毫秒；2.1.1 ${Math.round(stay.site.ms)} 毫秒`);
  await new Promise(resolve => setTimeout(resolve, 3000)); // 啟動時的排程做完
  for (const each of sites) {
    const { items } = await each.site.ok(each.people.amy, '/api/cards?status=進行中&limit=5'), message = (await each.site.ok(each.people.amy, '/api/messages?limit=1')).items[0];
    each.pages = pagesOf(each.people, items[0].cardId, message);
  }
  const slow = [], rows = [];
  for (const [i, [name]] of stay.pages.entries()) {
    const times = [[], []], sizes = [];
    for (let round = -2; round < ROUNDS; round++) { // 前兩次不算
      if (/字$/.test(name)) { clock.now += 61_000; for (const { site } of sites) await site.setClock(clock); } // 一分鐘只能搜十次
      for (const [side, { site, pages }] of sites.entries()) {
        const [who, page] = pages[i][1], start = performance.now(), { status, bytes } = await site.call(who, page), ms = performance.now() - start;
        if (status !== 200) throw new Error(`${name} ${page}：${status} ${bytes}`);
        if (round >= 0) times[side].push(ms); sizes[side] = bytes.length;
      }
    }
    const [before, after] = times.map(median), isSlow = after > before * TOO_SLOW && after - before > TOO_MANY_MS;
    rows.push(`${isSlow ? '✗' : ' '} ${name.padEnd(12, '　')} ${before.toFixed(1).padStart(7)} → ${after.toFixed(1).padStart(7)} 毫秒  ${sizes.join(' → ')} 位元組`);
    if (isSlow) slow.push(name);
  }
  console.log(rows.join('\n'));
  if (slow.length) throw new Error(`這一版明顯變慢：${slow.join('、')}。請看查詢計畫`);
  say('常用的頁面沒有明顯變慢');
}
