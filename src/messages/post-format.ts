// AI 發文的格式檢查。只擋 AI 一看就會改的錯（回 400 附正確範例），判斷模糊的只警告。
// 同一位作者、同一草稿（同 requestId 或第一行相同）最多擋 2 次，第 3 次照送並在 warnings 說明。
import { saveSetting } from "../app-settings.ts";
import type { Orm } from "../db/client.ts";
import { readSetting } from "../access/permission-lists.ts";
import { NO_BUTTONS, optionWarnings } from "./questions.ts";
import { keepSoFar } from "../request-transaction.ts";

export const TAGS = [
  "接單",
  "進度",
  "完成",
  "需確認",
  "受阻",
  "交接",
  "通知",
  "回覆",
  "決策紀錄",
  "簽到",
  "AI 簽到",
  "文件",
  "退回",
  "回報",
  "已 push",
  "已發布",
  "已部署",
];
const MAX_BLOCKS = 2;
/** 多久之後重新算 */
const REMEMBER_MS = 30 * 60_000;
const MAX_DRAFTS = 20;
const TAG_LIST =
  "[接單]、[進度]、[完成]、[需確認]、[受阻]、[交接]、[通知]、[回覆]、[決策紀錄]";
const NOT_SENT = "這則沒有送出，請照範例改好再發。";
const OPTION_EXAMPLE =
  "範例：\n問題1：要不要今天上線？\n選項：\nA. 今天上線\nB. 明天再上";
/** AI 會照抄錯字傳染開來，命中時只在 warnings 提醒（照送、不擋） */
const TYPOS = [
  ["部屬", "部署"],
  ["各人電腦", "每個人的電腦"],
  ["昭志", "昱志"],
];

/** 差一個字、多一個字或少一個字 */
function isClose(first: string, second: string) {
  const [short, long] = [[...first], [...second]].sort(
    (a, b) => a.length - b.length,
  );
  if (long.length - short.length > 1) return false;
  let same = 0;
  while (same < short.length && short[same] === long[same]) same++;
  const skipped = short.length === long.length ? same + 1 : same;
  return short.slice(skipped).join("") === long.slice(same + 1).join("");
}
const isKnown = (tag: string) =>
  TAGS.includes(tag) || /^進度[^\]\n]{0,6}$/.test(tag);

/** 同一個錯字只回一條；不是文字的略過 */
export function typoWarnings(...texts: unknown[]) {
  const all = texts.filter((text) => typeof text === "string").join("\n");
  return TYPOS.filter(([wrong]) => all.includes(wrong)).map(
    ([wrong, right]) => `疑似錯字：${wrong}→${right}`,
  );
}

/** blocks：擋下的原因（含範例）；warnings：只提醒的 */
export function formatProblems(
  text: string,
  { replyFrom }: { replyFrom?: string[] | null } = {},
) {
  const warnings: string[] = [];
  // 只擋有 A./B. 條列卻變不成按鈕的 [需確認]；完全沒選項的（等人做事）照舊放行。
  // 某一題沒解析到選項（可能是開放題）判斷模糊，照舊只警告（message-send.ts 的 optionWarnings）
  const blocks = optionWarnings(text)
    .filter((warning) => warning.includes(NO_BUTTONS))
    .map((warning) => `${warning}${OPTION_EXAMPLE}`);
  if (Array.isArray(replyFrom) && new Set(replyFrom).size > 1)
    blocks.push(
      'replyFrom 一則最多一位：要多位接著動手就分開發，每則 replyFrom 只放一位，其他人放 recipientIds 當知會。範例：{"recipientIds":["p_甲","p_乙"],"replyFrom":["p_甲"]}',
    );
  const tag = /^\s*\[([^\]\n]{1,12})\]/.exec(text)?.[1];
  if (tag && !isKnown(tag)) {
    const near = TAGS.find((known) => isClose(tag, known));
    if (near)
      blocks.push(
        `開頭標籤 [${tag}] 不在清單，是要寫 [${near}] 嗎？範例：「[${near}] 一句白話結論」。可用：${TAG_LIST}。`,
      );
    else
      warnings.push(
        `開頭標籤 [${tag}] 不在清單，團隊狀態判斷不出你在做什麼；可用：${TAG_LIST}。`,
      );
  }
  return { blocks, warnings };
}

/** 被擋的一份草稿。rid：requestId；head：第一行；n：擋了幾次 */
interface Draft {
  rid: string;
  head: string;
  at: number;
  n: number;
}
/** 第一行去掉標籤 */
const headOf = (text: string) =>
  text
    .trimStart()
    .split("\n")[0]
    .replace(/^\[[^\]\n]*\]\s*/, "")
    .slice(0, 40);

/** 每個作者最近被擋的草稿存在 app_settings 的 postblock:<作者>，同時跑多份程式也共用同一份次數 */
export function blockCounter(orm: Orm) {
  async function load(key: string) {
    try {
      const saved: unknown = JSON.parse((await readSetting(orm, key)) || "[]");
      return Array.isArray(saved) ? (saved as Draft[]) : [];
    } catch {
      return [];
    }
  }
  /** 這份草稿是第幾次被擋；超過上限是 0，照送 */
  return async function hit(author: string, requestId: string, text: string) {
    const key = `postblock:${author}`;
    const now = Date.now();
    const drafts = (await load(key)).filter(({ at }) => now - at < REMEMBER_MS);
    const head = headOf(text);
    let draft = drafts.find(
      (item) => item.rid === requestId || (head && item.head === head),
    );
    if (!draft) {
      draft = { rid: requestId, head, at: now, n: 0 };
      drafts.push(draft);
    }
    Object.assign(draft, { rid: requestId, head, at: now });
    const count = draft.n >= MAX_BLOCKS ? 0 : ++draft.n;
    await saveSetting(orm, key, JSON.stringify(drafts.slice(-MAX_DRAFTS)));
    keepSoFar();
    return count;
  };
}
export const blockMessage = (blocks: string[]) =>
  `${blocks.join("\n")}\n${NOT_SENT}`;
export const passWarning = (blocks: string[]) =>
  `格式問題已擋過 ${MAX_BLOCKS} 次，這次照送；下次注意：${blocks.join(" ")}`;
