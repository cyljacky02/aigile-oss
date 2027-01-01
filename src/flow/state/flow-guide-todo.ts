// 輪到的人要做的事：交什麼、怎麼標完成、之後還要過什麼。給 AI 的寫工具和參數，給人的寫到卡片上按
import type { CardStep, StepEvent } from "../flow-card-types.ts";
import type {
  CheckState,
  ConditionState,
  ItemState,
  ProtectState,
} from "../flow-condition-types.ts";
import { conditionsOf, isPassed, missingItems } from "./flow-conditions.ts";
import {
  clean,
  gateFact,
  itemNames,
  laterName,
  quote,
  type LaterCondition,
} from "./flow-guide-text.ts";
import { parseValue } from "./flow-progress.ts";
import { skillDirection } from "../flow-skills.ts";

const MAX_TURN = 1500;
const SHOWN_CANDIDATES = 5;
const NUMBERS = "①②③④⑤⑥⑦⑧";
const PROTECTED_NAMES: Record<string, string> = {
  commit: "commit",
  pushMain: "push",
  deploy: "部署",
  migrate: "正式庫遷移",
};

/** 下一步可以指定給誰 */
export interface Candidate {
  participantId: string;
  name: string;
  online: boolean;
  /** 手上幾張卡 */
  busy: number;
  didSameRole?: boolean;
  duty?: string;
}
/** 標完成時要不要指定下一步給誰；required 是沒有現成的人選 */
export interface NextPick {
  stepId: string;
  name: string;
  required: boolean;
  current?: { name: string };
  candidates: Candidate[];
}
interface Turn {
  cardId: string;
  step: CardStep;
  events: StepEvent[];
  /** 做的是 AI */
  ai: boolean;
  /** 卡片開始做了沒 */
  started?: boolean;
  picks?: NextPick[];
  /** false：這一步沒做完過，不算重做 */
  redone?: boolean;
}

/** 還沒過的平台保護，而且算得出要誰同意 */
const openProtection = (step: CardStep) =>
  conditionsOf(step, "protect").find(
    (condition) => !isPassed(condition) && condition.approval,
  );
/** 要同意的人都能同意平台保護：同意平台保護時就一起同意了（一關只要一位），不用另外講還要誰同意 */
export function byProtect(
  step: Pick<CardStep, "conditions">,
  condition: ConditionState,
) {
  if (condition.type !== "approve" || (condition.need || 1) > 1) return false;
  const protection = conditionsOf(step, "protect").find(
    ({ approval }) => approval,
  );
  if (!protection || !condition.eligible.length) return false;
  const ids = (protection.eligible ?? []).map((person) => person.participantId);
  return condition.eligible.every(({ participantId }) =>
    ids.includes(participantId),
  );
}
/** 標完成之後還要過的 */
const laterOf = (step: CardStep): LaterCondition[] =>
  conditionsOf(step, "judge", "review", "approve").filter(
    (condition) => !isPassed(condition) && !byProtect(step, condition),
  );
const laterNames = (conditions: LaterCondition[]) =>
  conditions.map(laterName).join(" → ");
const missingChecks = (step: CardStep) =>
  conditionsOf(step, "check").filter(({ state }) => state === "missing");
const isDiff = ({ key }: ItemState) => key === "diff";

/** 平台保護還沒請示時要做的（flowText 和 workflow.next 共用） */
export function askFirst(step: Pick<CardStep, "action" | "name">) {
  const what = PROTECTED_NAMES[step.action ?? ""] || step.name;
  const other = step.action === "commit" ? "，也可以寫 tree 或 64 碼指紋" : "";
  return `先用 aigile_post 發請示（[需確認]，帶 cardId，最後一行寫「請同意 ${what}：<40 碼 SHA>」${other}），人按那則的按鈕同意才能動手`;
}
const reportCall = (
  cardId: string,
  stepId: string,
  { id }: CheckState,
  items: ItemState[],
  valueOf: (item: ItemState) => string,
) => {
  const values = items.map((item) =>
    item.key === "image"
      ? `{key:"${item.ref}", docIds:["doc_…"]}`
      : `{key:"${item.ref}", value:"${valueOf(item)}"}`,
  );
  return `交 ${itemNames(items)}：aigile_step_report（cardId=${cardId}, stepId=${stepId}, conditionId=${id}, items=[${values.join(", ")}]）`;
};

/** 同意之後要做的，逐項寫交什麼、用哪個工具：只寫「交齊、標完成」，AI 會停在這裡。give：標完成時多帶的參數 */
export function afterSteps(step: CardStep, cardId = "…", give = "") {
  const stepId = step.stepId || "…";
  const checks = missingChecks(step);
  const todos: string[] = [];
  if (step.action === "commit") todos.push("commit（只提交人同意的那一版）");
  if (checks.some((check) => missingItems(check).some(isDiff)))
    todos.push(
      `交程式比較：aigile_change_upload（cardId=${cardId}, repos=[{worktree, sha}]），或用腳本 aigile-review.mjs --upload-only；要先 commit 才傳得上去`,
    );
  for (const check of checks) {
    const items = missingItems(check).filter((item) => !isDiff(item));
    if (!items.length) continue;
    const valueOf = ({ key }: ItemState) => (key === "sha" ? "40 碼 SHA" : "…");
    todos.push(reportCall(cardId, stepId, check, items, valueOf));
  }
  todos.push(
    `標完成：aigile_step_done（cardId=${cardId}, stepId=${stepId}${give}）`,
  );
  const list = todos.map((text, i) => `${NUMBERS[i]} ${text}`).join("；");
  const later = laterOf(step);
  return `依序做，缺一項流程就停在這一步：${list}。${later.length ? `標完成後還要 ${laterNames(later)}。` : ""}`;
}

// ---------- 指定下一步給誰 ----------
const candidateText = ({
  name,
  participantId,
  online,
  busy,
  didSameRole,
  duty,
}: Candidate) =>
  `${clean(name, 16)} ${participantId}（${online ? "在線" : "不在線"}、手上 ${busy} 張${didSameRole ? "、做過同角色" : ""}${duty ? `、${clean(duty, 16)}` : ""}）`;
const askPick = ({ name, candidates }: NextPick) =>
  `下一步${quote(name)}要你指定給誰（可以給自己）：${candidates.slice(0, SHOWN_CANDIDATES).map(candidateText).join("；")}`;
function pickText(pick: NextPick) {
  if (!pick.required)
    return `下一步${quote(pick.name)}沿用 ${clean(pick.current?.name, 20)}，不用再指定。`;
  const more = pick.candidates.length - SHOWN_CANDIDATES;
  return `${askPick(pick)}${more > 0 ? `；另外 ${more} 位看 workflow.pickNext` : ""}`;
}
/** 標完成要多帶的 next */
function nextArgument(picks: NextPick[]) {
  if (!picks.length) return "";
  const items = picks.map(({ stepId }) => `{stepId:"${stepId}", to:"p_…"}`);
  return `, next=[${items.join(", ")}]`;
}

// ---------- 輪到你做 ----------
/** 退回的原因、步驟說明、指定的技能、還沒過的前提 */
function backgroundLines({ step, events, ai, started, redone }: Turn) {
  const lines: string[] = [];
  const lastBack = events.findLast(
    ({ ev, value }) =>
      ev === "back" &&
      parseValue<{ range: string[] }>(value).range?.includes(step.stepId),
  );
  if (lastBack?.reason && started && redone !== false)
    lines.push(`這是退回重做，原因：${quote(lastBack.reason, 120)}`);
  if (step.notes) lines.push(`步驟說明（人填的）：${quote(step.notes, 160)}`);
  if (step.skills?.length) lines.push(skillDirection(step.skills, ai));
  if (step.actions?.some(({ state }) => state !== "done"))
    lines.push(
      ai
        ? "先做「先問問題／收件整理」（aigile_step_ask，做法看 workflow.next 這一步的 actions），人回答、確認完才標完成。"
        : "先做「先問問題／收件整理」。",
    );
  const gates = conditionsOf(step, "gate").filter(
    ({ state }) => state === "missing",
  );
  if (gates.length)
    lines.push(
      `要先符合（平台查，沒過標完成會被擋）：${gates.map(gateFact).join("、")}；等那一步過了再標，真的要先往下請專案負責人或卡片負責人（人類）在卡上寫原因放行${ai ? "，AI 不能放行" : ""}。`,
    );
  return lines;
}
/** 給 AI：這個條件要交的東西用哪個工具交 */
function handInLines(cardId: string, stepId: string, check: CheckState) {
  const missing = missingItems(check);
  const items = missing.filter((item) => !isDiff(item));
  const has = (key: ItemState["key"]) => items.some((item) => item.key === key);
  const lines: string[] = [];
  if (items.length) {
    const imageHint = has("image")
      ? "；圖片先用 aigile_doc_upload 上傳本專案的 PNG 或 JPG，再帶足夠張數的 docIds"
      : "";
    const writtenHint = has("written")
      ? "；written 的編號只算這一步，各步驟各交各的"
      : "";
    const call = reportCall(cardId, stepId, check, items, () => "…");
    lines.push(`要${call}${imageHint}${writtenHint}`);
  }
  if (items.length < missing.length)
    lines.push(
      "要交程式比較：有轉接的用 aigile_change_upload，沒轉接的在程式庫跑 aigile-review.mjs --upload-only（帶 cardId），版本要跟交的 SHA 一樣（不用 aigile_step_report）",
    );
  return lines;
}
/** AI 遇到平台保護：先發請示，人同意後照順序做 */
function protectedLines({ cardId, step, picks = [] }: Turn) {
  const required = picks.filter((pick) => pick.required);
  const steps = afterSteps(step, cardId, nextArgument(required));
  return [`${askFirst(step)}。`, `人同意後${steps}`, ...required.map(askPick)];
}
function finishLines(
  { cardId, step, ai, picks = [] }: Turn,
  protection: ProtectState | undefined,
) {
  const checks = missingChecks(step);
  const lines = checks
    .slice(0, 4)
    .flatMap((check) =>
      ai
        ? handInLines(cardId, step.stepId, check)
        : [`要交 ${itemNames(missingItems(check))}`],
    );
  if (protection) lines.push("這一步有平台保護，有人同意才能動手。");
  const give = nextArgument(picks.filter(({ required }) => required));
  lines.push(
    `${checks.length ? "交齊之後" : "做完"}${ai ? `標完成：aigile_step_done（cardId=${cardId}, stepId=${step.stepId}${give}）` : "打開這張卡，在流程那一步按「標完成」。"}`,
    ...picks.map(pickText),
  );
  const later = laterOf(step);
  const isSelf = later.some(
    (condition) => condition.type === "judge" && condition.mode === "self",
  );
  const selfNote = isSelf
    ? `（自己確認的${ai ? "用 aigile_step_decide 勾" : "要自己勾"}）`
    : "";
  lines.push(
    later.length
      ? `標完成不算過，還要：${laterNames(later)}${selfNote}；不過會退回給你。`
      : "交齊、標完成就算做完。",
  );
  return lines;
}
export function todoLines(turn: Turn) {
  const given = { started: true, ...turn };
  const protection = openProtection(turn.step);
  return [
    ...backgroundLines(given),
    ...(turn.ai && protection
      ? protectedLines(given)
      : finishLines(given, protection)),
  ];
}
/** 叫醒輪到的人的那一則訊息，帶怎麼做、要交什麼 */
export function turnText({
  cardId,
  s: step,
  events,
  ai,
  redone,
}: {
  cardId: string;
  s: CardStep;
  events: StepEvent[];
  ai: boolean;
  redone?: boolean;
}) {
  const lines = todoLines({ cardId, step, events, ai, redone });
  if (ai)
    lines.push(
      `先用 aigile_card_get（cardId=${cardId}）看 workflow.flowText：前面交了什麼、下一步要不要指定給誰。`,
    );
  return lines.join("\n").slice(0, MAX_TURN);
}
