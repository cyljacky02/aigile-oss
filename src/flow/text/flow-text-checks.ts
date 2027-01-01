// 檢查項目由誰判：畫面上選過的照選的；沒選的看這一行 @ 了誰、誰要同意、做的是人還是 AI
import {
  hasHuman,
  isAi,
  isEmptyRole,
  nameOf,
  uniqueWho,
  whyNotHuman,
  type Mention,
  type TextContext,
} from "./flow-mentions.ts";
import type { ParsedText, TextFix, TextProblem } from "./flow-text-parse.ts";
import type { JudgeRule, Who } from "../flow-types.ts";

export interface CheckLine {
  lineId: string;
  text: string;
  mentions: Mention[];
  /** 畫面上選的 */
  judge?: JudgeRule;
}

/** @ 的人找不到，或不只一位 */
export const mentionMessage = ({ label, problem }: Mention) =>
  problem === "unknownWho"
    ? `「${label}」不在這個專案，請重新挑人`
    : `「${label}」不只一位，請從清單挑一位`;

/** 選過的。要人勾卻沒選人，就是同意的人或專案負責人 */
function pickedJudge({ mode, ai, human }: JudgeRule, approvers: Who[]) {
  const judge: JudgeRule = {
    mode,
    ...(ai?.length ? { ai } : {}),
    ...(human?.length ? { human } : {}),
  };
  if ((mode === "human" || mode === "aiThenHuman") && !judge.human)
    judge.human = approvers.length ? approvers : [{ kind: "lead" }];
  return judge;
}

function guessJudge(
  mentioned: Who[],
  approvers: Who[],
  byAi: boolean,
  context: TextContext,
): JudgeRule {
  const human = mentioned.filter((who) => hasHuman(who, context));
  const ai = mentioned.filter((who) => !hasHuman(who, context));
  if (human.length && ai.length) return { mode: "aiThenHuman", ai, human };
  if (human.length) return { mode: "human", human };
  if (ai.length) return { mode: "ai", ai };
  if (approvers.length)
    return { mode: byAi ? "aiThenHuman" : "human", human: approvers };
  return { mode: byAi ? "ai" : "self" };
}

/** 最後勾的不是人 */
function notHumanProblem(
  lineId: string,
  judge: JudgeRule,
  who: Who,
  context: TextContext,
): TextProblem {
  const isEmpty = isEmptyRole(who, context);
  const letAi = `改成 @${nameOf(who, context)} 判`;
  const toAi: TextFix = { label: letAi, judge: { mode: "ai", ai: [who] } };
  const toLead: TextFix = {
    label: "改成 @專案負責人 勾",
    judge: { ...judge, human: [{ kind: "lead" }] },
  };
  return {
    lineId,
    code: "approveAi",
    message: `最後勾只能是人；${whyNotHuman([who], context)}，${isEmpty ? "請換一個人勾" : `${letAi}，或換一個人勾`}`,
    fixes: isEmpty ? [toLead] : [toAi, toLead],
  };
}

export function addChecks(
  parsed: ParsedText,
  context: TextContext,
  lines: CheckLine[],
) {
  const byAi = parsed.assignees.some((who) => isAi(who, context));
  const approvers = uniqueWho(parsed.approve.flatMap(({ who }) => who));
  for (const { lineId, text, mentions, judge: picked } of lines) {
    const unclear = mentions.find((mention) => mention.problem);
    if (unclear?.problem && !picked) {
      parsed.problems.push({
        lineId,
        code: unclear.problem,
        message: mentionMessage(unclear),
        fixes: [],
      });
      continue;
    }
    const mentioned = uniqueWho(mentions.flatMap(({ who }) => who ?? []));
    const judge = picked
      ? pickedJudge(picked, approvers)
      : guessJudge(mentioned, approvers, byAi, context);
    const notHuman = judge.human?.find((who) => !hasHuman(who, context));
    if (notHuman)
      parsed.problems.push(notHumanProblem(lineId, judge, notHuman, context));
    else parsed.checks.push({ lineId, text: text.trim(), judge });
  }
}
