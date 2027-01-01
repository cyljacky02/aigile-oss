// 一步的同意：誰的算、要幾位、綁哪個版本、從什麼時候之後才算。訊息上按的和卡片上按的合在一起
import { askItems, mentionsCard } from "./approval-asks.ts";
import type { Card } from "../../cards/card-view.ts";
import {
  MAX_MISSING,
  personRef,
  summary,
  type ApprovalProgress,
  type ApprovalRule,
  type FlowApprovers,
} from "./flow-approvers.ts";
import type { Resets, StepEvent, Vote } from "../flow-card-types.ts";
import {
  isNewFlow,
  type LoadedFlow,
  type LoadedNewFlow,
  type ReleaseBatches,
  type SavedApproval,
} from "../flow-loaded-types.ts";
import { protectSha, resetsOf } from "../state/flow-progress.ts";
import { ancestors, isV2, PROTECT_ACTIONS } from "../flow-rules.ts";
import { approvalEvent } from "./flow-seats.ts";
import type { Flow, Step } from "../flow-types.ts";

/** 以前「緊急版上線，整合要重跑」留下的事件；現在不會再寫，舊資料還要認得 */
const URGENT_BASE = "__collectionUrgentBase__";

/** 請示引用的上線批次還算不算數 */
type BatchState = NonNullable<ReturnType<ReleaseBatches["approvalState"]>>;
export interface StepApprovalState extends ApprovalProgress {
  messageId?: string;
  batch?: BatchState;
  /** 請示有好幾個程式庫 */
  items?: ApprovalProgress[];
  /** 請示的版本跟卡上交的不一樣 */
  shaMismatch?: { asked: string[]; reported: string };
  note?: string;
}
/** 同一個人之後撤回了 */
export const isWithdrawn = (events: StepEvent[], vote: StepEvent) =>
  events.some(
    ({ ev, by_id, seq }) =>
      ev === "withdraw" && by_id === vote.by_id && seq > vote.seq,
  );
/** 現在還算數的標記；退回作廢的不算 */
export function liveMark(
  { marks }: Pick<LoadedFlow, "marks">,
  stepId: string,
  { at: resetAt }: Resets,
) {
  const mark = marks.find(
    ({ step_id, status }) =>
      step_id === stepId && ["done", "skipped"].includes(status),
  );
  const since = resetAt.get(stepId);
  return mark && (since === undefined || mark.at > since) ? mark : null;
}
/** 提交、推主分支、部署這一步交的版本；沒交、其他動作不比對 */
export const reportedSha = (
  flow: Pick<Flow, "steps">,
  step: Step,
  events: StepEvent[],
  resets: Resets,
) =>
  ["commit", "pushMain", "deploy"].includes(step.action)
    ? protectSha(flow, step, events, resets.seq)
    : null;

/**
 * 什麼時候之後的同意才算：提交要在前面每一步都做完之後，推、部署、遷移要在提交做完之後。
 * null 是還不能算
 */
export function readySince(
  loaded: LoadedFlow,
  step: Step,
  resets: Resets,
): string | null {
  const { flow } = loaded;
  const events = loaded.v2?.events ?? [];
  const before = ancestors(flow, step.id);
  const marksOf = (action: string) =>
    flow.steps
      .filter((item) => item.action === action && before.has(item.id))
      .map(({ id }) => liveMark(loaded, id, resets));
  const times: (string | undefined)[] = [resets.at.get(step.id)];
  if (events.some(({ condition_id }) => condition_id === URGENT_BASE))
    for (const mark of marksOf("integrate")) {
      if (mark?.status !== "done") return null;
      times.push(mark.at);
    }
  if (step.action === "commit") {
    for (const id of before)
      times.push(resets.at.get(id), liveMark(loaded, id, resets)?.at);
    for (const { step_id, ev, at } of events)
      if (
        before.has(step_id) &&
        ["approve", "choose", "release", "judge"].includes(ev)
      )
        times.push(at);
  } else {
    const commits = marksOf("commit");
    if (commits.length && commits.every((mark) => !mark)) return null;
    times.push(...commits.map((mark) => mark?.at));
  }
  return times.reduce<string>(
    (last, time) => (time && time > last ? time : last),
    "",
  );
}

interface Deps extends Pick<FlowApprovers, "stepRule"> {
  cardKey(card: Card): string;
  releaseBatches: Pick<ReleaseBatches, "approvalState">;
}
export function flowCardApproval({
  cardKey,
  releaseBatches: { approvalState },
  stepRule,
}: Deps) {
  // ---------- 專案設成不用先問 ----------
  /** recorded：已經照不用先問做完的，之後規則改回要問也不回頭擋 */
  function waiverOf(loaded: LoadedFlow, step: Step) {
    if (!isNewFlow(loaded)) return null;
    if (!PROTECT_ACTIONS.has(step.action) || !isV2(step)) return null;
    const resets = resetsOf(loaded.v2.events);
    const mark = liveMark(loaded, step.id, resets);
    const events = loaded.v2.events.filter(
      ({ step_id, seq }) =>
        step_id === step.id && seq > (resets.seq.get(step.id) || 0),
    );
    if (mark?.status === "done")
      return events.some(
        ({ ev, at }) => ev === "protectionWaived" && at === mark.at,
      )
        ? { recorded: true as const, sha: mark.sha }
        : null;
    const hold = events.findLast(
      ({ condition_id, ev }) =>
        condition_id === "sys" && (ev === "hold" || ev === "unhold"),
    );
    if (hold?.ev === "hold") return null;
    return loaded.waivers?.get(step.action) ?? null;
  }

  // ---------- 一步同意了沒 ----------
  /** 卡片上按的。綁當時交的版本，之後改交別的就不算；標完成之後按的也不算 */
  function votesOnCard(
    loaded: LoadedNewFlow,
    step: Step,
    { eligible }: ApprovalRule,
  ): Vote[] {
    const { events } = loaded.v2;
    const resets = resetsOf(events);
    const since = readySince(loaded, step, resets);
    const kept = liveMark(loaded, step.id, resets);
    const sha = protectSha(loaded.flow, step, events, resets.seq);
    if (since === null || !sha) return [];
    const mine = events.filter(
      ({ step_id, condition_id }) =>
        step_id === step.id && condition_id === "sys",
    );
    return mine.flatMap((event): Vote[] => {
      const { ev, seq, at, by_id } = event;
      if (ev !== "approve" || seq <= (resets.seq.get(step.id) || 0)) return [];
      if (isWithdrawn(mine, event)) return [];
      if (at <= since || (kept && at > kept.at)) return [];
      const vote = approvalEvent(event.value);
      if (vote.sha !== sha || !eligible.includes(vote.onBehalf || by_id))
        return [];
      return [
        {
          ...personRef(loaded.people, by_id),
          via: "card",
          at,
          ...(vote.onBehalf ? { onBehalf: vote.onBehalf } : {}),
        },
      ];
    });
  }
  /** 一則請示的進度：每一項都夠才算 */
  function askProgress(
    card: Card,
    loaded: LoadedFlow,
    step: Step,
    ask: LoadedFlow["asks"][number],
    rule: ApprovalRule,
    saved: SavedApproval[],
    shaWanted: string | null = null,
  ): StepApprovalState | null {
    const all = askItems(ask.text, loaded.repos);
    const items = all.filter(({ action }) => action === step.action);
    if (!items.length) return null;
    const batch = approvalState(ask.text, card.project, loaded.batches, all);
    const isVoid = batch?.valid === false;
    // 兩個程式庫一起請示時，其中一項對上就算
    const isOther =
      shaWanted !== null && !items.some(({ sha }) => sha === shaWanted);
    const counted =
      isVoid || isOther
        ? []
        : saved.filter(({ message_id }) => message_id === ask.id);
    const progress = items.map((item) =>
      summary(item, rule, counted, loaded.people),
    );
    return {
      ...progress[0],
      messageId: ask.id,
      done: !isVoid && !isOther && progress.every(({ done }) => done),
      ...(batch ? { batch } : {}),
      ...(progress.length > 1 ? { items: progress } : {}),
      ...(isOther
        ? {
            shaMismatch: {
              asked: items.map(({ sha }) => sha),
              reported: shaWanted,
            },
          }
        : {}),
    };
  }
  /** 已經標完成的，標之前記下的同意照當時的算，不回頭擋 */
  function keptApproval(
    card: Card,
    loaded: LoadedFlow,
    step: Step,
    rule: ApprovalRule,
    saved: SavedApproval[],
  ): StepApprovalState | null {
    if (step.action === "commit") {
      const progress = summary(step, rule, saved, loaded.people, {
        isAny: true,
      });
      const messageId = saved.find(
        ({ action }) => action === "commit",
      )?.message_id;
      return messageId ? { ...progress, messageId } : progress;
    }
    for (const ask of loaded.asks) {
      const found = askProgress(card, loaded, step, ask, rule, saved);
      if (found) return found;
    }
    return null;
  }
  /** 只看最新一則請這個動作的，舊請示、別的版本不合算。null 是不用同意 */
  function messageApproval(
    card: Card,
    loaded: LoadedFlow,
    step: Step,
  ): StepApprovalState | null {
    const rule = stepRule(card, loaded, step);
    const { recs, people } = loaded;
    if (!rule.need) return null;
    if (!PROTECT_ACTIONS.has(step.action))
      return summary({ action: step.action }, rule, recs, people, {
        isAny: true,
      });
    const events = loaded.v2?.events ?? [];
    const resets = resetsOf(events);
    const kept = liveMark(loaded, step.id, resets);
    if (kept?.status === "done") {
      const saved = recs.filter(({ at }) => at <= kept.at);
      const old = keptApproval(card, loaded, step, rule, saved);
      if (old?.done) return old;
    }
    const since = readySince(loaded, step, resets);
    const wanted = loaded.v2
      ? reportedSha(loaded.flow, step, events, resets)
      : null;
    const saved = since === null ? [] : recs.filter(({ at }) => at > since);
    for (const ask of loaded.asks) {
      if (!mentionsCard(cardKey(card), ask.text)) continue;
      const found = askProgress(card, loaded, step, ask, rule, saved, wanted);
      if (found) return found;
    }
    return {
      action: step.action,
      have: 0,
      need: rule.need,
      done: false,
      by: [],
      missing: rule.eligible
        .slice(0, MAX_MISSING)
        .map((id) => personRef(people, id)),
      note: "還沒有請示",
    };
  }
  /** null 是不用同意，或專案設成不用先問 */
  function stepApproval(
    card: Card,
    loaded: LoadedFlow,
    step: Step,
  ): StepApprovalState | null {
    if (waiverOf(loaded, step)) return null;
    const asked = messageApproval(card, loaded, step);
    if (!asked || asked.items || !PROTECT_ACTIONS.has(step.action))
      return asked;
    const onCard = isNewFlow(loaded)
      ? votesOnCard(loaded, step, stepRule(card, loaded, step))
      : [];
    if (!onCard.length) return asked;
    // 版本對不上時，訊息上的不算，卡上按的照算。每個名額只算最早一票
    const votes = new Map<string, Vote>();
    const inOrder = [...(asked.shaMismatch ? [] : asked.by), ...onCard].sort(
      (one, other) => (one.at ?? "").localeCompare(other.at ?? ""),
    );
    for (const vote of inOrder) {
      const principal = vote.onBehalf || vote.participantId;
      if (!votes.has(principal)) votes.set(principal, vote);
    }
    const by = [...votes.values()];
    const done = by.length >= asked.need;
    const { shaMismatch, ...progress } = asked;
    delete progress.note;
    return {
      ...progress,
      have: by.length,
      by,
      done,
      missing: done
        ? []
        : asked.missing.filter(
            ({ participantId }) => !votes.has(participantId),
          ),
      ...(shaMismatch && !done ? { shaMismatch } : {}),
    };
  }
  return { waiverOf, stepApproval };
}
export type FlowCardApproval = ReturnType<typeof flowCardApproval>;
