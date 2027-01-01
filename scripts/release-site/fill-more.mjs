// 文件、知識庫、技能、電腦和視窗、推播、風格；第二個工作區；最後把時間往前走，讓該過期的過期。
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { VAR_USAGE } from '../../src/themes/theme-colors.ts';
import { DAY, MINUTE, ODD, sha } from './fill.mjs';

const text = value => new TextEncoder().encode(value);

// ==================== 文件、知識庫、技能 ====================
export async function fillLibrary(w) {
  const { ok, people: { Boss, Lead, Amy }, ais: { Bot, Helper }, main } = w, P = `/api/projects/${main}`;
  w.docs = {};
  const upload = async (who, name, content, more = '') => { const { doc } = await ok(who, `${P}/docs?name=${encodeURIComponent(name)}&declared=yes${more}`, 'POST', content); w.docs[name] = { id: doc.docId, sha: sha(content) }; return doc.docId; };
  const folder = async (name, parentId) => (await ok(Amy, `${P}/doc-folders`, 'POST', { name, parentId })).folder.folderId;
  const top = await folder('規格 📁'), inner = await folder('v1_100%', top);
  await upload(Amy, '計畫 plan.md', text(`# 計畫\n${ODD.emoji}\n${ODD.rtl}`), `&folderId=${inner}`);
  await upload(Amy, '大檔.txt', text('一行資料 0123456789\n'.repeat(60_000)));
  await upload(Lead, '手冊.md', text(`# 手冊\n\n## 部署\n部署前先備份資料庫。${ODD.pattern}\n\n## 回復\n${ODD.long}`), '&kb=1'); await upload(Lead, '只搜尋.txt', text('回復步驟：先停機'), '&kb=1&curate=0');
  const gone = await upload(Amy, '刪掉.txt', text('x')); await ok(Amy, `${P}/docs/${gone}`, 'DELETE'); delete w.docs['刪掉.txt'];
  await upload(Lead, '卡片附件.txt', text('附在卡上'), `&cardId=${w.cards.待處理}`);
  await ok(Lead, `${P}/kb/settings`, 'PUT', { aiId: Bot.id });
  for (let i = 0; i < 100 && (await w.db("SELECT 1 FROM docs WHERE in_kb = 1 AND kb_status NOT IN ('indexed', 'secret', 'failed')")).length; i++) await new Promise(resolve => setTimeout(resolve, 50));
  await ok(Lead, `${P}/kb/organize`, 'POST', { docIds: [w.docs['手冊.md'].id] });
  const page = (title, kind, more = {}) => ok(Bot, `${P}/kb/pages`, 'POST', { kind, title, summary: '摘要', body: `# ${title}\n${ODD.quotes}`, sources: [w.docs['手冊.md'].id], ...more });
  const first = await page('部署手冊', 'source'); await page('主題：備份', 'topic'); w.page = first.pageId ?? first.page?.pageId;
  await ok(Lead, `${P}/kb/pages/${w.page}/return`, 'POST', { reason: '補上回復' }); await ok(Bot, `${P}/kb/pages/${w.page}`, 'PATCH', { body: '# 部署手冊\n改好了' });

  const md = (name, more = '') => ({ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: "關於 ${name} 🎉"\n---\n${more}` }), skill = (who, files, more = {}) => ok(who, `${P}/skills`, 'POST', { files, ...more });
  await skill(Lead, [md('plain', ODD.pattern)]); await skill(Lead, [md('plain', '第二版')], { roles: ['PG'] });
  const risky = await skill(Amy, [md('risky'), { path: 'scripts/run.sh', text: 'echo 1' }]); await ok(Lead, `/api/skills/${risky.skillId}/review`, 'POST', { action: 'approve', note: '可以' });
  await skill(Amy, [md('waiting'), { path: 'scripts/run.sh', text: 'echo 2' }]); const no = await skill(Amy, [md('refused'), { path: 'scripts/run.sh', text: 'echo 3' }]); await ok(Lead, `/api/skills/${no.skillId}/review`, 'POST', { action: 'reject', note: '太危險' });
  const pack = await skill(Lead, [{ path: '.claude-plugin/plugin.json', text: '{"name":"pack"}' }, { path: 'skills/one/SKILL.md', text: 'x' }, { path: 'agents/helper.md', text: 'x' }]);
  await ok(Lead, `/api/my-ais/${Bot.id}/skills/${risky.skillId}`, 'PUT', { allow: true });
  await ok(Bot, '/api/me/skills'); await ok(Bot, `/api/me/skills/${risky.skillId}/files`); await ok(Bot, '/api/me/skills/sync-status', 'POST', { state: 'running', tool: 'claude' }); await ok(Bot, '/api/me/skills/installed', 'POST', { skillIds: [risky.skillId] });
  await ok(Boss, '/api/skills/shared', 'POST', { files: [md('shared-one')] }); await ok(Lead, `${P}/skills/shared/shared-one/use`, 'POST', { roles: ['PG'] });
  w.skills = [risky.skillId, pack.skillId];

  const styles = '/api/me/custom-styles', colors = Object.keys(VAR_USAGE), all = (back, front) => Object.fromEntries(colors.map(key => [key, /text|muted|active|mention|primary$/.test(key) && key !== '--primary-text' ? front : back]));
  await ok(Amy, styles, 'POST', { name: '森林 🌲', description: ODD.emoji, radius: 10, light: all('#ffffff', '#1f5f3f'), dark: all('#101010', '#e0ffe0') });
  await ok(Helper, '/api/me/online', 'POST', { sid: 'session-of-helper' }); await ok(Amy, `${styles}/generate`, 'POST', { prompt: '海洋', aiId: Helper.id });
}

// ==================== 電腦、視窗、推播 ====================
const CAPABLE = { 'x-aigile-local-consent': '1' };
export const pairComputer = async (w, who, name, folder = `D:/${name}/work`) => {
  const { otp } = await w.ok(who, '/api/launcher/otp', 'POST');
  const made = await w.ok(null, '/api/launcher/pair', 'POST', { otp, name, platform: 'win32', folderControl: 1, workspace: folder, machine: sha(name) });
  return { name, id: made.launcherId, token: made.token, generation: made.generation, folder, owner: who, headers: CAPABLE };
};
/** 從網頁按啟動，到電腦上開好視窗；stage 停在哪一步 */
export async function launch(w, pc, ai, stage = 'open') {
  const { ok } = w, step = (id, name, body = {}) => ok(pc, `/api/launcher/jobs/${id}/${name}`, 'POST', body);
  await ok(pc, '/api/launcher/poll');
  const { job: { id } } = await ok(pc.owner, `/api/my-ais/${ai.id}/launch`, 'POST', { launcherId: pc.id, folder: pc.folder, tool: 'codex' });
  if (stage === 'pending') return { id };
  await step(id, 'approval/claim'); await step(id, 'approval/accept', { generation: pc.generation }); await step(id, 'ack', { status: 'opened' });
  ai.token = /(?:^|\s)([\w-]{40,64})(?:\s|$)/m.exec(await step(id, 'setup', { folder: pc.folder, currentToken: ai.token }))[1];
  const key = sha(id); await step(id, 'session', { key });
  return { id, key };
}
export async function fillComputers(w) {
  const { ok, people: { Lead, Amy, Ben, Boss }, ais: { Bot, Helper } } = w;
  w.pcs = { desk: await pairComputer(w, Lead, '桌機 🖥️'), laptop: await pairComputer(w, Amy, 'Laptop'), old: await pairComputer(w, Ben, 'Old'), spare: await pairComputer(w, Ben, 'Spare') };
  const { spare } = w.pcs; await ok(spare, '/api/launcher/poll'); w.removal = await ok(Ben, `/api/launchers/${spare.id}/unregister-folder`, 'POST', { folder: spare.folder, generation: spare.generation, confirmedAiIds: [] });
  await ok(Ben, `/api/launchers/${w.pcs.old.id}/disable`, 'POST');
  const first = await launch(w, w.pcs.desk, Bot); await ok(w.pcs.desk, `/api/launcher/jobs/${first.id}/session`, 'POST', { key: first.key, closed: true });
  await w.later(MINUTE); w.window = await launch(w, w.pcs.desk, Bot);
  await ok(w.pcs.desk, '/api/launcher/scripts', 'POST', { scripts: [{ id: 'scr_abcdefgh12345678', name: '部署', projects: [w.main], timeoutSec: 60 }] });
  const cancelled = await launch(w, w.pcs.laptop, Helper, 'pending');
  await ok(Amy, `/api/my-ais/${Helper.id}/launch/${cancelled.id}`, 'DELETE');
  await w.call(null, '/api/launcher/pair', 'POST', { otp: 'AAAAAAAA', name: 'x', platform: 'x', workspace: 'x' }); // 猜錯一次

  // 推播訂閱：真的金鑰格式，網址是假的
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' }), { x, y } = publicKey.export({ format: 'jwk' });
  const keys = { p256dh: Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url'), auth: randomBytes(16).toString('base64url') };
  for (const device of [w.devices.phone, w.devices.laptop]) await ok(device, '/api/push', 'POST', { endpoint: `https://fcm.googleapis.com/fcm/send/${sha(device.token).slice(0, 20)}`, keys, label: '手機 📱' });
  await ok(Boss, '/api/ai-tools', 'PUT', { off: ['copilot'] });
}

// ==================== 第二個工作區 ====================
/** 2.1.1 在 PostgreSQL 上只能選取和讀取第二個工作區，不能寫；要用測試模式開的伺服器才填得進去，所以真的站多半沒有這些資料 */
export async function fillWorkspace(w) {
  const { ok, people: { Boss, Amy, Ben } } = w;
  await w.verified(Boss);
  w.team = (await ok(Boss, '/api/workspaces', 'POST', { name: 'Team 二區 %' })).id;
  const chief = { ...Boss, name: 'Boss@Team', workspace: w.team }, join = id => ok(chief, `/api/workspaces/${w.team}/members`, 'POST', { participantId: id });
  await join(Amy.id); await join(Ben.id);
  await ok(chief, `/api/participants/${Amy.id}/workspace-role`, 'PUT', { role: 'admin' });
  w.teamProject = (await ok(chief, '/api/projects', 'POST', { name: 'Shop' })).id; // 另一個工作區的同名專案，大小寫不同
  await ok(chief, `/api/projects/${w.teamProject}/members`, 'PUT', { memberIds: [Boss.id, Amy.id, Ben.id] });
  w.teamAmy = { ...Amy, name: 'Amy@Team', workspace: w.team }; w.chief = chief;
  await w.post(chief, w.teamProject, `二區的訊息 ${ODD.emoji}`); w.cards.team = await w.card(chief, w.teamProject, '二區的卡');
}

// ==================== 收尾 ====================
/** 過了一個多星期：附件、AI 的 Token 過期，完成的卡封存 */
export async function weekLater(w) {
  const { ais, people: { Boss } } = w;
  await w.later(8 * DAY); await w.site.tick();
  for (const ai of Object.values(ais)) if (!['Expired', 'Sleepy'].includes(ai.name)) await w.renew(ai);
  await w.verified(Boss);
}
export async function finishSite(w) {
  const { ok, people: { Boss, Lead, Amy, Gone, Off, Viewer }, ais } = w;
  await w.post(Lead, w.main, '剛剛的訊息'); await ok(ais.Helper, '/api/me/online', 'POST', { sid: 'session-of-helper' });
  await w.verified(Boss);
  await ok(Gone, '/api/leave', 'POST', {}); await ok(Boss, `/api/participants/${Off.id}/disable`, 'POST', {});
  w.resetLink = (await ok(Boss, `/api/participants/${Viewer.id}/reset-login`, 'POST', {}));
  for (const row of await w.db("SELECT proj_no, project FROM cards WHERE project = ANY($1)", [[w.archived, w.deleted]])) await w.patch(Boss, (await ok(Boss, `/api/cards?project=${row.project}`)).items[0].cardId, { status: '已完成' });
  await ok(Boss, `/api/projects/${w.archived}/archive`, 'POST', {}); await ok(Boss, `/api/projects/${w.deleted}/archive`, 'POST', {}); await ok(Boss, `/api/projects/${w.deleted}/delete`, 'POST', { confirmName: '刪掉的' });
  await ok(Boss, `/api/participants/${Amy.id}/intro`, 'PATCH', { edits: [{ field: 'business', value: '管理員寫的' }] });
  await ok(Lead, `/api/my-ais/${ais.Bot.id}/force-stop`, 'POST', {});
}
/** 升級前一刻才發、幾分鐘就過期的：配對碼、接入連結、等電腦按同意的啟動 */
export async function lastMinute(w) {
  const { ok, people: { Boss, Lead, Amy }, ais } = w;
  await w.call(null, '/api/auth/password', 'POST', { username: 'ben.site', password: 'wrong' });
  await ok(Amy, `/api/my-ais/${ais.Helper.id}/onboarding-link`, 'POST', { tool: 'claude' }).then(({ url }) => { w.setupLink = new URL(url).pathname; });
  await w.verified(Boss); w.invite = await ok(Boss, '/api/invites', 'POST', { name: 'Newbie', projects: [{ project: w.main }] });
  w.pairCode = (await ok(Amy, '/api/devices/pair-code', 'POST', {})).code; w.otp = (await ok(Lead, '/api/launcher/otp', 'POST')).otp;
  // API 產生不了的：主機上的救援指令寫的連結（2.1.1 的指令要在主機執行）
  w.rescue = 'rescue-token-of-the-host'; await w.db('INSERT INTO rescue_links (id, token_hash, participant_id, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)', ['rsc_site', sha(w.rescue), Boss.id, 'host', w.now, w.now + 15 * MINUTE]);
  // 還在做的電腦：一個視窗開著，一個等電腦按同意
  w.pending = await launch(w, w.pcs.laptop, ais.Helper, 'pending');
}
