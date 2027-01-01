// 請示（[需確認]）的寫法：要人同意哪些動作、哪個版本，和人的回覆同意了哪幾項。純函式，不碰資料庫
import type { StepAction } from "../flow-types.ts";

const ACTIONS: Record<string, StepAction> = {
  commit: "commit",
  push: "pushMain",
  部署: "deploy",
  正式庫遷移: "migrate",
};
// 一動作一行：「請同意 push：<40 碼 SHA>（程式庫名稱）」，專案只有一個程式庫時可以不寫。commit 的版本也可以是 tree 或 64 碼指紋
const ASK =
  /^[ \t]*(?:[-*•][ \t]*)?請同意[ \t]*(commit|push|部署|正式庫遷移)[ \t]*[:：][ \t]*`?([0-9a-f]{40}(?:[0-9a-f]{24})?)`?[ \t]*(?:[（(][ \t]*([^）)\n]{1,80}?)[ \t]*[）)])?[ \t]*$/gm;
// 回覆要整行完全符合；引用、否定、版本多一碼都不算
const REPLY =
  /^同意[ \t]*(commit|push|部署|正式庫遷移)[ \t]*[:：][ \t]*`?([0-9a-f]{40}(?:[0-9a-f]{24})?)`?(?:[ \t]*[（(][ \t]*([^）)\n]{1,80}?)[ \t]*[）)])?[ \t]*$/;
/** 只有第一行可以帶 */
const REPLY_PREFIX =
  /^\[回覆\][ \t]*(?:(?:代答|代為暫緩)（[^）\n]{1,30}）[:：]?[ \t]*)?/;
const SHA_LENGTH = 40;

interface Repo {
  name?: string;
  url: string;
}
/** 請人同意的一項 */
export interface AskedItem {
  /** 請示上寫的字 */
  act: string;
  action: StepAction;
  sha: string;
  /** 認不出是哪個程式庫就是空的 */
  repo: string;
  repoName: string;
}

const plainUrl = (url: string) => url.trim().replace(/\/+$/, "").toLowerCase();
const repoOf = (repos: Repo[], label: string) =>
  repos.find(
    ({ name, url }) => name === label || plainUrl(url) === plainUrl(label),
  );
function replyLines(text: unknown) {
  const [first, ...rest] = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim());
  return [first.replace(REPLY_PREFIX, ""), ...rest];
}

export const isAsk = (text: string | null | undefined) =>
  /^\s*\[需確認\]/.test(text || "");
/** 打字回「同意照辦」：第一行就是這四個字，後面可以接句號再寫想法 */
export const typedOk = (text: unknown) =>
  /^同意照辦(?:$|[。．.，,；;！!\s])/.test(replyLines(text)[0]);
export const hasApprovalLine = (text: unknown) =>
  replyLines(text).some((line) => REPLY.test(line));

/** 沒有「請同意…」這種行就不是請示，只提到 commit 不算 */
export function askItems(
  text: string | null | undefined,
  repos: Repo[] = [],
): AskedItem[] {
  if (!isAsk(text)) return [];
  const items = new Map<string, AskedItem>();
  for (const [, act, sha, written] of String(text).matchAll(ASK)) {
    if (sha.length !== SHA_LENGTH && act !== "commit") continue;
    const label = (written || "").trim();
    const [only] = repos.length === 1 ? repos : [];
    const repo = label ? repoOf(repos, label) : only;
    const item: AskedItem = {
      act,
      action: ACTIONS[act],
      sha,
      repo: repo ? repo.url : "",
      repoName: repo ? repo.name || repo.url : label,
    };
    const key = [item.action, item.repo, item.sha].join("|");
    if (!items.has(key)) items.set(key, item);
  }
  return [...items.values()];
}

/** 動作、完整版本、程式庫都要對。沒寫程式庫，只有這個動作和版本在請示裡只有一項時才算 */
export function repliedItems<Item extends AskedItem>(
  text: unknown,
  items: Item[],
  repos: Repo[] = [],
): Item[] {
  const lines = replyLines(text).flatMap((line) => {
    const found = REPLY.exec(line);
    if (!found) return [];
    const [, act, sha, label] = found;
    return [{ action: ACTIONS[act], sha, label: (label || "").trim() }];
  });
  return items.filter((item) => {
    // 請示那一項要認得出是哪個程式庫；專案沒設程式庫時，只認沒寫的
    const isKnown = !!item.repo || (!repos.length && !item.repoName);
    if (!isKnown) return false;
    return lines.some((line) => {
      const isSame = ({ action, sha }: AskedItem) =>
        action === line.action && sha === line.sha;
      if (!isSame(item)) return false;
      if (!line.label) return items.filter(isSame).length === 1;
      const repo = repoOf(repos, line.label);
      return !!repo && repo.url === item.repo;
    });
  });
}

/** 訊息寫了卡號，就只算寫到的那幾張；沒寫都算 */
export function mentionsCard(key: string, text: string | null | undefined) {
  const prefix = key.replace(/-\d+$/, "");
  const keys = String(text).match(new RegExp(`\\b${prefix}-\\d+\\b`, "g"));
  return !keys || keys.includes(key);
}
