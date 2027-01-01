// 新格式的步驟現在的狀態：把誰能做什麼、審查、平台保護、代理都備齊，交給 flow-state.ts 算，結果寫回每一步
import type { Person } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { personRef, type FlowApprovers } from "./flow-approvers.ts";
import { isGiven, type FlowAssignPeople } from "./flow-assign-people.ts";
import type { FlowCardApproval } from "./flow-card-approval.ts";
import { parseManifest } from "./flow-card-diff.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import { reviewInfo, type WorkflowStep } from "./flow-card-steps.ts";
import type { StepMark, StepState } from "../flow-card-types.ts";
import type { Protection } from "../flow-condition-types.ts";
import { conditionsOf } from "../state/flow-conditions.ts";
import { activeDelegations } from "./flow-delegation-rows.ts";
import { JUDGE_ONLINE_MS } from "../state/flow-judge.ts";
import type { CardPeople, LoadedNewFlow, Scope } from "../flow-loaded-types.ts";
import { PROTECT_ACTIONS } from "../flow-rules.ts";
import { ownersOf } from "../flow-select.ts";
import type { ReviewResult } from "../state/flow-state-context.ts";
import { computeV2 } from "../state/flow-state.ts";
import type { Back, Step, Who } from "../flow-types.ts";

const TAIWAN_MS = 8 * 3600_000;

interface Deps extends Pick<
  CardPeople,
  "projectsOf" | "roIn" | "roleNamesIn" | "isManager"
> {
  orm: Orm;
  humansIn: FlowCardLoad["humansIn"];
  stepRule: FlowApprovers["stepRule"];
  approval: FlowCardApproval;
  doerOf: FlowAssignPeople["doerOf"];
}
export function flowCardState({
  orm,
  humansIn,
  stepRule,
  approval: { waiverOf, stepApproval },
  doerOf,
  projectsOf,
  roIn,
  roleNamesIn,
  isManager,
}: Deps) {
  function protectionOf(
    card: Card,
    loaded: LoadedNewFlow,
    step: Step,
  ): Protection | null {
    if (!PROTECT_ACTIONS.has(step.action)) return null;
    const found = stepApproval(card, loaded, step);
    if (!found) return null;
    const { have, need, done, by, missing, note, messageId, shaMismatch } =
      found;
    return {
      have,
      need,
      done,
      by,
      missing,
      asked: !note,
      messageId: messageId || null,
      ...(shaMismatch ? { shaMismatch } : {}),
      eligible: stepRule(card, loaded, step).eligible,
    };
  }
  /** 算好寫進 steps；回傳 flow-state.ts 的結果，加上負責人和條件裡寫的人是誰 */
  async function applyState(
    card: Card,
    loaded: LoadedNewFlow,
    steps: WorkflowStep[],
    ctx: Scope,
    me: Person | null,
  ) {
    const { flow, people, marks, review, sets, definition, v2 } = loaded;
    const { leads, requester } = loaded.v2who;
    const { project, owner_id: ownerId } = card;
    const { events, lock, size } = v2;
    const isLead = me ? await isManager(ctx, me, project) : false;
    const humans = new Set(humansIn(people, project));
    const now = Date.now();
    const has = (person: Person, role: string) =>
      roleNamesIn(person, project).includes(role);
    const markOf = (id: string) =>
      marks.findLast(({ step_id }) => step_id === id);

    // ---------- 條件裡寫的人 ----------
    const humansFor = ({ kind, id = "" }: Who) => {
      if (kind === "lead") return leads;
      if (kind === "requester") return requester ? [requester] : leads;
      if (kind === "person") return humans.has(id) ? [id] : [];
      return [...humans].filter((human) => has(people.get(human)!, id));
    };
    const eligible = (who: Who[]) => [...new Set(who.flatMap(humansFor))];
    const ais = [...people.values()].filter(
      (person) =>
        person.kind === "ai" &&
        person.status === "active" &&
        projectsOf(person).includes(project) &&
        !roIn(person, project),
    );
    /** 沒指定是專案裡全部的 AI，QA 排前面 */
    const aiEligible = (who: Who[] | null) =>
      ais
        .filter(
          (ai) =>
            !who ||
            who.some(({ kind, id = "" }) =>
              kind === "person" ? id === ai.id : has(ai, id),
            ),
        )
        .sort(
          (one, other) =>
            Number(has(other, "QA")) - Number(has(one, "QA")) ||
            one.name.localeCompare(other.name, "zh-Hant"),
        )
        .map(({ id }) => id);
    const aiDown = (id: string) => {
      const ai = people.get(id);
      if (ai?.status !== "active") return "gone";
      const { token_expires_at: expiresAt } = ai;
      return expiresAt && expiresAt < now ? "token" : null;
    };
    const today = new Date(now + TAIWAN_MS).toISOString().slice(0, 10);
    const judgePresence = (id: string) => {
      const ai = people.get(id);
      const seen = ai?.last_seen_at || 0;
      return {
        usable: !aiDown(id),
        seen,
        online: !!seen && now - seen <= JUDGE_ONLINE_MS,
        calls: ai?.wake_day === today ? ai.wake_count || 0 : 0,
        lastCalled: ai?.wake_at || 0,
      };
    };

    // ---------- 看的人能做什麼 ----------
    const isOwner = (step: Step) => {
      if (!me) return false;
      const doer = doerOf(card, loaded, step);
      if (doer && isGiven(doer)) return doer.id === me.id;
      return (
        ownerId === me.id ||
        ownersOf(step).some(({ kind, id }) =>
          kind === "person" ? id === me.id : has(me, id),
        )
      );
    };
    const mayEscalate = ({ escalate }: Back) => {
      if (me?.kind !== "human") return false;
      if (isLead) return true;
      if (escalate?.kind === "person") return escalate.id === me.id;
      return escalate?.kind === "role" && has(me, escalate.id);
    };

    // ---------- 審查、上傳的比較 ----------
    const stateOf = (step: Step, mark: StepMark | null) =>
      reviewInfo(step, mark ?? undefined, review)?.state;
    // 退回之前送的審不算，通過過的也一樣
    const reviewResult = (
      step: Step,
      mark: StepMark | null,
      resetAt: string | null,
    ): ReviewResult => {
      const state = stateOf(step, mark);
      const requestedAt = review?.requestedAt || "";
      if (state === "passed" && resetAt && requestedAt <= resetAt)
        return "waiting";
      if (!state || state === "passed" || state === "notNeeded")
        return "passed";
      return state === "changes" ? "rejected" : "waiting";
    };
    const uploads = sets.flatMap(({ version, manifest }) => {
      const { source, sha, repositories } = parseManifest(manifest);
      if (source !== "local") return [];
      const shas = Array.isArray(repositories)
        ? repositories.map((repo) => repo.sha)
        : [];
      return [[version, sha, ...shas].filter((item) => !!item) as string[]];
    });
    const isOtherRevision =
      !!lock.revision &&
      !!definition.revision &&
      lock.revision !== definition.revision;

    const result = computeV2({
      flow,
      marks,
      events,
      size,
      review: reviewResult,
      reviewOnly: (step, mark, resetAt) =>
        stateOf(step, mark) === "passed" &&
        reviewResult(step, mark, resetAt) === "passed",
      diffDone: (sha) =>
        sha
          ? uploads.some((versions) => versions.includes(sha))
          : uploads.length > 0,
      diffVersions: uploads,
      protect: (step) => protectionOf(card, loaded, step),
      protectionWaived: (step) => !!waiverOf(loaded, step),
      waiveExplicitApprove: (step) =>
        isOtherRevision && !!waiverOf(loaded, step),
      eligible,
      aiEligible,
      aiDown,
      judgePresence,
      delegations: await activeDelegations(orm, project, humans, now, ctx),
      isActiveHuman: (id) => humans.has(id),
      now,
      ownerId,
      nameOf: (id) => personRef(people, id),
      me,
      oldClosed: (id) =>
        ["done", "skipped"].includes(
          steps.find(({ stepId }) => stepId === id)?.status ?? "",
        ),
      may: {
        own: isOwner,
        report: (step) => isOwner(step) || isLead,
        escalate: mayEscalate,
        manage: isLead && me?.kind === "human",
      },
    });

    for (const current of steps) {
      const state = result.steps.get(current.stepId);
      if (!state) continue;
      for (const condition of conditionsOf(state, "judge"))
        if (condition.turn === "lead" && condition.judgeAssignment)
          condition.judgeAssignment.leads = leads.map((id) =>
            personRef(people, id),
          );
      // 退回作廢的標記不算這一步的結果，紀錄在 history
      if (!state.mark && markOf(current.stepId)) {
        delete current.revision;
        delete current.at;
        delete current.by;
        delete current.reason;
        delete current.sha;
      }
      const step = flow.steps.findLast(({ id }) => id === current.stepId)!;
      if (me && !state.kind && !("auto" in step && step.auto))
        current.canMark = isOwner(step) || isLead;
      Object.assign(current, stateFields(state, lock.revision));
    }
    return { ...result, leads, eligible };
  }
  return { applyState };
}
export type FlowCardState = ReturnType<typeof flowCardState>;
export type AppliedState = Awaited<ReturnType<FlowCardState["applyState"]>>;

/** 有的欄位才帶。status 是 null 就照前面的步驟算 */
function stateFields(state: StepState, flowRevision: number) {
  const { backCount } = state;
  return {
    status: state.status || "pending",
    version: 2,
    phase: state.phase,
    when: state.when,
    conditions: state.conditions,
    ...(state.actions ? { actions: state.actions } : {}),
    ...(state.text ? { text: state.text } : {}),
    ...(state.back ? { back: state.back } : {}),
    ...(backCount && Object.keys(backCount).length ? { backCount } : {}),
    escalated: state.escalated,
    flowRevision,
    ...(state.notRun ? { notRun: state.notRun } : {}),
    ...(state.branch ? { branch: true } : {}),
    ...(state.noDoer ? { noDoer: true } : {}),
    ...(state.kind ? { kind: state.kind, decision: state.decision } : {}),
    ...(state.auto ? { auto: state.auto } : {}),
    ...(state.stopped ? { stopped: state.stopped } : {}),
    ...(state.held ? { held: state.held } : {}),
    ...(state.history ? { history: state.history } : {}),
  };
}
