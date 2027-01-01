// 下一步給誰：標完成、選答案時指定，沒指定用預設；之後可以改給同角色的別人。記在步驟事件（assign）
import { ne, type SQL } from "drizzle-orm";
import { ApiError, invalid, type Person, type Statement } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { notifications } from "../../db/schema.ts";
import {
  rolesOf,
  showCandidate,
  type Choosable,
  type DoerSource,
  type FlowAssignPeople,
  type StepPick,
} from "./flow-assign-people.ts";
import type { CardStep } from "../flow-card-types.ts";
import {
  addEventIf,
  addLogIf,
  dismiss,
  isRequest,
  personLog,
} from "./flow-card-writes.ts";
import { clean } from "../state/flow-guide-text.ts";
import type { LoadedNewFlow } from "../flow-loaded-types.ts";

const SHOWN = 8;
const MAX_NEXT = 10;

/** 要寫進去的人選 */
export interface Assignment {
  stepId: string;
  name: string;
  to: string;
  how: DoerSource;
  reason?: string;
}
interface Deps {
  orm: Orm;
  nowIso(): string;
  people: Pick<FlowAssignPeople, "candidatesOf" | "picksAfter">;
}

/** 給 AI 看的一行一位 */
const lineOf = ({
  name,
  participantId,
  online,
  busy,
  didSameRole,
  duty,
}: Choosable) =>
  `${clean(name, 20)}（${participantId}，${online ? "在線" : "不在線"}、手上 ${busy} 張${didSameRole ? "、做過這張卡同角色的步驟" : ""}${duty ? `、${duty}` : ""}）`;
export const linesOf = (list: Choosable[]) =>
  list.slice(0, SHOWN).map(lineOf).join("；");
export const viewPick = (
  loaded: LoadedNewFlow,
  { step, kept, best, list }: StepPick,
) => ({
  stepId: step.id,
  name: step.name,
  roles: rolesOf(step),
  required: !kept,
  ...(kept
    ? {
        current: {
          participantId: kept.id,
          name: loaded.people.get(kept.id)?.name || "?",
        },
      }
    : {}),
  ...(best ? { suggested: best.participantId } : {}),
  candidates: list.map(showCandidate),
});
function readNext(value: unknown): { stepId?: string; to: string }[] {
  if (value === undefined || value === null) return [];
  const isNext = (item: unknown): item is { stepId?: string; to: string } => {
    if (!item || typeof item !== "object") return false;
    const { stepId, to } = item as Record<string, unknown>;
    return (
      typeof to === "string" &&
      (stepId === undefined || typeof stepId === "string")
    );
  };
  if (!Array.isArray(value) || value.length > MAX_NEXT || !value.every(isNext))
    throw invalid("next 要是 [{ stepId, to }]，to 是 participantId");
  return value;
}

export function flowAssign({
  orm,
  nowIso,
  people: { candidatesOf, picksAfter },
}: Deps) {
  /** AI 標完成一定要指定；人沒指定就用預設的那位 */
  function nextRequired(left: StepPick[]) {
    const lines = left.map(({ step, list }) => {
      const more =
        list.length > SHOWN ? `；另外 ${list.length - SHOWN} 位` : "";
      return `標完成要指定下一步「${clean(step.name)}」給誰（可以給自己）：再呼叫一次，加 next=[{stepId:"${step.id}", to:"p_…"}]。可以給：${linesOf(list)}${more}`;
    });
    return new ApiError(409, "NEXT_REQUIRED", lines.join("\n"), {
      candidates: left.map(({ step, list }) => ({
        stepId: step.id,
        name: step.name,
        candidates: list.map(showCandidate),
      })),
    });
  }
  /** 檢查送來的 next，回要寫的人選；不寫資料庫。optionId：在決策點選答案，沒挑就之後由平台挑 */
  async function plan(
    card: Card,
    loaded: LoadedNewFlow,
    steps: CardStep[],
    stepId: string,
    me: Person,
    next: unknown,
    optionId: string | null = null,
  ): Promise<Assignment[]> {
    const given = readNext(next);
    const picks = await picksAfter(card, loaded, steps, stepId, optionId);
    const rows: (Assignment & { isKept: boolean })[] = [];
    for (const { stepId: id, to } of given) {
      const onlyPick = picks.length === 1 ? picks[0] : undefined;
      const pick = id ? picks.find(({ step }) => step.id === id) : onlyPick;
      if (!pick)
        throw invalid(
          picks.length
            ? `next 的 stepId 要是接下來要挑人的步驟：${picks.map(({ step }) => `${step.id}（${clean(step.name)}）`).join("、")}`
            : "接下來沒有要挑人的步驟，不用帶 next",
        );
      const { step, list, kept } = pick;
      if (!list.some(({ participantId }) => participantId === to))
        throw invalid(
          `「${clean(step.name)}」不能給這一位；可以給：${linesOf(list)}`,
        );
      if (rows.some((row) => row.stepId === step.id))
        throw invalid("next 同一步只能給一位");
      rows.push({
        stepId: step.id,
        name: step.name,
        to,
        how: "picked",
        isKept: kept?.id === to,
      });
    }
    const left = picks.filter(
      ({ step, kept }) => !kept && !rows.some((row) => row.stepId === step.id),
    );
    if (!optionId) {
      if (left.length && me.kind === "ai") throw nextRequired(left);
      for (const { step, best, isMine } of left)
        if (best)
          rows.push({
            stepId: step.id,
            name: step.name,
            to: best.participantId,
            how: isMine ? "mine" : "default",
            isKept: false,
          });
    }
    return rows
      .filter(({ isKept }) => !isKept)
      .map(({ stepId: id, name, to, how }) => ({ stepId: id, name, to, how }));
  }

  const SOURCES: Partial<Record<DoerSource, string>> = {
    default: "（沒挑，平台預設）",
    mine: "（沒挑，給這張卡的負責人）",
  };
  /** 跟讓下一步開始的那一筆放同一批：分開寫的話，中間有人打開卡片，平台會先挑別人。condition：那一筆真的寫了 */
  function writes(
    { seq }: Card,
    { people }: LoadedNewFlow,
    me: Person,
    rows: Assignment[],
    condition?: SQL,
  ): Statement[] {
    const at = nowIso();
    return rows.flatMap(({ stepId, name, to, how, reason }) => {
      const event = {
        stepId,
        ev: "assign",
        value: { to, how },
        reason,
        by: me.id,
        at,
      };
      const text = `流程「${name}」指定給 ${people.get(to)?.name || "?"}${SOURCES[how] ?? ""}${reason ? `：${reason}` : ""}`;
      const statements = [
        asStatement(addEventIf(orm, seq, event, condition)),
        asStatement(addLogIf(orm, personLog(seq, at, me, text), condition)),
      ];
      // 換人做：原本那一位的「輪到你做」不用再回
      if (how === "reassign")
        statements.push(
          asStatement(
            dismiss(
              orm,
              at,
              isRequest("flowdoer", seq, stepId),
              ne(notifications.recipient_id, to),
            ),
          ),
        );
      return statements;
    });
  }

  /** 給 AI 讀卡用：輪到我、標完成要挑誰；我能改派的步驟可以給誰 */
  async function forAi(
    card: Card,
    loaded: LoadedNewFlow,
    steps: (CardStep & { candidates?: object[] })[],
    isMine: (step: CardStep) => boolean,
  ) {
    const next = [];
    for (const current of steps) {
      if (current.status !== "ready") continue;
      const step = loaded.flow.steps.find(({ id }) => id === current.stepId);
      if (step && current.canAssign)
        current.candidates = (await candidatesOf(card, loaded, step)).map(
          showCandidate,
        );
      const isDoing =
        current.version === 2 &&
        current.phase === "doing" &&
        !current.decision &&
        !current.auto;
      if (!isDoing || !isMine(current)) continue;
      const picks = await picksAfter(card, loaded, steps, current.stepId);
      next.push(
        ...picks.map((pick) => ({
          after: current.stepId,
          ...viewPick(loaded, pick),
        })),
      );
    }
    return next;
  }

  return { plan, writes, forAi };
}
export type FlowAssign = ReturnType<typeof flowAssign>;
