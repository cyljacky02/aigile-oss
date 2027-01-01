// 用 2.1.1 自己的 API 把一個站填滿：人、AI、專案、訊息、卡片。流程和外面的連線在 fill-flows.mjs，文件、技能、電腦在 fill-more.mjs。
// w 是整個站的名冊，升級之後的檢查靠它知道誰有什麼、原本的密碼和金鑰是什麼。
import { createHash } from 'node:crypto';

export const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const PASSWORD = 'Site-password-1';
export const sha = text => createHash('sha256').update(text).digest('hex');
/** 奇怪但合法的內容 */
export const ODD = {
  emoji: '上線了 🎉👩‍💻🇹🇼 é vs é', rtl: 'مرحبا بالعالم — שלום עולם ‏(abc)‎', long: '很長的說明。'.repeat(300),
  pattern: "100% done_now $& $1 $' \\d+ C:\\new\\table", quotes: `"雙" '單' \`反\` <b>&amp;</b> {"a":1} {{card}} ?`, lines: '第一行 第二行 第三行\r\n\t第四行',
};

/** 建立名冊。site 是現在開著的伺服器，換一台時改掉就好 */
export function roster(site, db, now) {
  let sent = 0;
  const w = {
    site, db, now, people: {}, ais: {}, cards: {}, files: {}, secrets: {},
    ok: (...args) => w.site.ok(...args), call: (...args) => w.site.call(...args),
    /** 不重複的 requestId */
    id: () => `fill-${++sent}`,
    /** 時間往前走 */
    later: async ms => { w.now += ms; await w.site.setClock({ now: w.now }); },
    post: (who, project, text, more = {}) => w.ok(who, '/api/messages', 'POST', { project, text, requestId: w.id(), ...more }),
    card: async (who, project, title, more = {}) => (await w.ok(who, '/api/cards', 'POST', { project, type: '工作', title, requestId: w.id(), ...more })).cardId,
    patch: async (who, id, change) => w.ok(who, `/api/cards/${id}`, 'PATCH', { version: (await w.ok(who, `/api/cards/${id}`)).version, ...change }),
    act: (who, id, action, body = {}, method = 'POST') => w.ok(who, `/api/cards/${id}/${action}`, method, body),
    /** 管理員的敏感動作要先再輸入一次密碼 */
    verified: async who => { await w.ok(who, '/api/auth/reauth', 'POST', { password: who.password }); return who; },
    /** 重發 AI 的 Token（預設 7 天到期） */
    renew: async ai => { ai.token = (await w.ok(ai.owner, `/api/my-ais/${ai.id}/reissue`, 'POST')).token; },
  };
  return w;
}

const AI = { roleKey: 'PG', role: 'PG', duties: '寫程式', style: '簡短', autonomy: '小改直接做', mustConfirm: '上線前', handoff: '寫清楚' };
export async function newAi(w, owner, name, projects, more = {}) {
  const made = await w.ok(owner, '/api/my-ais', 'POST', { ...AI, name, projects, ...more });
  return w.ais[name] = { id: made.participantId, name, owner, token: made.token };
}

// ==================== 人、專案、設定 ====================
export async function fillPeople(w) {
  const { ok, people } = w;
  const join = async (name, { password, ...more } = {}) => {
    const { token, participant } = await ok(null, '/api/join', 'POST', { name, role: '', ...more });
    const person = people[name] = { id: participant.participantId, name, token, code: token };
    if (password) { Object.assign(person, { username: `${name.toLowerCase()}.site`, password: PASSWORD }); await ok(person, '/api/me/password', 'PUT', { username: person.username, newPassword: PASSWORD, newPasswordAgain: PASSWORD }); }
    return person;
  };
  // 新站的預設管理員：用主機設定的密碼登入、改帳密、走完引導
  const boss = people.Boss = { name: 'Boss', username: 'boss', password: PASSWORD };
  const first = await ok(null, '/api/auth/password', 'POST', { username: 'admin', password: w.adminPassword });
  Object.assign(boss, { id: first.participant.participantId, token: first.token });
  await ok(boss, '/api/me/password', 'PUT', { username: 'boss', currentPassword: w.adminPassword, newPassword: PASSWORD, newPasswordAgain: PASSWORD });
  boss.token = (await ok(null, '/api/auth/password', 'POST', { username: 'boss', password: PASSWORD })).token;
  await w.verified(boss);
  await ok(boss, '/api/me', 'PATCH', { name: 'Boss', avatar: '👑' });
  await ok(boss, '/api/setup-wizard/done', 'POST');
  await ok(boss, '/api/group', 'PUT', { name: 'A & B $& 團隊' });
  await ok(boss, '/api/group/settings', 'PUT', { openJoin: true });

  // ---------- 專案 ----------
  const project = async (name, more = {}) => (await ok(boss, '/api/projects', 'POST', { name, ...more })).id;
  w.main = (await ok(boss, '/api/projects')).items[0].id;
  await ok(boss, `/api/projects/${w.main}`, 'PATCH', { name: '平台', description: `"雙" '單' <b> {{card}} ? $& 🎉` });
  w.lower = await project('shop'); w.upper = await project('Shop%_X'); // 大小寫、萬用字元
  w.hidden = await project('機密'); w.archived = await project('舊案'); w.deleted = await project('刪掉的'); w.open = await project('開放報名');
  await ok(boss, `/api/projects/${w.main}/slug`, 'PUT', { slug: 'platform' });
  await ok(boss, `/api/projects/${w.main}/code`, 'PUT', { code: 'PLAT' }); await ok(boss, `/api/projects/${w.main}/code`, 'PUT', { code: 'CORE' }); // 舊代號還找得到卡片
  await ok(boss, `/api/projects/${w.hidden}/visibility`, 'PUT', { visibility: 'private' });
  await ok(boss, `/api/projects/${w.open}/join-settings`, 'PUT', { open: true, note: '歡迎' }); await ok(boss, `/api/projects/${w.open}/visibility`, 'PUT', { visibility: 'open' });
  await ok(boss, `/api/projects/${w.main}/preference`, 'PUT', { starred: true });
  for (const id of [w.main, w.lower]) await ok(boss, `/api/projects/${id}/dm`, 'PUT', { on: true });
  const PATH = '/api/workspace/project-templates', statuses = [['待處理', 'gray'], ['進行中', 'blue'], ['已完成', 'green']].map(([category, color]) => ({ name: `${category} 🎯`, category, color }));
  await ok(boss, PATH, 'POST', { name: '我們的範本', visibility: 'review', statuses });
  await ok(boss, `/api/projects/${w.main}/statuses`, 'POST', { name: '測試中', category: '進行中', color: 'blue' });

  // ---------- 人 ----------
  for (const name of ['Lead', 'Amy', 'Ben']) await join(name, { password: true });
  for (const name of ['Cat', 'Viewer', 'Gone', 'Off', 'Outsider']) await join(name); // 只有登入碼
  const { Lead, Amy, Ben, Cat, Viewer, Gone, Off } = people, all = [w.main, w.lower, w.upper];
  for (const person of [Lead, Amy, Ben, Cat, Viewer, Gone, Off]) await ok(boss, `/api/participants/${person.id}/projects`, 'PUT', { projects: all });
  await ok(boss, `/api/participants/${Lead.id}/projects`, 'PUT', { projects: [...all, w.hidden, w.archived] });
  await ok(boss, '/api/members/matrix', 'PUT', { changes: [{ id: Lead.id, leaderOf: [w.main, w.hidden] }, { id: Viewer.id, readOnlyIn: [w.main] }, { id: Cat.id, crossRole: true }] });
  await ok(boss, `/api/participants/${Amy.id}/project-roles`, 'PUT', { roles: { [w.main]: '設計 UI', [w.lower]: 'PO' } });

  await ok(Lead, `/api/projects/${w.main}/member-intros/${Ben.id}`, 'PATCH', { role: 'QA', responsibility: ODD.quotes });

  // 其他裝置：配對碼登入、登入碼登入、登出的
  const on = async (who, method, body, agent) => ({ ...who, token: (await w.ok(null, `/api/auth/${method}`, 'POST', body, { 'user-agent': agent })).token });
  w.devices = {
    phone: await on(Amy, 'pair', { code: (await ok(Amy, '/api/devices/pair-code', 'POST', {})).code }, 'Mozilla/5.0 (iPhone; CPU iPhone OS 17 like Mac OS X) Version/17 Mobile Safari/604'),
    laptop: await on(Amy, 'password', { username: 'amy.site', password: PASSWORD }, 'Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537 Edg/120'),
    byCode: await on(Cat, 'code', { code: Cat.code }, 'curl'), gone: await on(Ben, 'password', { username: 'ben.site', password: PASSWORD }, 'x'),
  };
  await ok(w.devices.gone, '/api/auth/logout', 'POST', {});
  await ok(Cat, '/api/me/login-code', 'POST', {}).then(({ code }) => { Cat.code = Cat.token = code; });

  await ok(Amy, '/api/me/prefs', 'PUT', { style: 'b', onboard: { dismissed: true } });
  await ok(Amy, '/api/me/intro', 'PATCH', { edits: [{ field: 'contact', value: ODD.emoji }, { field: 'skills', value: ODD.rtl }] });
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]), png2 = png.with(11, 2);
  await ok(Amy, '/api/me/avatar', 'PUT', png); await ok(Amy, '/api/me/avatar', 'PUT', png2);

  // ---------- AI ----------
  const bot = await newAi(w, Lead, 'Bot', all), helper = await newAi(w, Amy, 'Helper', all);
  await newAi(w, Ben, 'Sleepy', [w.main]); await newAi(w, Ben, 'Expired', [w.main]); await newAi(w, Ben, 'Revoked', [w.main], { roleKey: 'custom', role: '測試員' });
  await ok(Ben, `/api/my-ais/${w.ais.Sleepy.id}/disable`, 'POST');
  const old = w.ais.Revoked.token; await w.renew(w.ais.Revoked); w.secrets.revokedToken = old;
  await ok(Amy, `/api/my-ais/${helper.id}/avatar`, 'PUT', png);
  await ok(Lead, `/api/my-ais/${bot.id}/grants`, 'PUT', { items: ['deploy'], until: 'quarter' });
  await ok(bot, '/api/me/runtime', 'POST', { transport: 'connected', session: 'ready' }); await ok(bot, '/api/me/model', 'PUT', { model: 'claude-opus-2' });
  await ok(bot, '/api/me/online', 'POST', { sid: 'session-of-bot' }); await ok(helper, '/api/me/online', 'POST', { sid: 'session-of-helper' }); await ok(bot, '/api/me/wake', 'POST', {});
  await ok(helper, '/api/me/wake-cap', 'POST', { kind: '每天', max: 3, pending: 4, until: new Date(w.now + DAY).toISOString() });
  await ok(bot, '/api/me/state', 'PUT', { currentTask: { title: ODD.emoji, status: '進行中' }, nextStep: '寫測試' });
  await ok(bot, `/api/participants/${Amy.id}/intro/suggestions`, 'POST', { field: 'responsibility', project: w.main, value: '負責畫面', reason: ODD.quotes });
  const role = await ok(bot, '/api/role-proposals', 'POST', { project: w.main, key: 'DOC', role: '文件', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x', requestId: w.id() });
  await ok(Lead, `/api/role-proposals/${role.proposalId}/create`, 'POST', {});
  await ok(Lead, `/api/projects/${w.main}/roles/DOC`, 'PUT', { role: '文件 📄' });
  await ok(helper, `/api/avatar-proposals`, 'POST', png);

  // ---------- 邀請：沒用的、用過的、取消的、過期的；重設登入；申請加入 ----------
  const invite = async (name, more) => (await ok(boss, '/api/invites', 'POST', { name, projects: [{ project: w.main, role: 'viewer', title: 'QA' }], ...more }));
  await invite('Forgotten', { ttl: '7d' }); await invite('Brief', { ttl: '15m' });
  const used = await invite('Ivy'); people.Ivy = { name: 'Ivy', username: 'ivy.site', password: PASSWORD };
  const ivy = await ok(null, '/api/auth/invite', 'POST', { token: used.token, name: 'Ivy', username: 'ivy.site', password: PASSWORD, passwordAgain: PASSWORD });
  Object.assign(people.Ivy, { id: ivy.participant.participantId, token: ivy.token });
  await ok(boss, `/api/invites/${(await invite('Nobody')).invite.id}/cancel`, 'POST', {});
  await w.ok(people.Outsider, `/api/projects/${w.open}/join`, 'POST');
  await ok(people.Outsider, `/api/projects/${w.main}/join-requests`, 'POST', { note: ODD.rtl });
  await ok(boss, '/api/workspace/settings', 'PUT', { createProjects: 'approval' });
  const asks = '/api/project-creation-requests', ask = async name => (await ok(Amy, asks, 'POST', { requestId: w.id(), name, reason: ODD.pattern })).id;
  w.request = await ask('想開的案'); await ok(boss, `${asks}/${await ask('准的案')}/approve`, 'POST', {}); await ok(boss, `${asks}/${await ask('不准的案')}/reject`, 'POST', { reason: '太多了' });
}

// ==================== 訊息、附件 ====================
export async function fillMessages(w) {
  const { ok, post, people: { Boss, Lead, Amy, Ben, Cat, Viewer }, ais: { Bot, Helper }, main } = w;
  for (const [i, text] of [...Object.values(ODD), '早安', '進度如何？', '部署完成', '會議改到三點'].entries()) {
    await post([Amy, Lead, Ben][i % 3], i % 4 ? main : w.lower, text); await w.later(7 * MINUTE);
  }
  const asked = await post(Amy, main, `@Bot 請看一下 ${ODD.pattern}`, { recipientIds: [Bot.id], replyFrom: [Bot.id] });
  await post(Bot, main, '看過了，沒問題。', { replyToMessageId: asked.messageId });
  await post(Lead, main, '@所有人 明天放假', { audience: 'all' });
  await post(Lead, main, '知會一下', { recipientIds: [Amy.id, Bot.id], replyFrom: [] });
  w.openAsk = (await post(Bot, main, '[需確認] 問題1：要不要換資料庫？\n選項：\nA. 換\nB. 不換', { recipientIds: [Lead.id], replyFrom: [Lead.id] })).messageId;
  const closed = await post(Bot, main, '[需確認] 可以刪舊檔嗎？', { recipientIds: [Lead.id], replyFrom: [Lead.id] });
  await ok(Lead, `/api/decisions/${closed.messageId}/resolve`, 'POST', {});
  w.askedHelper = (await post(Ben, main, '@Helper 幫我查一下', { recipientIds: [Helper.id], replyFrom: [Helper.id] })).messageId;
  const pending = (await ok(Bot, '/api/notifications?status=pending&limit=50')).items;
  await ok(Bot, '/api/notifications/ack', 'POST', { notificationIds: pending.slice(0, 2).map(each => each.notificationId) });
  await ok(Lead, '/api/dm', 'POST', { aiId: Bot.id, text: ODD.rtl, requestId: w.id() }); await ok(Bot, '/api/dm', 'POST', { text: '收到 👍', requestId: w.id() });
  await ok(Boss, '/api/messages', 'POST', { project: w.hidden, text: '機密訊息', requestId: w.id() });

  // 刪掉、復原
  const [one, two] = [await post(Amy, main, '要刪的'), await post(Amy, main, '刪了又復原')];
  for (const { messageId } of [one, two]) await ok(Amy, `/api/messages/${messageId}`, 'DELETE');
  await ok(Amy, `/api/messages/${two.messageId}/restore`, 'POST', {}); w.deletedMessage = one.messageId;

  // 附件：各種大小；之後會過期的先放，保存 30 天的後放
  const bytes = size => Uint8Array.from({ length: size }, (_, i) => 97 + (i * 7) % 26);
  const upload = async (who, name, content, more = '') => (await ok(who, `/api/files?name=${encodeURIComponent(name)}&declared=true&project=${encodeURIComponent(main)}${more}`, 'POST', content));
  await upload(Amy, '會過期.txt', bytes(50));
  await w.verified(Boss); await ok(Boss, '/api/platform/settings', 'PUT', { fileTtlHours: 720 });
  for (const [name, size] of [['小.txt', 1], ['剛好一塊.txt', 512 * 1024], ["a%b_c'd.txt", 700_001]]) { const { file } = await upload(Amy, name, bytes(size)); w.files[name] = { id: file.fileId, sha: sha(bytes(size)) }; }
  const pair = []; for (const name of ['一.txt', '二.txt']) pair.push((await upload(Ben, name, bytes(300), '&post=false')).file.fileId);
  await post(Ben, main, '兩個檔', { fileIds: pair });
  const gone = await upload(Ben, '刪掉.txt', bytes(30)); await ok(Ben, `/api/files/${gone.file.fileId}`, 'DELETE');
  await ok(Cat, '/api/messages?limit=5'); await ok(Viewer, '/api/messages?limit=5');

  // 整個專案的訊息清空，再復原；另一次清空不復原
  await post(Boss, w.upper, '清掉的一'); await post(Boss, w.upper, '清掉的二'); await w.verified(Boss);
  const clear = () => ok(Boss, `/api/projects/${w.upper}/messages/clear`, 'POST', { confirmName: 'Shop%_X' });
  await clear(); const [{ id, clearId = id }] = (await ok(Boss, '/api/message-clears')).items; await ok(Boss, `/api/message-clears/${clearId}/restore`, 'POST', {});
  await clear(); await post(Boss, w.upper, '清空之後的');
}

// ==================== 卡片 ====================
export async function fillCards(w) {
  const { ok, card, patch, act, cards, people: { Boss, Lead, Amy }, ais: { Bot, Helper }, main } = w;
  for (const status of ['待整理', '待處理', '進行中', '待確認', '受阻', '已完成']) {
    const id = cards[status] = await card(Lead, main, `${status} ${ODD.emoji}`, { ownerId: Bot.id, reason: ODD.lines, criteria: ODD.pattern, next: '下一步' });
    await patch(Lead, id, { status, statusReason: '試試', ...(status === '受阻' ? { blocker: '等廠商', waitForId: Amy.id } : {}) });
    await w.later(3 * MINUTE);
  }
  const more = { priority: '高', ownerId: Amy.id };
  for (const type of ['阻塞', '決策', '人類紀錄']) cards[type] = await card(Lead, main, `${type} ${ODD.quotes}`, { type, ...more, ...(type === '決策' ? { ownerId: Lead.id, options: ['甲', '乙'], deciderId: Lead.id, reason: '要選一個' } : {}) });
  await act(Lead, cards.人類紀錄, 'notes', { text: ODD.rtl });
  cards.decided = await card(Lead, main, '決定過的', { type: '決策', ownerId: Lead.id, options: ['甲', '乙'], reason: '要選一個' });
  await act(Lead, cards.decided, 'decide', { version: (await ok(Lead, `/api/cards/${cards.decided}`)).version, result: '甲' });
  cards.deferred = await card(Lead, main, '延後的', { type: '決策', ownerId: Lead.id, options: ['甲', '乙'], reason: '要選一個' });
  await act(Lead, cards.deferred, 'defer', { version: (await ok(Lead, `/api/cards/${cards.deferred}`)).version, reason: '下週再說' });

  // 母子、關聯、上線版本
  cards.parent = await card(Lead, main, '母卡'); cards.child = await card(Lead, main, '子卡', { parent: cards.parent, ownerId: Bot.id }); cards.grandchild = await card(Lead, main, '孫卡', { parent: cards.child });
  await act(Lead, cards.child, 'links', { kind: 'blockedBy', cardId: cards.待處理 }); await act(Lead, cards.parent, 'links', { kind: 'related', cardId: cards.進行中 });
  cards.release = await card(Lead, main, '9.9.0 上線'); const version = async id => (await ok(Lead, `/api/cards/${id}`)).version;
  await act(Lead, cards.release, 'release', { version: await version(cards.release), isRelease: true }, 'PUT');
  for (const id of [cards.child, cards.進行中]) await act(Lead, id, 'release', { version: await version(id), releaseCardId: cards.release }, 'PUT');
  // 卡上的討論、交接、接手、退回、驗收、上傳的圖
  await w.post(Bot, main, `[接單] ${cards.進行中} 我來`, { cardId: cards.進行中 }); await w.post(Bot, main, `[進度] ${cards.進行中} 一半了 ${ODD.emoji}`); await act(Lead, cards.進行中, 'messages', { messageId: w.openAsk });
  cards.handed = await card(Lead, main, '交接過的', { ownerId: Bot.id, status: '進行中' });
  await act(Bot, cards.handed, 'handover', { toId: Helper.id, progress: '做了一半', nextStep: '補測試', version: await version(cards.handed) });
  cards.verified = await card(Lead, main, '驗收過的', { ownerId: Bot.id }); await patch(Bot, cards.verified, { status: '已完成' }); await act(Lead, cards.verified, 'verify', { version: await version(cards.verified) });
  cards.rejected = await card(Lead, main, '退回的', { ownerId: Bot.id, status: '進行中' }); await act(Bot, cards.rejected, 'handover', { toId: Lead.id, progress: '做完了', nextStep: '請驗收' }); await act(Lead, cards.rejected, 'reject', { reason: ODD.quotes, version: await version(cards.rejected) });
  cards.lower = await card(Amy, w.lower, 'shop 的卡'); cards.hidden = await card(Boss, w.hidden, '機密卡');
  for (const [id, title] of [[w.archived, '封存專案的卡'], [w.deleted, '刪掉專案的卡']]) { await w.post(Boss, id, `${title} 的訊息`); await card(Boss, id, title); }
  cards.人手 = await card(Lead, main, '人負責的卡', { ownerId: Amy.id });
  await ok(Lead, `/api/cards/${cards.待處理}/board-order`, 'PUT', {}); await ok(Lead, `/api/cards/${cards.parent}/board-order`, 'PUT', { after: cards.待處理 });

  // 建議：等著的、採用的、略過的
  const suggest = body => ok(Bot, '/api/suggestions', 'POST', { requestId: w.id(), why: ODD.pattern, ...body });
  await suggest({ kind: 'create', project: main, title: 'AI 建議的卡', ownerId: Helper.id }); const [yes, no] = [await suggest({ kind: 'create', project: main, title: '採用的建議', ownerId: Helper.id }), await suggest({ kind: 'status', cardId: cards.人手, status: '進行中' })];
  await ok(Lead, `/api/suggestions/${yes.suggestionId}/apply`, 'POST', {}); await ok(Lead, `/api/suggestions/${no.suggestionId}/skip`, 'POST', {});
  // 卡片範本、刪掉的範本
  await ok(Lead, `/api/projects/${main}/card-templates`, 'POST', { name: '錯誤回報', type: '工作', titlePrefix: '[錯誤] ', reason: '步驟：', ownerId: null });

  // API 產生不了的：更早版本留下的狀態名稱（現在的程式讀得到，但不會再寫）
  for (const status of ['已取消']) { const id = cards[status] = await card(Lead, main, `以前的狀態 ${status}`); await w.db(`UPDATE cards SET status = $1 WHERE proj_no = $2 AND project = $3`, [status, Number(id.split('-')[1]), main]); }
  cards.archived = await card(Lead, main, '封存的'); await patch(Lead, cards.archived, { status: '已完成' });
}
