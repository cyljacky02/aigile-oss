// 檢查項目：現在判到哪、輪到誰判，和這一票能不能投。做的 AI 不能判自己做的，「人最後勾」只算人
import type {
  CardViewer,
  NameOf,
  PersonRef,
  StepEvent,
} from "../flow-card-types.ts";
import type {
  JudgeResult,
  JudgeTurn,
  JudgeView,
  JudgeVote,
} from "../flow-condition-types.ts";
import {
  JUDGE_WAIT_MS,
  scheduleOf,
  type CallInput,
  type JudgePresence,
} from "./flow-judge-calls.ts";
import { parseValue } from "./flow-progress.ts";
import type { JudgeMode } from "../flow-types.ts";

/** 多久內有上線算在線 */
export const JUDGE_ONLINE_MS = 10 * 60_000;
export { JUDGE_WAIT_MS };

interface JudgeInput extends CallInput {
  humanPool: string[];
  /** 做這一步的人，自己確認用 */
  doers: Set<string>;
  /** 輪到判了：前面都過、要交的都交、這一步標完成 */
  open: boolean;
  /** 自己確認可以先勾 */
  selfOpen: boolean;
  me: CardViewer;
  /** 看的人是專案負責人 */
  manager: boolean;
  escalation: StepEvent | null;
  presence?: (id: string) => JudgePresence;
}

// ---------- 判到哪 ----------
interface SavedVote {
  stage?: "ai" | "human" | "self";
  result: JudgeResult;
  overrode?: boolean;
  reason: string;
  by_id: string;
  at: string;
}
function votesOf({ stepId, condition, events, isLive }: JudgeInput) {
  const votes = events
    .filter(
      (event) =>
        event.ev === "judge" &&
        event.step_id === stepId &&
        event.condition_id === condition.id &&
        isLive(event),
    )
    .map((event): SavedVote => {
      const { stage, result, overrode } = parseValue<SavedVote>(event.value);
      return {
        stage,
        result: result === "pass" ? "pass" : "fail",
        overrode,
        reason: event.reason || "",
        by_id: event.by_id,
        at: event.at,
      };
    });
  const last = (stage: SavedVote["stage"]) =>
    votes.findLast((vote) => vote.stage === stage) ?? null;
  return { ai: last("ai"), human: last("human"), self: last("self") };
}
const viewVote = (vote: SavedVote, nameOf: NameOf): JudgeVote => ({
  result: vote.result,
  reason: vote.reason,
  by: nameOf(vote.by_id),
  at: vote.at,
  ...(vote.overrode ? { overrode: true } : {}),
});

/** 算數的是哪一票。只由 AI 判、但沒有 AI 時，負責人代勾的是 human */
function finalVote(mode: JudgeMode, votes: ReturnType<typeof votesOf>) {
  if (mode === "ai") return votes.human || votes.ai;
  return mode === "self" ? votes.self : votes.human;
}
function turnOf(mode: JudgeMode, state: JudgeView["state"]): JudgeTurn | null {
  if (state === "noJudge") return "lead";
  if (state === "aiDone") return "human";
  if (state !== "waiting") return null;
  if (mode === "human" || mode === "self") return mode;
  return "ai";
}
const UNDECIDED: readonly JudgeView["state"][] = [
  "waiting",
  "aiDone",
  "noJudge",
];

export function computeJudge(input: JudgeInput): JudgeView {
  const { condition, aiPool, humanPool, open, nameOf, me, manager } = input;
  const { mode } = condition.judge;
  const votes = votesOf(input);
  const { ai, human, self } = votes;
  const needsAi = mode === "ai" || mode === "aiThenHuman";
  const waitsForAi = needsAi && !ai && !human;
  const schedule =
    waitsForAi && open && !input.escalation && input.presence
      ? scheduleOf(input, input.presence)
      : null;
  const hasAi = schedule ? !!schedule.active : aiPool.length > 0;

  const stateOf = (): JudgeView["state"] => {
    if (input.escalation?.ev === "release") return "released";
    if (input.escalation?.ev === "escalate") return "escalated";
    const final = finalVote(mode, votes);
    if (final) return final.result === "pass" ? "passed" : "failed";
    if (waitsForAi && !hasAi) return "noJudge";
    return mode === "aiThenHuman" && ai ? "aiDone" : "waiting";
  };
  const state = stateOf();
  const isUndecided = UNDECIDED.includes(state);
  const turn = turnOf(mode, state);

  const isMyTurn = () => {
    if (!me) return false;
    if (mode === "self") return input.selfOpen && input.doers.has(me.id);
    if (!open) return false;
    if (turn === "lead") return manager;
    if (turn === "human")
      return me.kind === "human" && humanPool.includes(me.id);
    return (
      turn === "ai" &&
      me.kind === "ai" &&
      (schedule?.allowed ?? aiPool).includes(me.id)
    );
  };
  const aiJudges = (): PersonRef[] => {
    if (!needsAi) return [];
    if (!schedule) return aiPool.map((id) => nameOf(id));
    return schedule.active ? [nameOf(schedule.active)] : [];
  };
  const needsHuman = mode === "human" || mode === "aiThenHuman";
  return {
    id: condition.id,
    type: "judge",
    text: condition.text,
    mode,
    state,
    ...(ai ? { ai: viewVote(ai, nameOf) } : {}),
    ...(human ? { human: viewVote(human, nameOf) } : {}),
    ...(self ? { self: { by: nameOf(self.by_id), at: self.at } } : {}),
    judges: {
      ai: aiJudges(),
      human: needsHuman ? humanPool.map((id) => nameOf(id)) : [],
    },
    ...(schedule
      ? {
          judgeAssignment: schedule.assignment,
          judgeCalls: schedule.calls,
          ...(schedule.next ? { judgeNext: schedule.next } : {}),
        }
      : {}),
    open: open && isUndecided && mode !== "self",
    turn: open || mode === "self" ? turn : null,
    canJudge: isUndecided && isMyTurn(),
    canManagerJudge:
      open && needsAi && manager && me?.kind === "human" && isUndecided,
  };
}

// ---------- 投票 ----------
export type VoteDecision =
  | { error: [status: number, code: string, message: string] }
  | {
      error?: undefined;
      stage: "ai" | "human" | "self";
      /** 這一條的結果；null 是還要等人勾 */
      final: JudgeResult | null;
      overrode?: boolean;
      managerOverride?: true;
    };
const refuse = (
  status: number,
  code: string,
  message: string,
): VoteDecision => ({ error: [status, code, message] });

/** 這一票怎麼記；不能投就回 error */
export function judgeVote(
  current: JudgeView,
  me: NonNullable<CardViewer>,
  result: unknown,
  reason: string,
  doers: Set<string>,
  managerOverride = false,
): VoteDecision {
  const { turn, state, ai, mode } = current;
  if (result !== "pass" && result !== "fail")
    return refuse(400, "INVALID_REQUEST", "result 只能是 pass 或 fail");
  if (!UNDECIDED.includes(state))
    return refuse(
      409,
      "CONDITION_NOT_READY",
      state === "escalated" ? "退回超過上限，等升級處理" : "這一條已經判過了",
    );
  if (!turn)
    return refuse(
      409,
      "CONDITION_NOT_READY",
      "還沒輪到判（前置、要交都要先過、這一步要先標完成）",
    );
  const differsFromAi = !!ai && ai.result !== result;
  if (managerOverride) {
    if (me.kind !== "human" || !current.canManagerJudge)
      return refuse(403, "NOT_JUDGE", "只有專案負責人可以直接判這一條");
    if (!reason)
      return refuse(400, "REASON_REQUIRED", "專案負責人放行或退回需要填理由");
    return {
      stage: "human",
      final: result,
      overrode: differsFromAi,
      managerOverride: true,
    };
  }
  if (turn === "ai" && me.kind === "ai" && doers.has(me.id))
    return refuse(403, "JUDGE_IS_DOER", "做的 AI 不能判自己做的");
  if (!current.canJudge) return refuse(403, "NOT_JUDGE", notJudgeText(turn));
  if (turn === "self")
    return result === "pass"
      ? { stage: "self", final: "pass" }
      : refuse(
          400,
          "INVALID_REQUEST",
          "自己確認只能勾「符合」；不符合就先改好",
        );
  if (turn === "ai")
    return reason
      ? { stage: "ai", final: mode === "ai" ? result : null }
      : refuse(400, "REASON_REQUIRED", "AI 判定一定要寫理由（reason）");
  const overrode = turn === "human" && differsFromAi;
  const needsReason = overrode || turn === "lead" || (result === "fail" && !ai);
  if (!reason && needsReason)
    return refuse(400, "REASON_REQUIRED", reasonText(overrode, turn));
  return {
    stage: "human",
    final: result,
    ...(overrode ? { overrode: true } : {}),
  };
}
function notJudgeText(turn: JudgeTurn) {
  if (turn === "ai") return "這一條先由 AI 判";
  if (turn === "lead") return "沒有別的 AI 可判，要專案負責人勾";
  return "你不在能判這一條的人裡";
}
function reasonText(overrode: boolean, turn: JudgeTurn) {
  if (overrode) return "跟 AI 判的不一樣，要寫原因（reason）";
  if (turn === "lead") return "沒有 AI 判、負責人代勾，要寫原因（reason）";
  return "不符合要寫原因（reason）";
}
