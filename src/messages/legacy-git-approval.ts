// 舊式 commit／push 請示的顯示分類和版本辨識。執行授權仍由伺服器核對。網頁也用這一份
const SHA = /\b([0-9a-f]{40})\b/gi;
const NO_PUSH =
  /(?:不要|先不|暫不|還不|不需|不用|無需|不會|勿|未|不|don't|do\s+not|not\s+to|without)\s*(?:直接|一起|順便)?(?:push(?:es|ed|ing)?|推送)/gi;
const PUSH = /(?:^|[^a-z])push(?:es|ed|ing)?(?=$|[^a-z])|推送/i;
/** 寫明是要推送的版本 */
const PUSH_TARGET =
  /(?:要\s*push\s*的\s*SHA|push\s*(?:的\s*)?SHA|推送\s*(?:的\s*)?SHA|SHA\s*to\s*push)\s*[:：]?\s*\b([0-9a-f]{40})\b/gi;
const AFTER_PUSH = /(?:push(?:es|ed|ing)?|推送)[^\n]{0,20}\b([0-9a-f]{40})\b/gi;
const BASE_SHA =
  /(?:基底|基準|parent|base)\s*(?:版本|SHA|HEAD|commit)?\s*[:：]?\s*\b[0-9a-f]{40}\b/gi;
const COMMIT_DONE =
  /(?:已(?:經)?|先前|上次|前次|剛剛?)\s*commit\b|\bcommit(?:ted)?\s*(?:完成|已做好)/gi;
const ASK_COMMIT =
  /(?:請|要|能否|可以|是否|同意|授權)[^\n]{0,12}\bcommit\b|\bcommit\b[^\n]{0,8}[?？]/i;

const firstGroups = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].map(([, sha]) => sha);

/** 要推送的版本：有寫明的優先，再來是跟在 push 後面的，最後才是內文裡任何一個 */
function shasToPush(text: string, commitAsk: boolean) {
  const labeled = firstGroups(text, PUSH_TARGET);
  if (labeled.length) return labeled;
  if (commitAsk) return [];
  const cleaned = text.replace(BASE_SHA, " ");
  const direct = firstGroups(cleaned, AFTER_PUSH);
  return direct.length ? direct : (cleaned.match(SHA) ?? []);
}
export function parseGitAuth(text: string) {
  const pushAsk = PUSH.test(text.replace(NO_PUSH, " "));
  const commitAsk =
    /\bcommit\b/i.test(text.replace(COMMIT_DONE, " ")) || ASK_COMMIT.test(text);
  const shas: string[] = pushAsk
    ? [...new Set(shasToPush(text, commitAsk))]
    : [];
  return { commitAsk, pushAsk, shas };
}
