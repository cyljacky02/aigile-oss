// 升級前後問同樣的問題：每一種人、每一支讀取用的 API，答案要一樣。
import fs from 'node:fs';
import path from 'node:path';
import { sha } from './fill.mjs';
import { ROOT } from './server.mjs';

/** 不比的讀取 API 和原因 */
export const SKIPPED = {
  '/api/live': '即時通道，不會結束', '/api/launcher/events': '即時通道，不會結束',
  '/api/setup/:key': '一次性連結，after.mjs 會用', '/api/my-ais/:id/onboarding': '讀了會換掉 AI 的 Token，after.mjs 會用',
  '/api/admin/update-check': '會連 GitHub，測試關掉', '/api/admin/backup': '備份另外比', '/api/admin/backup/rows': '備份另外比', '/api/admin/backup/doc': '備份另外比',
  '/api/releases': '版本說明，每一版本來就不同', '/api/flows': '說明文件，每一版本來就不同',
};
const q = encodeURIComponent;

/** 每一種人要看的網址。回傳 [[誰, 網址], …]。下載檔案會留紀錄，改變下一個人看到的，所以不在這裡，after.mjs 逐位元組比 */
export async function pagesOf(w) {
  const { people, ais, db } = w, { Boss, Lead, Amy, Ben, Cat, Ivy, Outsider, Off } = people, { Bot, Helper } = ais;
  const ids = async (sql, ...args) => (await db(sql, args)).map(row => Object.values(row)[0]);
  const projects = await ids('SELECT id FROM projects ORDER BY rowid'), day = 86_400_000, at = ms => q(new Date(w.now + ms).toISOString());
  const list = [
    '/api/health', '/api/group', '/api/group/settings', '/api/group/events?limit=100', '/api/roles', '/api/feedback-config', '/api/ai-tools', '/api/file-ttl', '/api/me', '/api/me?brief=1',
    '/api/me/notices', '/api/me/password', '/api/me/login-code', '/api/me/intro', '/api/me/avatar/prev', '/api/me/custom-styles', '/api/me/custom-styles/job', '/api/me/delegation', '/api/me/directory-identity',
    '/api/me/reconnect', '/api/me/watcher-env', '/api/me/state', '/api/me/skills', '/api/devices', '/api/dm', '/api/dm/summary', '/api/my-ais', '/api/my-ais?count=1', '/api/launcher', '/api/push',
    '/api/participants', '/api/participants/disabled', '/api/roster', '/api/team-status', '/api/response-items', '/api/response-items/closed', '/api/reviews/mine', '/api/suggestions', '/api/suggestions?state=all',
    '/api/notifications', '/api/notifications?status=acked', '/api/notifications?status=all&order=desc', '/api/notifications/count?wake=1', '/api/messages', '/api/messages?limit=100&brief=1', '/api/messages?span=24', '/api/message-clears',
    '/api/projects', '/api/projects/deleted', '/api/projects/deleted?expired=1', '/api/project-deletions', '/api/joinable-projects', '/api/join/projects', '/api/join-requests', '/api/invites', '/api/invites?status=pending',
    '/api/project-creation-requests?scope=mine', '/api/project-creation-requests?scope=review', `/api/project-creation-requests/${w.request}`, '/api/workspace/settings', '/api/workspace/delete-policy', '/api/workspace/project-templates', '/api/workspaces', `/api/workspaces/${w.team}/member-candidates`,
    '/api/cards', '/api/cards?status=open&order=board', '/api/cards?include=archived&limit=200', '/api/cards?column=待確認', '/api/cards?status=已封存', '/api/cards?type=人類紀錄', `/api/cards?since=${at(-20 * day)}`, `/api/cards?owner=${Bot.id}&brief=1`,
    '/api/files', '/api/files/audit', '/api/skills', '/api/skill-templates', '/api/skill-sync', '/api/flow-qa', '/api/flow-v2/delegated', '/api/flow-v2/overdue', '/api/flow-ext/templates', '/api/cloud-ai/busy', '/api/cloud-ai/options', '/api/theme-jobs/pending',
    '/api/audit-log', '/api/audit-log?limit=5', '/api/platform/settings', '/api/platform/access-shadow', '/api/platform/directory-identity?login=x', '/api/admin/realtime', '/api/admin/demo', '/api/admin/launcher-pair-alert', '/api/admin/backup/status', '/api/admin/model-connections', '/api/nothing-here',
  ];
  const inProject = ['/members', '/member-intros', '/statuses', '/events?limit=100', '/workflow', '/workflow/templates', '/flow-warning?recent=1', '/approval-rules', '/review-settings', '/card-templates', '/batches', '/flow-ext', '/flow-ext/deliveries', '/flow-ai', '/flow-ai/ask', '/flow-ai/history', '/flow-ai/history/x', '/model-connections',
    '/docs', '/docs?limit=3&sort=updated', '/docs?q=%25', '/kb/pages', '/kb/settings', '/kb/search?q=部署', '/skills', '/card-timing', `/timeline?from=${at(-25 * day)}&to=${at(day)}`, `/card-stats?days=${[-9, -8, -1, 0].map(n => new Date(w.now + n * day).toISOString().slice(0, 10)).join(',')}`, '/delete-preview', '/purge-preview', '/messages/clear-preview'];
  // 搜尋一個人一分鐘只能十次，次數存在資料庫；時鐘停著，升級前後加起來不能超過，所以每個人輪流問五種
  const searches = [`/api/search?q=${q('部署')}`, `/api/search?q=${q('100%')}`, `/api/search?q=${q('now_')}`, `/api/search/messages?q=${q('\\d+')}`, `/api/search/messages?q=${q('🎉')}`, `/api/cards?q=${q('CORE-3')}`, `/api/cards?q=${q('"雙" \'單\'')}`, `/api/search?q=${q('עולם')}&only=messages`];
  let turn = 0;
  const own = () => [...Array.from({ length: 5 }, () => searches[turn++ % searches.length]), ...[w.lower, w.main].flatMap(id => [`/api/messages?project=${id}&limit=50`, `/api/cards?project=${id}&status=open&order=board`, `/api/team-status?project=${id}`, `/api/response-items?project=${id}`])];

  const cards = [];
  for (const id of projects) cards.push(...((await w.call(Boss, `/api/cards?project=${id}&include=archived&limit=200`)).body.items ?? []).map(({ cardId }) => cardId));
  const connections = await ids("SELECT id FROM flow_deliveries ORDER BY rowid LIMIT 12"), batches = await ids('SELECT id FROM batches'), pages = await ids('SELECT id FROM kb_pages'), docs = await ids('SELECT id FROM docs'), skills = await ids('SELECT id FROM skills');
  const messages = await ids('SELECT id FROM messages ORDER BY seq LIMIT 40'), questions = (await ids("SELECT seq FROM card_step_events WHERE ev IN ('ask', 'restate') AND condition_id = 'q'")).map(seq => `q_${seq}`);
  const steps = await ids("SELECT DISTINCT card_seq FROM card_flows"), everyone = [...Object.values(people), ...Object.values(ais)].map(each => each.id);
  const detail = [
    ...cards.flatMap((id, i) => [`/api/cards/${id}`, ...(i % 4 ? [] : [`/api/cards/${id}?brief=1`, `/api/cards/${id}/links`, `/api/cards/${id}/release-options`])]), '/api/cards/PLAT-3', '/api/cards/core-3', `/api/cards?parent=${w.cards.parent}`,
    ...messages.flatMap((id, i) => [`/api/messages/${id}`, ...(i % 8 ? [] : [`/api/messages/${id}/around?n=5`])]), `/api/messages/${w.deletedMessage}`,
    ...docs.map(id => `/api/projects/${w.main}/docs/${id}/text?limit=2`), '/api/files/nope', `/api/projects/${w.main}/docs/nope`,
    ...pages.map(id => `/api/projects/${w.main}/kb/pages/${id}`), ...skills.flatMap(id => [`/api/skills/${id}`, `/api/me/skills/${id}/files`]), ...batches.map(id => `/api/projects/${w.main}/batches/${id}`), ...connections.map(id => `/api/projects/${w.flow}/flow-ext/deliveries/${id}`),
    ...questions.map(id => `/api/flow-qa/${id}`), `/api/cards/${w.cards.passed}/review-changes/${w.round}`, `/api/cards/${w.cards.inReview}/review-changes/${w.waitingRound}`, ...(steps.length ? [`/api/cards/${w.cards['流程：look']}/steps/look/people`, `/api/cards/${w.cards['流程：dev']}/steps/look/people`] : []),
    ...everyone.flatMap(id => [`/api/avatars/${id}`, `/api/participants/${id}/state`, `/api/participants/${id}/intro`, `/api/participants/${id}/card-timing?project=${w.main}`]), ...[Bot, Helper, ais.Cloudy].flatMap(({ id }) => [`/api/my-ais/${id}/grants`, `/api/my-ais/${id}/skills`, `/api/my-ais/${id}/avatar/prev`, `/api/dm?aiId=${id}`]),
    ...(await ids("SELECT id FROM avatar_proposals")).map(id => `/api/avatar-proposals/${id}/image`), `/api/launcher/jobs/${w.window.id}`, `/api/launcher/jobs/${w.pending.id}`, ...Object.values(w.pcs).map(({ id }) => `/api/launchers/${id}/folder-request`), '/api/me/delegation/x/history',
  ];
  const teamWide = ['/api/me', '/api/projects', '/api/roster', '/api/participants', '/api/messages', '/api/cards', '/api/workspaces', '/api/audit-log', '/api/workspace/settings', '/api/workspace/delete-policy', '/api/response-items', '/api/team-status', `/api/cards/${w.cards.team}`, `/api/projects/${w.teamProject}/members`, '/api/file-ttl', '/api/invites'];

  const result = [];
  const visit = (who, ...lists) => { for (const url of lists.flat()) result.push([who, url]); };
  const everywhere = projects.flatMap(id => inProject.map(rest => `/api/projects/${id}${rest}`));
  visit(null, list); visit({ name: '亂寫的 Token', token: 'dv_nope' }, '/api/me');
  for (const who of [Boss, Lead, Amy, Ivy, Helper]) visit(who, list, own(), everywhere, detail);
  for (const who of [Ben, Cat, Outsider, Bot]) visit(who, list, own(), everywhere.filter((_, i) => i % 5 === 0));
  for (const who of [Off, { ...ais.Expired, name: 'Expired' }, { name: '換掉的 Token', token: w.secrets.revokedToken }]) visit(who, '/api/me', '/api/cards', '/api/messages');
  for (const who of [w.chief, w.teamAmy]) visit(who, teamWide);
  for (const pc of [w.pcs.desk, w.pcs.laptop, w.pcs.old]) visit({ ...pc, name: `電腦 ${pc.name}` }, '/api/launcher/me', '/api/launcher/poll', '/api/me');
  return result;
}

/** 這一版每一支寫死的讀取 API 都要問到，不然要寫原因：之後加的 API 才不會漏掉 */
export function unvisited(pages) {
  const asked = pages.map(([, url]) => url.replace(/\?.*/, '')), missing = [];
  for (const file of fs.readdirSync(path.join(ROOT, 'src')).filter(name => name.endsWith('.ts')))
    for (const [, route] of fs.readFileSync(path.join(ROOT, 'src', file), 'utf8').matchAll(/\.get\(\s*"(\/api\/[^"]+)"/g)) {
      const pattern = new RegExp(`^${route.replace(/:\w+/g, '[^/]+')}$`);
      if (!SKIPPED[route] && !asked.some(url => pattern.test(url))) missing.push(`${file} ${route}`);
    }
  return missing;
}

/** 每個人先來一次，上線時間和在線狀態就都是現在 */
export const signIn = (site, pages) => Promise.all([...new Set(pages.map(([who]) => who))].map(async who => { await site.call(who, '/api/me'); if (who?.token?.startsWith('lk_')) await site.call(who, '/api/launcher/poll'); }));

/** 全部問一次，一次幾個同時 */
export async function visitAll(site, pages, width = 8) {
  const answers = new Map(), queue = pages.values();
  await Promise.all(Array.from({ length: width }, async () => {
    for (const [who, url] of queue) {
      const { status, body, bytes, headers } = await site.call(who, url), type = headers.get('content-type');
      answers.set(`${who?.name ?? '沒登入'} ${url}`, { status, type, body: type?.includes('json') ? body : `${bytes.length} bytes ${sha(bytes)}` });
    }
  }));
  return answers;
}

/** 兩個值哪裡不同，每處一項 [路徑, 之前, 之後]；物件的欄位順序不算。isWhole：這個路徑整個比，不往下拆 */
export function differences(before, after, at = '', isWhole = () => false) {
  if (before === after) return [];
  if (isWhole(at)) return JSON.stringify(before) === JSON.stringify(after) ? [] : [[at, before, after]];
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object' || Array.isArray(before) !== Array.isArray(after)) return [[at, before, after]];
  if (Array.isArray(before) && before.length !== after.length) return [[`${at}.length`, before.length, after.length]];
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(key => differences(before[key], after[key], `${at}.${key}`, isWhole));
}
