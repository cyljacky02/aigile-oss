// 流程文字每種規則的寫法（正規表示式）
import type { Mention } from "./flow-mentions.ts";

// 比對前先把每個 @ 換成編號，名字裡有空白或「同意」也不會認錯
const OPEN = "\u0001";
const CLOSE = "\u0002";
const MENTION = `${OPEN}\\d+${CLOSE}`;
const MENTION_NUMBER = new RegExp(`${OPEN}(\\d+)${CLOSE}`, "g");

/** 換好編號、空白併成一個、拿掉句尾句號的一行 */
export function withNumbers(text: string, found: readonly Mention[]): string {
  let result = "";
  let end = 0;
  found.forEach((mention, index) => {
    result += `${text.slice(end, mention.from)}${OPEN}${index}${CLOSE}`;
    end = mention.to;
  });
  return (result + text.slice(end))
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[。.]$/, "");
}
/** 這一段用到第幾個 @ */
export const mentionNumbers = (part = "") =>
  [...part.matchAll(MENTION_NUMBER)].map((match) => Number(match[1]));
/** 名字之間寫的是「或」 */
export const saysOr = (part: string) =>
  /或|or/.test(part.replace(MENTION_NUMBER, ""));

const LIST = `(${MENTION}(?:\\s*(?:[、,，和或與]|and|or)\\s*${MENTION})*)`;
const COMMA = "\\s*[，,]\\s*";
const DURATION = "(半|\\d+) ?(天|小時)";

export const PATTERNS = {
  /** 誰做，後面可以接「· 大改才走」 */
  who: new RegExp(
    `^${LIST} ?(?:做|負責)(?:\\s*[·・，,]\\s*(?:只有)?(大改|小改|動到?資料庫)才走)?$`,
  ),
  when: /^(?:只有)?(大改|小改|動到?資料庫)(?:才走)$/,
  need: /^開始前要有 ?(.+)$/,
  handIn: /^要交 ?(.+)$/,
  approve: new RegExp(
    `^${LIST} ?(都同意|全部同意|任一位同意|(\\d+) ?位同意|同意)$`,
  ),
  gate: /^要先(?:等|符合)[ ：:]?「?(.+?)」? ?(審查通過|自動做完成功|做完成功|成功|外面觸發過關|觸發過關)$/,
  /** 退到哪、最多幾次、超過找誰 */
  back: new RegExp(
    `^(?:(?:不同意|不符合)就)?退回(?:到)? ?(.*?)(?:${COMMA}最多 ?(\\d+) ?次)?(?:${COMMA}超過(?:就)?找 ?(${MENTION}))?$`,
  ),
  timeout: new RegExp(
    `^${DURATION}沒動就(?:提醒|找) ?(${MENTION})(?:${COMMA}再 ?${DURATION}(?:就)?找 ?(${MENTION}))?$`,
  ),
  ask: new RegExp(
    `^先問 ?${LIST}(?:${COMMA}最多 ?(\\d+) ?輪)?(?:${COMMA}沒人答就照建議做)?$`,
  ),
  intake: new RegExp(
    `^整理成需求(?:草稿)?${COMMA}${LIST} ?(?:確認後鎖版|確認|看過)$`,
  ),
  /** 不用換編號，直接看原文 */
  skills: /^(?:用技能|use skills?)(?:\s+|$)(.*)$/i,
};
