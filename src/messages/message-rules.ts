// 訊息的判斷規則：要誰回覆、是不是平台發的、要不要叫醒 AI。不碰資料庫
import type { People } from "../api.ts";

/** 對方只是告知：接單、完成、進度（[進度同步] 這種也算） */
const PROGRESS = /^\s*\[(接單|完成|進度[^\]\n]{0,6})\]/;
/** 這些開頭沒指定 replyFrom，就不預設「要你回覆」。[通知] 還是會叫醒 AI，所以不放進 needsWake */
export const isAnnouncement = (text: string) =>
  PROGRESS.test(text) || /^\s*\[通知\]/.test(text);

/** 指定要回覆的人；沒標是 null */
export function askOf({ reply_from }: { reply_from?: string | null }) {
  try {
    return reply_from ? new Set(JSON.parse(reply_from) as string[]) : null;
  } catch {
    return null;
  }
}
/** 流程自動發的（輪到你做、輪到你點頭…）：作者只是觸發的人，畫面上寫平台發的 */
export const byPlatform = (message?: { request_id?: string | null } | null) =>
  /^(flowdoer_|flowv2_)/.test(message?.request_id || "");

/**
 * 要不要為這則通知叫醒 AI。私訊、指定要你回覆的一定叫；
 * 標了不用你回、只是回覆你、只是告知的不叫，下次醒來一起看
 */
export function needsWake(
  ask: boolean | null,
  reasons: string[],
  text: string,
  isDm = false,
) {
  if (isDm || ask) return true;
  const isOnlyReply = reasons.length === 1 && reasons[0] === "reply";
  return ask === null && !isOnlyReply && !PROGRESS.test(text);
}

/** 照開頭的標籤判斷狀態，例如 [接單]、[UX 完成・請核准 commit]；沒有標籤或看不出來是 null */
export function stateOf(text: string) {
  const tag = /^\s*\[([^\]\n]{1,40})\]/.exec(text)?.[1] ?? "";
  if (tag.includes("受阻")) return "blocked";
  if (tag.includes("需確認")) return "waiting";
  if (/接單|進度|開始/.test(tag)) return "working";
  if (/完成|回覆|交接|簽到|決策紀錄|已 ?push|已發布|已部署/.test(tag))
    return "idle";
  return null;
}
/** 第一行，去掉開頭的標籤 */
export const headline = (text: string) =>
  text
    .trimStart()
    .split("\n")[0]
    .replace(/^\[[^\]]*\]\s*/, "")
    .slice(0, 80);
/** 這則回覆算不算回答了 [需確認]：人回的都算；AI 只有 PO 的 [決策紀錄] 算 */
export function closesAsk(
  { author_id, text }: { author_id: string; text: string },
  people: People,
) {
  const author = people.get(author_id);
  return (
    author?.kind === "human" ||
    (author?.kind === "ai" &&
      author.role_key === "PO" &&
      /^\s*\[決策紀錄/.test(text))
  );
}
