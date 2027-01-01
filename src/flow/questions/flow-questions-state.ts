// 先問問題、收件整理走到哪。題目、答案、確認、鎖版都是步驟事件（condition_id 是做法的代號），退回、換版時一起作廢。
// 題目和答案是人或 AI 寫的字：只當資料存和顯示，不組成給 AI 照做的指令
import type {
  LockedVersion,
  NameOf,
  Seats,
  StepEvent,
  TodoRound,
  TodoState,
} from "../flow-card-types.ts";
import { lastEscalation, parseValue } from "../state/flow-progress.ts";
import { approvalActors, approvalSeats } from "../cards/flow-seats.ts";
import { handledBy, type StateContext } from "../state/flow-state-context.ts";
import type { NewStep, StepTodo } from "../flow-types.ts";

/** 請人看的三種事件 */
export const OPENERS = ["ask", "restate", "draft"] as const;
export const isOpener = (kind: string): kind is TodoRound["kind"] =>
  OPENERS.some((opener) => opener === kind);
/** 回答頁網址上的代號 */
export const qaId = (seq: number) => `q_${seq}`;

type LockFields = Pick<LockedVersion, "version" | "text" | "points"> & {
  by: string[];
  release: boolean;
};
/** 鎖過的需求版本；退回或換版作廢的帶 void */
export function lockedVersions(
  events: StepEvent[],
  isLive: (event: StepEvent) => boolean,
  nameOf: NameOf,
): LockedVersion[] {
  return events.flatMap((event) => {
    if (event.ev !== "lock") return [];
    const saved = parseValue<LockFields>(event.value);
    if (!saved.version) return [];
    return [
      {
        version: saved.version,
        stepId: event.step_id,
        actionId: event.condition_id,
        at: event.at,
        by: (saved.by || [event.by_id]).map((id) => nameOf(id)),
        ...(saved.text !== undefined
          ? { text: saved.text }
          : { points: saved.points || [] }),
        ...(saved.release
          ? {
              release: {
                by: nameOf(event.by_id),
                reason: event.reason || "",
              },
            }
          : {}),
        ...(isLive(event) ? {} : { void: true }),
      },
    ];
  });
}

/** mine：這個做法還算數的事件 */
function roundsOf(
  mine: StepEvent[],
  confirmPool: string[],
  context: StateContext,
): TodoRound[] {
  const { nameOf } = context;
  const about = (kind: string, seq: number) =>
    mine.filter(
      (event) => event.ev === kind && parseValue(event.value).to === seq,
    );
  /** 每個名額只算第一次確認 */
  const confirmsOf = (seq: number) => {
    const votes = new Map<string, NonNullable<TodoRound["confirms"]>[number]>();
    for (const event of about("confirm", seq)) {
      const { onBehalf } = parseValue<{ onBehalf: string }>(event.value);
      const principal = onBehalf || event.by_id;
      if (confirmPool.includes(principal) && !votes.has(principal))
        votes.set(principal, {
          by: nameOf(event.by_id),
          at: event.at,
          ...(onBehalf ? { onBehalf } : {}),
        });
    }
    return [...votes.values()];
  };
  return mine.flatMap((event): TodoRound[] => {
    const { ev: kind, seq } = event;
    if (!isOpener(kind)) return [];
    const saved = parseValue<Pick<TodoRound, "questions" | "text" | "points">>(
      event.value,
    );
    const base = {
      id: qaId(seq),
      kind,
      round: event.round,
      by: nameOf(event.by_id),
      at: event.at,
    };
    if (kind === "ask")
      return [
        {
          ...base,
          questions: saved.questions || [],
          assumed: about("assume", seq).length > 0,
          answers: about("answer", seq).map(({ by_id, at, value }) => ({
            by: nameOf(by_id),
            at,
            items:
              parseValue<{
                items: NonNullable<TodoRound["answers"]>[number]["items"];
              }>(value).items || [],
          })),
        },
      ];
    return [
      {
        ...base,
        ...(kind === "draft"
          ? { text: saved.text || "" }
          : { points: saved.points || [] }),
        confirms: confirmsOf(seq),
        fixes: about("fix", seq).map((fix) => handledBy(fix, context)),
      },
    ];
  });
}

export interface TodoTurn {
  /** 輪到這一步做：前面都過、還沒標完成、沒停掉 */
  open: boolean;
  isStopped: boolean;
  /** 後面的步驟已經有人動 */
  isLaterTouched: boolean;
}
export function todoStates(
  step: NewStep,
  turn: TodoTurn,
  context: StateContext,
): TodoState[] {
  // 前一個做法做完才輪到下一個
  let isPreviousDone = true;
  return (step.actions || []).map((action) => {
    const state = todoState(step, action, turn, isPreviousDone, context);
    isPreviousDone = isPreviousDone && state.state === "done";
    return state;
  });
}
function todoState(
  step: NewStep,
  action: StepTodo,
  { open, isStopped, isLaterTouched }: TodoTurn,
  isPreviousDone: boolean,
  context: StateContext,
): TodoState {
  const { events, resets, isLive, eligible, nameOf, me, may } = context;
  const ask = action.type === "ask" ? action : null;
  const mine = events.filter(
    (event) =>
      event.step_id === step.id &&
      event.condition_id === action.id &&
      isLive(event),
  );
  const askPool = ask ? eligible(ask.who) : [];
  const confirmPool = action.confirm ? eligible(action.confirm) : askPool;
  const mode = ask?.mode ?? "any";
  const rounds = roundsOf(mine, confirmPool, context);
  const current = rounds.at(-1);
  const answers = current?.answers ?? [];
  const lock = mine.findLast(({ ev }) => ev === "lock");
  const escalation = lastEscalation(events, step.id, action.id, resets);

  // 說不對的次數用完，負責人再給一次就多一輪
  const extra = mine.filter(
    ({ ev, value }) => ev === "retry" && parseValue(value).why === "rounds",
  ).length;
  const limit = ask?.maxRounds ?? null;
  const maxRounds = limit === null ? null : limit + extra;
  const roundsUsed = mine.filter(({ ev }) =>
    ["ask", "fix"].includes(ev),
  ).length;
  const hasRoundsLeft = maxRounds === null || roundsUsed < maxRounds;

  const hasAnswered = (id: string) =>
    answers.some(({ by }) => by.participantId === id);
  const isAnswered = () =>
    current?.assumed ||
    (mode === "all"
      ? askPool.length > 0 && askPool.every(hasAnswered)
      : answers.length > 0);
  const stateOf = (): TodoState["state"] => {
    if (lock) return "done";
    if (escalation?.ev === "escalate") return "escalated";
    if (!current) return "todo";
    if (current.kind !== "ask")
      return current.fixes?.length ? "fix" : "confirming";
    if (!isAnswered()) return "waiting";
    return ask?.restate ? "answered" : "done";
  };
  const state = stateOf();
  const isTurn = open && isPreviousDone;
  const seats: Seats = approvalSeats(
    approvalActors(confirmPool, [], context.delegations),
    (current?.confirms ?? []).map(({ by, onBehalf }) => ({ ...by, onBehalf })),
    me,
    nameOf,
  );
  const openId =
    isTurn && current && (state === "waiting" || state === "confirming")
      ? current.id
      : null;
  const waitsFor = state === "confirming" ? seats.pending : askPool;
  const locked = lock
    ? (lockedVersions([lock], () => true, nameOf)[0] ?? null)
    : null;

  const isHuman = me?.kind === "human";
  const mayChange = (id: string) =>
    [...confirmPool, ...eligible([{ kind: "requester" }])].includes(id);
  const canWrite =
    isTurn &&
    may.report(step) &&
    (["todo", "answered", "fix"].includes(state) ||
      (state === "done" && !!ask && !ask.restate && hasRoundsLeft));
  return {
    id: action.id,
    type: action.type,
    state,
    ...(ask
      ? {
          who: askPool.map((id) => nameOf(id)),
          noAnswer: ask.noAnswer,
          restate: ask.restate,
        }
      : {}),
    confirmers: ask && !ask.restate ? [] : seats.eligible,
    confirmOwners: confirmPool,
    confirmPending: seats.pending,
    choices: seats.choices,
    ...(seats.delegates ? { delegates: seats.delegates } : {}),
    mode,
    maxRounds,
    roundsUsed,
    openId,
    rounds,
    locked,
    escalated:
      state === "escalated" && escalation
        ? parseValue<{ why: string }>(escalation.value).why || null
        : null,
    ...(openId && !waitsFor.length
      ? { warning: "現在沒有人能回答或確認" }
      : {}),
    canWrite,
    canAsk: canWrite && !!ask && hasRoundsLeft,
    canAnswer:
      !!openId &&
      state === "waiting" &&
      isHuman &&
      askPool.includes(me.id) &&
      !hasAnswered(me.id),
    canConfirm:
      !!openId && state === "confirming" && isHuman && seats.choices.length > 0,
    canNewVersion:
      !!locked &&
      isHuman &&
      (may.manage || (mayChange(me.id) && !isLaterTouched && !isStopped)),
    canEscalate: state === "escalated" && isHuman && may.manage,
  };
}

/** 給 AI 看的下一步：只用平台固定的句子和代號 */
export function actionNext(actions: TodoState[] | undefined) {
  const action = actions?.find(({ state }) => state !== "done");
  if (!action) return null;
  const { id, type, state, restate, canAsk } = action;
  const tool = `aigile_step_ask，actionId=${id}`;
  const notes: Partial<Record<TodoState["state"], string>> =
    type === "intake"
      ? {
          todo: `收件整理：整理成需求草稿（${tool}，op=draft）`,
          fix: `有人說草稿不對，照 actions 裡的意見改好再送（${tool}，op=draft）`,
          confirming: "等人看過收件草稿",
        }
      : {
          todo: `先問問題：一次列出要問的題目（${tool}，op=ask）${restate ? "；沒有要問的可以直接整理重點（op=restate）" : ""}`,
          waiting: "等人回答問題",
          answered: `答好了：整理成幾點給人確認（${tool}，op=restate）${canAsk ? "，不夠清楚可以再問一輪（op=ask）" : ""}；照建議先假設的那幾點要標 assumed`,
          fix: `有人說整理得不對，照 actions 裡的意見再整理（${tool}，op=restate）`,
          confirming: "等人確認整理的重點",
        };
  return {
    actionId: id,
    state,
    note: state === "escalated" ? "等專案負責人決定" : notes[state] || "",
  };
}
