// 這一版故意跟 2.1.1 不同的答案。每一條都要說明原因、說清楚從什麼變成什麼，而且一定要真的出現；沒列在這裡的不同都算問題。
const NONE = undefined, has = (before, after) => (a, b) => a === before && b === after;
const SCRIPT = /^[0-9a-f]{64}$/, sorted = list => list.map(each => canonical(each)).sort().join();
/** 欄位順序不同也算一樣 */
const canonical = value => JSON.stringify(value, (_, inner) => (inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort()) : inner));

/** page、at：網址和欄位；is：改變前後要符合；sometimes：不一定每次都碰得到 */
export const EXPECTED = [
  { why: '託管模式拿掉了（a24c49e），不再回 hosted、customUrl', page: /\/model-connections$/, at: /^\.body\.(hosted|customUrl)$/, is: (a, b) => typeof a === 'boolean' && b === NONE },
  { why: '託管模式拿掉了（a24c49e），不再回 hosted', page: /\/flow-ai$/, at: /^\.body\.hosted$/, is: has(false, NONE) },
  { why: 'Supabase 即時通道拿掉了（38e2ffb），不再回原因', page: /\/admin\/realtime$/, at: /^\.body\.reason$/, is: has(null, NONE) },
  { why: '模型設定只列自己工作區的專案（#138）：少了第二個工作區的那一個', page: /\/admin\/model-connections$/, at: /^\.body\.projects\.length$/, is: (a, b) => a - b === 1 },
  { why: '唯讀的專案、別的工作區的模型不拿來做風格（#138）', page: /^(Ivy|Boss@Team|Amy@Team) \/api\/me/, at: /\.(hasCloudAi|aiThemeReady)$/, is: has(true, false) },
  { why: 'API 自己標的 untrusted_content 也留著（#138）：成員自介、風格要求', page: /^(Bot|Helper) \/api\/(team-status|theme-jobs\/pending)/, at: /^\.body\.untrusted_content$/, is: (a, b) => a.every(key => b.includes(key)) && ['members.intro', 'prompt,refinePrompt'].includes(b.filter(key => !a.includes(key)).join()) },
  { why: '雲端 AI 沒有交回配色的工具，不再列為可以做配色的 AI（#62）', page: /\/me\/custom-styles$/, at: /^\.body\.ais\.length$/, is: (a, b) => a - b === 1 },
  { why: '成員電腦上的腳本改版，雜湊跟著換', page: /\/api\/me\/watcher-env$/, at: /^\.body\.(setup|files\..+)$/, is: (a, b) => SCRIPT.test(a) && SCRIPT.test(b) },
  { why: '接入說明裡有同一個腳本的雜湊，長度不變', page: /\/api\/me\/reconnect$/, at: /^\.body$/, is: (a, b) => a.split(' ')[0] === b.split(' ')[0] },
  { why: '還沒開始的流程討論，每次讀都給新的代號', page: /\/flow-ai$/, at: /^\.body\.session\.id$/, is: (a, b) => /^fai_/.test(a) && /^fai_/.test(b) },
  { why: '同一毫秒的通知，順序改成固定的先後', sometimes: true, page: /\/api\/team-status/, at: /^\.body\.unanswered$/, is: (a, b) => sorted(a) === sorted(b) && a.every((each, i) => each.since === b[i].since) },
  { why: '第二個工作區的成員，兩版都沒有指定順序', sometimes: true, page: /@Team \/api\/roster$/, at: /^\.body\.(members|accounts)$/, is: (a, b) => sorted(a) === sorted(b) },
  { why: '卡片最近的動靜改看最新的訊息（#97）；2.1.1 看最後掛上去的，補掛舊訊息時會倒退', page: /\/api\/(cards|search)/, at: /\.lastActivityAt$/, is: (a, b) => a < b },
];
/** 這些欄位整個比，不拆開 */
export const isWhole = (page, at) => /^\.body\.(unanswered|untrusted_content)$/.test(at) || (/@Team \/api\/roster$/.test(page) && /^\.body\.(members|accounts)$/.test(at));

/** 型別完全不同（例如變成錯誤）時 is 會丟錯，也算不符合 */
const matches = (rule, { page, at, before, after }) => { try { return rule.page.test(page) && rule.at.test(at) && rule.is(before, after); } catch { return false; } };
/** 回傳沒有預期到的，和沒有出現的規則 */
export function judge(differences) {
  const used = new Map(EXPECTED.map(rule => [rule, 0])), unexpected = [];
  for (const difference of differences) {
    const rule = EXPECTED.find(each => matches(each, difference));
    if (rule) used.set(rule, used.get(rule) + 1); else unexpected.push(difference);
  }
  return { unexpected, used };
}
