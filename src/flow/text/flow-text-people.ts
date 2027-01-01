// 讀流程文字裡跟人有關的規則：誰做、什麼時候走、誰同意、先問誰、誰確認需求
import {
  hasHuman,
  isEmptyRole,
  nameOf,
  uniqueWho,
  whyNotHuman,
} from "./flow-mentions.ts";
import {
  AS_CHECK,
  hasBadMention,
  isCount,
  mark,
  problem,
  whoIn,
  type RuleLine,
} from "./flow-text-line.ts";
import type { TextFix } from "./flow-text-parse.ts";
import { saysOr } from "./flow-text-patterns.ts";
import type { ApproveCondition, When, Who } from "../flow-types.ts";

// ---------- 誰做、什麼時候走 ----------
function setWhen(line: RuleLine, text: string): boolean {
  const { parsed } = line;
  if (parsed.when !== "always") {
    problem(line, "duplicate", "「什麼時候走」寫了兩次，只能留一行");
    return false;
  }
  const sizes: Record<string, When> = { 大改: "major", 小改: "minor" };
  parsed.when = sizes[text] ?? "db";
  return true;
}

export function readWho(line: RuleLine, [, list, when]: string[]) {
  mark(line, "who");
  if (hasBadMention(line, list)) return;
  const who = whoIn(line, list);
  if (who.some(({ kind }) => kind === "requester" || kind === "lead")) {
    problem(line, "unknownWho", "「誰做」要是人、AI 或角色");
    return;
  }
  if (when && !setWhen(line, when)) return;
  line.parsed.assignees = uniqueWho([...line.parsed.assignees, ...who]);
}

export function readWhen(line: RuleLine, [, when]: string[]) {
  mark(line, "when");
  setWhen(line, when);
}

// ---------- 同意 ----------
function approveMode(
  who: Who[],
  list: string,
  phrase: string,
  count: number,
): ApproveCondition["mode"] {
  const [first] = who;
  if (who.length === 1 && first.kind !== "role") return "any";
  if (count) return "count";
  if (phrase === "任一位同意") return "any";
  // 只寫「同意」：一個角色，或名字之間寫「或」，就是任一位
  return phrase === "同意" && (who.length === 1 || saysOr(list))
    ? "any"
    : "all";
}

export function readApprove(
  line: RuleLine,
  [, list, phrase, countText]: string[],
) {
  const { parsed, context, lineId } = line;
  mark(line, "approve");
  if (hasBadMention(line, list)) return;
  const who = whoIn(line, list);
  const notHuman = who.filter((one) => !hasHuman(one, context));
  if (notHuman.length) {
    const human = who.find((one) => hasHuman(one, context));
    const instead = `@${nameOf(human, context)} 同意`;
    const names = notHuman.map((one) => nameOf(one, context)).join("、");
    const letAi: TextFix = {
      label: `當成檢查項目讓 ${names} 判`,
      as: "check",
    };
    const hasEmpty = notHuman.some((one) => isEmptyRole(one, context));
    problem(
      line,
      "approveAi",
      `同意只認人，${whyNotHuman(notHuman, context)}`,
      [
        { label: `改成 ${instead}`, text: instead },
        hasEmpty ? AS_CHECK : letAi,
      ],
    );
    return;
  }
  const count = countText ? Number(countText) : 0;
  const mode = approveMode(who, list, phrase, count);
  if (mode === "count" && !isCount(count, 20)) {
    problem(line, "badCount", "幾位同意要是 1～20");
    return;
  }
  parsed.approve.push({
    lineId,
    who,
    mode,
    ...(mode === "count" ? { count } : {}),
  });
}

// ---------- 先問問題、收件整理 ----------
/** 回答和確認的人；有問題就記下來，回 null */
function answerers(
  line: RuleLine,
  list: string,
  type: "ask" | "intake",
): Who[] | null {
  const { parsed, context } = line;
  mark(line, "action");
  if (hasBadMention(line, list)) return null;
  const who = whoIn(line, list);
  const notHuman = who.find((one) => !hasHuman(one, context));
  if (notHuman) {
    const reason = whyNotHuman([notHuman], context);
    problem(line, "approveAi", `回答和確認只認人，${reason}`);
    return null;
  }
  if (parsed.actions.some((action) => action.type === type)) {
    const name = type === "ask" ? "先問" : "整理成需求";
    problem(line, "duplicate", `「${name}」一步只能有一行`);
    return null;
  }
  return who;
}

export function readAsk(line: RuleLine, [, list, roundsText]: string[]) {
  const who = answerers(line, list, "ask");
  if (!who) return;
  const maxRounds = roundsText ? Number(roundsText) : null;
  if (maxRounds !== null && !isCount(maxRounds, 3)) {
    problem(line, "badCount", "最多幾輪要是 1～3");
    return;
  }
  line.parsed.actions.push({
    id: line.lineId,
    type: "ask",
    who,
    mode: who.length < 2 || saysOr(list) ? "any" : "all",
    ...(maxRounds === null ? {} : { maxRounds }),
    restate: true,
    noAnswer: line.numbered.includes("照建議做") ? "assume" : "wait",
  });
}

export function readIntake(line: RuleLine, [, list]: string[]) {
  const confirm = answerers(line, list, "intake");
  if (confirm)
    line.parsed.actions.push({ id: line.lineId, type: "intake", confirm });
}
