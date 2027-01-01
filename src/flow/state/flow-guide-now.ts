// 正在走的一步：輪到誰、看的這隻 AI 能做什麼（工具和參數）
import type { Person } from "../../api.ts";
import type { AutoState, CardStep, DecisionState } from "../flow-card-types.ts";
import type { ItemState, ProtectState } from "../flow-condition-types.ts";
import { conditionsOf, isPassed, missingItems } from "./flow-conditions.ts";
import type { Route } from "./flow-guide-next.ts";
import {
  clean,
  gateFact,
  includesPerson,
  itemNames,
  namesOf,
  quote,
} from "./flow-guide-text.ts";
import {
  afterSteps,
  askFirst,
  todoLines,
  type NextPick,
} from "./flow-guide-todo.ts";
import { ancestors, isV2 } from "../flow-rules.ts";

const LEADS = "專案負責人";
const ALLOWED = "有權限的人";

export interface Guide extends Route {
  cardId: string;
  /** 看的這隻 AI */
  me: Pick<Person, "id">;
  /** 這一步是不是它做的 */
  mine(step: CardStep): boolean;
  started: boolean;
  pickNext: (NextPick & { after?: string })[];
}

// ---------- 說法 ----------
const headOf = ({ name, stepId, decision }: CardStep) =>
  `現在${decision ? "是決策點" : ""}：${quote(name)}（stepId=${stepId}）`;
const DOER_NOTES: Record<string, string> = {
  auto: "（平台挑的）",
  mine: "（這張卡是他負責的）",
};
/** 誰做，前後有空格 */
function doerText({ doer, assignees, assignee }: CardStep) {
  if (doer) {
    const by = doer.by ? `（${clean(doer.by.name, 20)} 指定）` : "";
    return ` ${clean(doer.name, 20)}${DOER_NOTES[doer.how ?? ""] ?? by} `;
  }
  const names = (assignees ?? [assignee]).flatMap((owner) => {
    if (!owner) return [];
    if (owner.role === undefined) return [clean(owner.name, 20)];
    const people = owner.names?.length ? `（${namesOf(owner.names)}）` : "";
    return [`${clean(owner.role, 12)}${people}`];
  });
  return ` ${names.join(" 或 ") || "負責的人"} `;
}
/** 這些東西是前面哪幾步交的 */
function sourceText({ flow }: Guide, { stepId }: CardStep, items: ItemState[]) {
  const before = ancestors(flow, stepId);
  const isSame = (given: { key: string; label?: string }) =>
    items.some(
      ({ key, label }) =>
        key === given.key && (key !== "written" || label === given.label),
    );
  return flow.steps
    .filter(
      (step) =>
        before.has(step.id) &&
        isV2(step) &&
        step.conditions?.pass?.some(
          (condition) =>
            condition.type === "check" && condition.items.some(isSame),
        ),
    )
    .slice(0, 3)
    .map(({ name }) => quote(name))
    .join("、");
}

// ---------- 自動步驟、決策點 ----------
const AUTO_NAMES = {
  api: "呼叫 API",
  trigger: "等外面觸發",
  script: "跑腳本",
};
function autoText({ leads }: Guide, { phase }: CardStep, auto: AutoState) {
  const { type, state, launcher, deciders, deciderNames } = auto;
  const what = AUTO_NAMES[type];
  if (state === "failed") {
    const people = deciders?.map((id) => ({ name: deciderNames?.[id] || "" }));
    const who = namesOf(people) || namesOf(leads) || LEADS;
    const reason = auto.lastError || auto.result || auto.reason;
    return `自動步驟（${what}）失敗，等 ${who} 決定再跑、放行或停掉（只有人能按），你不用動。${reason ? `原因：${quote(reason, 80)}` : ""}`;
  }
  if (phase === "before")
    return "自動步驟，開始前要有的東西還沒交齊，你不用動。";
  if (launcher && !launcher.online)
    return `自動步驟（${what}），等電腦${quote(launcher.name)}上線，你不用動。`;
  if (type === "trigger")
    return "自動步驟（等外面觸發），等外面的系統打回報網址（網址只有專案負責人在卡上看得到），你不用動。";
  return `自動步驟（${what}），平台會跑完往下，你不用動。`;
}

const HANDOFFS = {
  none: "沒有可選的 AI",
  gone: "AI 不在專案",
  token: "AI 的登入碼過期",
  declined: "AI 說不確定",
  late: "時間到了還沒選",
};
function decisionLines(
  { cardId, leads }: Guide,
  step: CardStep,
  decision: DecisionState,
) {
  const { options, who, ai, rules, suggestion } = decision;
  const head = headOf(step);
  const at = `cardId=${cardId}, stepId=${step.stepId}`;
  const humans = namesOf(who) || namesOf(leads) || LEADS;
  if (ai?.turn) {
    if (!decision.canChoose)
      return [
        `${head}，設定由 ${clean(ai.who?.name, 20) || "指定的 AI"} 直接選，你不能代選，你不用動。`,
      ];
    const answers = options.map(
      ({ id, label, end }) =>
        `${id}=${quote(label)}${end ? "（選了流程就結束）" : ""}`,
    );
    const hasEnd = options.some(({ end }) => end);
    return [
      `${head}，這個決策點設定由你直接選：aigile_step_decide（${at}, optionId=答案代號, reason 必填，300 字內）；答案：${answers.join("、")}。`,
      `哪個答案都能選${hasEnd ? "，包含會讓流程結束的" : ""}；選了卡片負責人會收到知會，人事後可以改選。不確定就不要選：aigile_step_decide（${at}, result=decline, reason=為什麼）交給人選。${ai.waitMin} 分鐘沒選會改請 ${humans} 選。`,
    ];
  }
  const onlyHumans = `改等 ${humans} 選（只有人能選），你不用動。`;
  if (rules?.unmatched) return [`${head}，平台的規則都不符合，${onlyHumans}`];
  if (ai?.handoff)
    return [`${head}，AI 沒選（${HANDOFFS[ai.handoff.why]}），${onlyHumans}`];
  const wait = `${head}，等 ${humans} 選（只有人能選）。`;
  if (decision.canSuggest && !suggestion) {
    const answers = options.map(({ id, label }) => `${id}=${quote(label)}`);
    return [
      wait,
      `請你先建議：aigile_step_decide（${at}, optionId=答案代號, reason 必填），人按了才算；答案：${answers.join("、")}`,
    ];
  }
  if (suggestion)
    return [
      wait,
      `${clean(suggestion.by?.name, 20)} 已建議${quote(suggestion.label)}，人還沒選，你不用動。`,
    ];
  return [wait, "沒有請你建議，你不用動。"];
}

// ---------- 一般步驟 ----------
/** 平台保護：發請示、換版本，或等人同意 */
function protectText(guide: Guide, step: CardStep, { approval }: ProtectState) {
  const isMine = guide.mine(step);
  const afterwards = isMine ? `同意後${afterSteps(step, guide.cardId)}` : "";
  if (approval?.asked === false)
    return isMine
      ? `，輪到你：${askFirst(step)}。${afterwards}`
      : `，輪到${doerText(step)}發請示，你不用動。`;
  if (approval?.shaMismatch) {
    const reported = approval.shaMismatch.reported.slice(0, 7);
    return `，同意的版本跟這一步交的 SHA（${reported}）不一樣，不算${isMine ? "；用交的 SHA 重新發請示，人同意後再動手。" : "，你不用動。"}`;
  }
  return `，等 ${namesOf(approval?.missing) || ALLOWED} 同意（平台保護），同意前不要動手。${afterwards}`;
}
function doingLines(guide: Guide, step: CardStep) {
  const { cardId, events, started, pickNext } = guide;
  const { stepId } = step;
  if (!guide.mine(step))
    return [`${headOf(step)}，輪到${doerText(step)}做，你不用動。`];
  const picks = pickNext.filter(({ after }) => after === stepId);
  return [
    `${headOf(step)}，輪到你做。`,
    ...todoLines({ cardId, step, events, ai: true, started, picks }),
    ...(step.canAssign
      ? [
          `做不了就改給同角色的別人：aigile_step_assign（cardId=${cardId}, stepId=${stepId}, to, reason 必填），名單看這一步的 candidates。`,
        ]
      : []),
  ];
}
/** 標完成了，等條件過 */
function passText(guide: Guide, step: CardStep) {
  const { cardId, me } = guide;
  const isMine = guide.mine(step);
  const open = conditionsOf(step, "judge").filter((item) => !isPassed(item));
  const toJudge =
    open.find(
      ({ turn, judges }) => turn === "ai" && includesPerson(judges?.ai, me.id),
    ) ??
    open.find(
      ({ turn, mode }) => (turn === "self" || mode === "self") && isMine,
    );
  if (toJudge)
    return `，輪到你判檢查${quote(toJudge.text, 60)}：aigile_step_decide（cardId=${cardId}, stepId=${step.stepId}, conditionId=${toJudge.id}, result=approve 符合／reject 不符合, reason 必填）。只判內容，不代表同意。`;
  const first = conditionsOf(
    step,
    "gate",
    "judge",
    "review",
    "approve",
    "protect",
  ).find((condition) => !isPassed(condition));
  switch (first?.type) {
    case undefined:
      return "，條件都過了，等平台往下，你不用動。";
    case "gate":
      return `，要先等${gateFact(first)}（平台查），你不用動。`;
    case "judge": {
      const who =
        first.turn === "ai"
          ? "別的 AI"
          : ` ${namesOf(first.judges?.human) || LEADS} `;
      return `，等${who}判檢查，你不用動。`;
    }
    case "review":
      return isMine
        ? "，輪到你送審：aigile_review_request；已經送了就等審查者回覆。"
        : "，等審查，被指定審查才用 aigile_review；沒有就不用動。";
    case "protect":
      return `，等 ${namesOf(first.approval?.missing) || ALLOWED} 同意（平台保護），你不用動。`;
    case "approve": {
      const waiting = first.eligible.filter(
        ({ participantId }) => !includesPerson(first.by, participantId),
      );
      return `，等 ${namesOf(waiting) || ALLOWED} 同意（只有人能按），你不用動。`;
    }
  }
}
/** 這一步現在的情況，和你要做的事 */
export function nowLines(guide: Guide, step: CardStep): string[] {
  const { decision, auto, version, phase } = step;
  if (decision) return decisionLines(guide, step, decision);
  const head = headOf(step);
  const isMine = guide.mine(step);
  if (auto) return [`${head}，${autoText(guide, step, auto)}`];
  const others = `，輪到${doerText(step)}，你不用動。`;
  if (version !== 2)
    return [`${head}${isMine ? "，輪到你，做法看 workflow.next。" : others}`];
  const lacking = conditionsOf(step, "require").filter(
    ({ state }) => state === "missing",
  );
  if (phase === "before" && lacking.length) {
    const missing = lacking.flatMap(missingItems);
    const source = sourceText(guide, step, missing) || "步驟";
    return [
      `${head}，還不能開始：缺 ${itemNames(missing)}，要由前面的${source}交。${isMine ? "你先不用動；前面都做完了還缺，就用 aigile_post 發 [需確認]（帶 cardId）告訴專案負責人。" : "你不用動。"}`,
    ];
  }
  const protection = conditionsOf(step, "protect").find(
    (condition) => !isPassed(condition),
  );
  if (protection?.held)
    return [`${head}，有人先擋著，要專案負責人解除，你不用動。`];
  if (step.conditions?.some(({ state }) => state === "escalated"))
    return [
      `${head}，退回超過上限，等專案負責人（${namesOf(guide.leads)}）決定，你不用動。`,
    ];
  if (step.actions?.some(({ state }) => state !== "done"))
    return [
      `${head}${isMine ? "，輪到你：先做「先問問題／收件整理」，做法看 workflow.next 這一步的 actions（aigile_step_ask）；人回答與確認只有人能按，問完就等。" : others}`,
    ];
  if (protection && phase === "doing")
    return [`${head}${protectText(guide, step, protection)}`];
  if (phase !== "pass") return doingLines(guide, step);
  return [`${head}${passText(guide, step)}`];
}
