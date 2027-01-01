// 不同意時退回：退到哪一步、哪些步驟要重來、最多退幾次
import {
  ancestors,
  descendants,
  isV2,
  PROTECT_ACTIONS,
  type Graph,
} from "../flow-rules.ts";
import type { Back, Step } from "../flow-types.ts";

/** 沒有人同意的步驟沒寫上限時，退回幾次就停住找人 */
const MAX_WITHOUT_HUMAN = 2;
export const DEFAULT_BACK: Readonly<Back> = {
  to: "prev",
  max: MAX_WITHOUT_HUMAN,
};
/** 打字版寫了「退回…」的那一行 */
const BACK_LINE = /^(?:(?:不同意|不符合)就)?退回/;

/** 往前一層一層找最近一個符合的；同一層從流程後面的先看 */
function nearestBefore(
  flow: Graph<Step>,
  id: string,
  accepts: (id: string) => boolean,
): string | null {
  const byId = new Map(flow.steps.map((step) => [step.id, step]));
  const order = flow.steps.map((step) => step.id);
  const seen = new Set<string>();
  let layer = [...(byId.get(id)?.dependsOn ?? [])];
  while (layer.length) {
    layer.sort((left, right) => order.indexOf(right) - order.indexOf(left));
    const found = layer.find((stepId) => byId.has(stepId) && accepts(stepId));
    if (found) return found;
    for (const stepId of layer) seen.add(stepId);
    const next = layer.flatMap((stepId) => byId.get(stepId)?.dependsOn ?? []);
    layer = [...new Set(next)].filter((stepId) => !seen.has(stepId));
  }
  return null;
}

/** 前一步。同時做的有好幾步就都算；已經在另一步前面的不重複算 */
function previousSteps(
  flow: Graph<Step>,
  id: string,
  accepts: (id: string) => boolean,
): string[] {
  const order = flow.steps.map((step) => step.id);
  const before = flow.steps.findLast((step) => step.id === id)?.dependsOn ?? [];
  const nearest = before
    .filter((stepId) => order.includes(stepId))
    .map((stepId) =>
      accepts(stepId) ? stepId : nearestBefore(flow, stepId, accepts),
    )
    .filter((stepId) => stepId !== null);
  const found = [...new Set(nearest)];
  const isCovered = (stepId: string) =>
    found.some(
      (other) => other !== stepId && ancestors(flow, other).has(stepId),
    );
  return found
    .filter((stepId) => !isCovered(stepId))
    .sort((left, right) => order.indexOf(left) - order.indexOf(right));
}

export interface BackTarget {
  /** tos 的第一個 */
  to: string;
  tos: string[];
  /** 跟設定的不一樣時，說明為什麼 */
  note: string;
  /** 要重來的步驟：退到的那幾步和它們後面的全部 */
  range: string[];
}

/**
 * 退回到哪一步。指定的刪掉了就退前一步，這張卡不走就往前找會走的，
 * 指定到後面或都找不到就這一步重做。
 */
export function backTarget(
  flow: Graph<Step>,
  stepId: string,
  back: Pick<Back, "to"> | null | undefined,
  walks: (step: Step) => boolean,
): BackTarget {
  const byId = new Map(flow.steps.map((step) => [step.id, step]));
  const nameOf = (id: string) => byId.get(id)?.name;
  const accepts = (id: string) => {
    const step = byId.get(id);
    return !!step && walks(step);
  };
  const chosen = back?.to && back.to !== "prev" ? back.to : null;

  let targets: string[] = [];
  let note = "";
  if (chosen === null || !byId.has(chosen)) {
    targets = previousSteps(flow, stepId, accepts);
    if (chosen !== null) {
      const names = targets.map(nameOf).join("、");
      note = `原本要退回的步驟已經刪掉，改退到${targets.length ? `「${names}」` : "這一步"}`;
    }
  } else if (chosen !== stepId) {
    if (!ancestors(flow, stepId).has(chosen)) {
      note = `「${nameOf(chosen)}」在後面，改成這一步重做`;
    } else if (accepts(chosen)) {
      targets = [chosen];
    } else {
      const nearest = nearestBefore(flow, chosen, accepts);
      if (nearest) targets = [nearest];
      note = `「${nameOf(chosen)}」這張卡不走，改退到${nearest ? `「${nameOf(nearest)}」` : "這一步"}`;
    }
  }
  if (!targets.length) targets = [stepId];

  const again = new Set([
    stepId,
    ...targets.flatMap((id) => [id, ...descendants(flow, id)]),
  ]);
  return {
    to: targets[0],
    tos: targets,
    note,
    range: flow.steps.map((step) => step.id).filter((id) => again.has(id)),
  };
}

/** 有沒有人同意：要人同意，或平台保護要先同意。檢查項目不算 */
const hasApproval = (step: Step) =>
  (isV2(step) &&
    step.conditions?.pass?.some((condition) => condition.type === "approve")) ||
  (PROTECT_ACTIONS.has(step.action) && !!step.approval?.required);

/** 這一步實際用的退回設定。整步沒寫就用那個條件自己的；沒寫上限時，有人同意的不限次數 */
export function backOf(
  step: Step | null | undefined,
  condition: { back?: Back } | null = null,
): Back {
  const back = isV2(step) ? step.conditions?.back : undefined;
  if (!isV2(step) || !back) return { ...DEFAULT_BACK, ...condition?.back };
  const approved = hasApproval(step);
  // 沒有人同意，也沒寫退回哪一步：不過的是這一步交的東西，所以自己重做。
  // 沒寫也會存成 prev，要看打的字才分得出來
  const isWritten = (step.text?.lines ?? []).some(
    (line) =>
      line.as !== "check" && BACK_LINE.test(String(line.text || "").trim()),
  );
  const redoSelf = !approved && back.to === "prev" && !!step.text && !isWritten;
  return {
    ...back,
    ...(redoSelf ? { to: step.id } : {}),
    max: back.max ?? (approved ? null : MAX_WITHOUT_HUMAN),
  };
}

/** 有人按了「再給一次」就多一次，次數接著算 */
export const limitOf = (
  max: number | null | undefined,
  retries = 0,
): number | null => (max === null || max === undefined ? null : max + retries);
