// 升級之後：舊的登入、金鑰、檔案照樣能用，2.1.1 做到一半的事在這一版接著做完。
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { HOUR, MINUTE, ODD, PASSWORD, sha } from './fill.mjs';
import { HEADER_SECRET, HOOK_SECRET, MODEL_KEY } from './fill-flows.mjs';
import { pairComputer } from './fill-more.mjs';

const code = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error?.code}`);
/** 等背景的工作做完 */
export async function until(what, test, seconds = 15) {
  for (const end = performance.now() + seconds * 1000; performance.now() < end;) { const found = await test(); if (found) return found; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error(`等不到：${what}`);
}

// ==================== 登入 ====================
export async function checkLogins(w) {
  const { ok, call, people: { Boss, Amy, Cat, Ben, Viewer }, ais, devices, pcs } = w;
  const signIn = (method, body) => call(null, `/api/auth/${method}`, 'POST', body), signed = (method, body) => ok(null, `/api/auth/${method}`, 'POST', body), meIs = async (who, id) => assert.equal((await ok(who, '/api/me')).participantId, id, who.name);
  const byPassword = await signed('password', { username: 'amy.site', password: PASSWORD }); assert.equal(byPassword.participant.participantId, Amy.id); await meIs(byPassword, Amy.id);
  assert.equal(code(await signIn('password', { username: 'amy.site', password: 'wrong' })), '400 LOGIN_FAILED');
  assert.equal((await signed('code', { code: Cat.code })).participant.participantId, Cat.id);
  await meIs(devices.phone, Amy.id); await meIs(devices.laptop, Amy.id); await meIs(devices.byCode, Cat.id); assert.equal(code(await call(devices.gone, '/api/me')), '401 INVALID_TOKEN', '登出的裝置');
  assert.equal((await signed('pair', { code: w.pairCode })).participant.participantId, Amy.id, '升級前發的配對碼');
  await w.verified(devices.laptop);
  await meIs(ais.Helper, ais.Helper.id); assert.equal(code(await call(ais.Expired, '/api/me')), '401 TOKEN_EXPIRED'); assert.equal(code(await call({ token: w.secrets.revokedToken }, '/api/me')), '401 INVALID_TOKEN');
  for (const pc of [pcs.desk, pcs.laptop]) assert.equal((await ok(pc, '/api/launcher/me')).id, pc.id); assert.equal(code(await call(pcs.old, '/api/launcher/me')), '401 LAUNCHER_DISABLED');
  // 一次性的：邀請、重設登入、接入連結、電腦配對碼、主機的救援連結
  assert.equal((await signed('invite', { token: w.invite.token, name: 'Newbie' })).participant.name, 'Newbie'); assert.equal(code(await signIn('invite', { token: w.invite.token, name: 'Again' })), '400 INVITE_INVALID');
  assert.equal((await signed('invite', { token: w.resetLink.token })).participant.participantId, Viewer.id);
  const setup = await call(null, w.setupLink); assert.equal(setup.status, 200); assert.equal((await call(null, w.setupLink)).status, 410, '只能讀一次');
  const fresh = [...setup.body.matchAll(/(?<![\w-])[\w-]{40,64}(?![\w-])/g)].map(([token]) => token); assert.ok((await Promise.all(fresh.map(token => call({ token }, '/api/me')))).some(({ body }) => body.participantId === ais.Helper.id), '連結給的新 Token'); await w.renew(ais.Helper);
  assert.ok((await ok(null, '/api/launcher/pair', 'POST', { otp: w.otp, name: '新電腦', platform: 'linux', folderControl: 1, workspace: '/home/lead' })).token);
  const rescued = await signed('rescue', { token: w.rescue }); assert.equal(rescued.participant.participantId, Boss.id); Boss.token = w.chief.token = rescued.token; await w.verified(Boss);
  await meIs(Ben, Ben.id);
}

// ==================== 檔案、文件 ====================
export async function checkFiles(w) {
  const { call, people: { Amy }, files, docs, main } = w;
  for (const [name, { id, sha: wanted }] of Object.entries(files)) assert.equal(sha((await call(Amy, `/api/files/${id}`)).bytes), wanted, name);
  for (const [name, { id, sha: wanted }] of Object.entries(docs)) assert.equal(sha((await call(Amy, `/api/projects/${main}/docs/${id}`)).bytes), wanted, name);
}

// ==================== 接著做 ====================
export async function carryOn(w) {
  const { ok, call, post, act, patch, cards, people: { Boss, Lead, Amy, Ben, Cat }, ais: { Helper, Cloudy }, main, pcs, world } = w;
  const from = world.requests.length;
  // 訊息和卡片
  const reply = await post(Lead, main, `A. 換 ${ODD.emoji}`, { replyToMessageId: w.openAsk }); assert.equal((await ok(Amy, `/api/messages/${reply.messageId}`)).replyToMessageId, w.openAsk);
  await post(Helper, main, '查好了', { replyToMessageId: w.askedHelper }); await ok(Amy, `/api/messages/${w.deletedMessage}/restore`, 'POST', {});
  await patch(Lead, cards.待處理, { status: '進行中', title: `改過 ${ODD.quotes}` }); assert.equal((await ok(Amy, `/api/cards/${cards.待處理}`)).title, `改過 ${ODD.quotes}`);
  await ok(Lead, `/api/cards/${cards.人手}/board-order`, 'PUT', { before: cards.待處理 }); await act(Lead, cards.決策, 'decide', { result: '乙' }); await act(Lead, cards.deferred, 'resume', {});
  const { version } = await ok(Lead, `/api/cards/${cards.進行中}`); await ok(Lead, `/api/cards/${cards.進行中.toLowerCase()} `, 'PATCH', { version, next: '小寫加空白也是同一張（#120）' });
  await act(Helper, cards.inReview, 'review', { result: 'pass', version: 'c'.repeat(40), roundId: w.waitingRound });
  assert.ok((await ok(Amy, `/api/search?q=${encodeURIComponent('查好了')}`)).messages.length); const next = await w.card(Amy, main, '升級後的卡'); assert.ok(Number(next.split('-')[1]) > Number(cards.archived.split('-')[1]), '卡號接著編');

  // 電腦：等著同意的啟動做完，開著的視窗回報關閉
  const pc = pcs.laptop, step = (name, body = {}) => ok(pc, `/api/launcher/jobs/${w.pending.id}/${name}`, 'POST', body);
  assert.deepEqual((await ok(pc, '/api/launcher/poll')).jobs.map(({ id }) => id), [w.pending.id]);
  await step('approval/claim'); await step('approval/accept', { generation: pc.generation }); await step('ack', { status: 'opened' }); await step('setup', { folder: pc.folder });
  await step('session', { key: sha('new window') }); await ok(pcs.desk, `/api/launcher/jobs/${w.window.id}/session`, 'POST', { key: w.window.key, closed: true });
  assert.equal((await ok(Amy, `/api/launcher/jobs/${w.pending.id}`)).status, 'opened'); await w.renew(Helper);

  await ok(pcs.spare, `/api/launcher/removals/${w.removal.removalId ?? (await ok(pcs.spare, '/api/launcher/poll')).removals[0].id}/ack`, 'POST'); // 取消登記的資料夾
  // 推播：訂閱和金鑰都是升級前的
  const isPush = ({ url, headers }) => url.startsWith('/fcm.googleapis.com/') && /^vapid t=/.test(headers.authorization); await post(Helper, main, '[需確認] 可以嗎？', { recipientIds: [Amy.id], replyFrom: [Amy.id] });
  await until('推播送到兩個裝置', async () => world.requests.slice(from).filter(isPush).length >= 2);

  // 流程：每一張停在不同階段的卡都走到最後
  const names = Object.keys(w.stages), stepOf = async (id, stepId) => (await ok(Lead, `/api/cards/${id}`)).workflow.steps.find(each => each.stepId === stepId);
  const finish = async (title, stage) => { for (const name of names.slice(names.indexOf(stage) + 1)) await w.stages[name](cards[title]); const { status } = await stepOf(cards[title], 'end'); assert.equal(status, 'done', title); };
  for (const stage of ['question', 'answered', 'restated', 'dev', 'look', 'half', 'call', 'pick', 'left', 'wait', 'end']) await finish(`流程：${stage}`, stage);
  await finish('流程：退回', 'dev');
  await act(Lead, cards['流程：暫停'], 'flow-pause', { paused: false }); await act(Lead, cards['提交：等同意'], 'steps/commit/protect', { choice: 'approve' }); await act(Amy, cards['提交：等同意'], 'steps', { stepId: 'commit', status: 'done' });
  await act(Ben, cards['流程：提醒'], 'steps/look2/decide', { conditionId: 'a', result: 'approve' }); assert.equal((await stepOf(cards['流程：提醒'], 'look2')).status, 'done', '旁邊的步驟有提醒也能同意（#137）');

  // 2.1.1 排著等重試的、送到一半主機停掉的：排程接手。金鑰是 2.1.1 加密的，要解得開
  await patch(Lead, cards.流程阻塞, { status: '待處理', statusReason: '再等等' }); await w.later(11 * MINUTE); await w.site.tick();
  await until('重試的呼叫', async () => (await stepOf(cards['流程：重試'], 'call')).auto.state === 'running'); await finish('流程：重試', 'call');
  await until('送到一半的有結果', async () => { const [{ state }] = await w.db('SELECT state FROM flow_runs WHERE id = $1', [w.cutRun]); if (state === 'sending') { await w.later(HOUR); await w.site.tick(); } return state !== 'sending'; });
  const isTold = ({ url }) => url.includes(encodeURIComponent('通知')); await until('通知送到', async () => world.requests.slice(from).some(isTold));
  const sent = world.requests.slice(from), called = sent.find(({ url }) => url.includes(encodeURIComponent('呼叫'))), told = sent.find(isTold);
  assert.equal(called.headers.authorization, `Bearer ${HOOK_SECRET}`); assert.match(called.url, /sig=query-secret/);
  assert.equal(told.headers['x-team'], HEADER_SECRET); assert.equal(told.headers['x-aigile-signature'], `sha256=${createHmac('sha256', HOOK_SECRET).update(`${told.headers['x-aigile-timestamp']}.${told.text}`).digest('hex')}`);

  // 雲端 AI：2.1.1 存的模型金鑰
  world.answers.push({ content: '升級後的雲端回答' }); await post(Amy, main, '@Cloudy 還在嗎', { recipientIds: [Cloudy.id], replyFrom: [Cloudy.id] });
  await until('雲端 AI 回答', async () => (await ok(Amy, '/api/messages?limit=20')).items.some(({ text }) => text.includes('升級後的雲端回答')));
  assert.equal(world.requests.findLast(({ url }) => url.startsWith('/v1')).headers.authorization, `Bearer ${MODEL_KEY}`);

  // 排程：完成七天的卡會封存。邀請新的人
  await w.verified(Boss); const invited = await ok(Boss, '/api/invites', 'POST', { name: 'Late', projects: [{ project: main }] }); assert.ok((await ok(null, '/api/auth/invite', 'POST', { token: invited.token, name: 'Late' })).token);
  await patch(Lead, next, { status: '已完成' }); for (let day = 0; day < 8; day++) { await w.later(24 * HOUR); await w.site.tick(); } await until('封存', async () => (await ok(Amy, `/api/cards/${next}`)).status === '已封存');
  // 八天後雲端 AI 還在：它的登入不會過期，重開也不會變成會過期
  world.answers.push({ content: '八天後的雲端回答' }); await post(Amy, main, '@Cloudy 八天了', { recipientIds: [Cloudy.id], replyFrom: [Cloudy.id] });
  await until('雲端 AI 八天後回答', async () => (await ok(Amy, '/api/messages?limit=20')).items.some(({ text }) => text.includes('八天後的雲端回答')));
  // 主人停用，他的電腦就不能用（#138）
  const catPc = await pairComputer(w, Cat, 'Cat PC'); await w.verified(Boss); await ok(Boss, `/api/participants/${Cat.id}/disable`, 'POST', {}); assert.equal(code(await call(catPc, '/api/launcher/me')), '401 LAUNCHER_DISABLED');
  await oversized(w);
}
/** 沒先說長度的過大請求：馬上回 413，別人照樣能寫（#125） */
async function oversized(w) {
  const { Lead } = w.people, answer = new Promise((resolve, reject) => {
    const request = http.request(`${w.site.url}/api/cards`, { method: 'POST', headers: { authorization: `Bearer ${Lead.token}`, 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, response => { response.resume().on('end', () => resolve(response.statusCode)); });
    request.on('error', reject).setTimeout(10_000, () => request.destroy(new Error('過大的請求沒有回應')));
    for (let i = 0; i < 30; i++) request.write('x'.repeat(16_384)); request.end();
  });
  const [status] = await Promise.all([answer, w.post(Lead, w.main, '同時發的')]); assert.equal(status, 413);
}

/** 第二個工作區：開了寫入之後可以接著用（2.1.1 在 PostgreSQL 上不行） */
export async function carryOnInTeam(w) {
  const { post, card, ok, teamAmy, teamProject } = w;
  await post(teamAmy, teamProject, '二區升級後的訊息'); await w.patch(teamAmy, w.cards.team, { title: '二區改過的卡' }); await card(teamAmy, teamProject, '二區的新卡');
  assert.ok(!(await ok(w.people.Amy, '/api/messages?limit=50')).items.some(({ text }) => text.includes('二區')), '不會出現在原本的工作區');
}
