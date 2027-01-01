// 一張卡的流程（卡片內容的 workflow）：每一步的狀態、接下來做什麼、給 AI 的說明。
// 讀的時候順便往下走：叫醒輪到的人、跑自動步驟、存欄和那一句話。順序不能換，前一個會影響後一個
import type { Person } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import type { FlowAdvance } from "./flow-advance.ts";
import { personRef } from "./flow-approvers.ts";
import type { FlowAssign } from "./flow-assign.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import { flowFields } from "./flow-card-fields.ts";
import type { FlowCardNext, NextStep } from "./flow-card-fields.ts";
import type { FlowCardState } from "./flow-card-state.ts";
import {
  readySteps,
  type FlowCardSteps,
  type WorkflowStep,
} from "./flow-card-steps.ts";
import type { FlowCardSync } from "./flow-card-sync.ts";
import type { CardStep } from "../flow-card-types.ts";
import type { FlowCardUpkeep } from "./flow-card-upkeep.ts";
import { flowText } from "../state/flow-guide.ts";
import {
  isNewFlow,
  type CardPeople,
  type LoadedFlow,
  type LoadedNewFlow,
  type NoFlow,
  type ReleaseBatches,
  type Scope,
  type WorkflowOptions,
  type WorkflowView,
} from "../flow-loaded-types.ts";
import { resetsOf } from "../state/flow-progress.ts";
import { isV2 } from "../flow-rules.ts";
import { stateView, type StateView } from "../state/flow-saved-state.ts";
import { ownersOf } from "../flow-select.ts";
import {
  flowSkillCatalog,
  resolveFlowSkills,
  withSkillInstallation,
} from "../flow-skills.ts";
import type { FlowStage } from "./flow-stage.ts";
import { manualStatus } from "../state/flow-status.ts";
import type { FlowTurns } from "./flow-turns.ts";
import type { Step } from "../flow-types.ts";

const OVER = ["done", "skipped", "notRun"];

interface Deps extends Pick<CardPeople, "roIn" | "roleNamesIn" | "isManager"> {
  orm: Orm;
  cardKey(card: Card): string;
  releaseBatches: Pick<ReleaseBatches, "workflowMetadata">;
  load: FlowCardLoad["load"];
  settings: Pick<FlowCardSteps, "basicSteps">;
  nextOf: FlowCardNext["nextOf"];
  applyState: FlowCardState["applyState"];
  syncState: FlowCardSync["syncState"];
  upkeep: Pick<FlowCardUpkeep, "repairLocks" | "addTimeouts">;
  wakeDoers: FlowTurns["run"];
  picksForAi: FlowAssign["forAi"];
  advance: FlowAdvance["advance"];
  stageOf: FlowStage["view"];
  /** flow-outside.ts：發通知、跑自動步驟 */
  dispatch(
    card: Card,
    loaded: LoadedNewFlow,
    steps: WorkflowStep[],
    ctx: Scope,
    me: Person | null,
  ): Promise<unknown>;
}

export function flowCardView({
  orm,
  cardKey,
  releaseBatches: { workflowMetadata },
  load,
  settings: { basicSteps },
  nextOf,
  applyState,
  syncState,
  upkeep: { repairLocks, addTimeouts },
  wakeDoers,
  picksForAi,
  advance,
  stageOf,
  dispatch,
  roIn,
  roleNamesIn,
  isManager,
}: Deps) {
  // ---------- 發布批次、技能 ----------
  /** 上線批次替它結案的。之後有人退回、換版、跳步，就照流程算 */
  function releasedState({ people, v2 }: LoadedNewFlow): StateView | null {
    const { state } = v2.lock;
    if (!state?.includes('"releaseBatch":')) return null;
    const saved = stateView(state, people);
    const isMoved = v2.events.some(
      ({ ev, at }) =>
        ["back", "version", "jump"].includes(ev) && at >= (saved?.doneAt ?? ""),
    );
    return isMoved ? null : saved;
  }
  async function addSkills(
    { project }: Card,
    { flow, v2 }: LoadedNewFlow,
    steps: WorkflowStep[],
  ) {
    const using = flow.steps.flatMap((step) =>
      isV2(step) && step.skills?.length ? [step] : [],
    );
    if (!using.length) return;
    const catalog = await flowSkillCatalog(orm, project);
    const since = resetsOf(v2.events).seq;
    for (const { id, skills } of using) {
      const current = steps.find(({ stepId }) => stepId === id);
      if (!current) continue;
      current.skills = resolveFlowSkills(skills, catalog);
      const used = v2.events.findLast(
        ({ step_id, ev, seq }) =>
          step_id === id && ev === "skillsUsed" && seq > (since.get(id) || 0),
      );
      if (used)
        current.skillsUsed = JSON.parse(used.value ?? "null") as object[];
    }
  }
  /** AI 看自己要做的步驟時，加上它裝了哪一版 */
  async function shareSkills(
    { project }: Card,
    steps: WorkflowStep[],
    next: NextStep[],
    me: Person | null,
  ) {
    for (const step of steps) {
      if (!step.skills?.length) continue;
      const isMine = !step.doer || step.doer.participantId === me?.id;
      if (me?.kind === "ai" && isMine)
        step.skills = await withSkillInstallation(
          orm,
          project,
          step.skills,
          me.id,
        );
      const { skills, skillsUsed } = step;
      const item = next.find(({ stepId }) => stepId === step.stepId);
      if (item)
        Object.assign(item, { skills, ...(skillsUsed ? { skillsUsed } : {}) });
    }
  }

  // ---------- 給 AI 的說明 ----------
  async function guideFor(
    me: Person,
    card: Card,
    loaded: LoadedNewFlow,
    steps: WorkflowStep[],
    next: NextStep[],
    leads: string[],
  ) {
    const { flow, people, v2 } = loaded;
    const { owner_id: ownerId, project } = card;
    const doesStep = (person: Person | undefined, step: Step) =>
      ownersOf(step).some(({ kind, id }) =>
        kind === "person"
          ? id === person?.id
          : !!person && roleNamesIn(person, project).includes(id),
      );
    // 卡片負責人本來就擔任這一步就是他，不是才看角色
    const isMine = ({ stepId, doer }: CardStep) => {
      const step = flow.steps.find(({ id }) => id === stepId);
      if (!step) return false;
      if (doer) return doer.participantId === me.id;
      return doesStep(people.get(ownerId ?? ""), step)
        ? ownerId === me.id
        : doesStep(me, step);
    };
    for (const { auto } of steps)
      if (auto)
        auto.deciderNames = Object.fromEntries(
          (auto.deciders ?? []).map((id) => [id, people.get(id)?.name || ""]),
        );
    const pickNext = await picksForAi(card, loaded, steps, isMine);
    const text = flowText({
      pickNext,
      cardId: cardKey(card),
      flow,
      steps,
      events: v2.events,
      size: v2.size,
      me,
      mine: isMine,
      leads: leads.map((id) => personRef(people, id)),
      newer: v2.newer,
    });
    // 對方回的話放 detail（AI 讀取時標成不能信的內容）
    for (const { auto } of steps) {
      if (!auto) continue;
      delete auto.deciderNames;
      if (!auto.result) continue;
      auto.detail = auto.result;
      delete auto.result;
    }
    // 決策點是設定的人選，不是這裡的負責人
    const listed: Partial<WorkflowStep>[] = [...steps, ...next];
    for (const step of listed)
      if (step.decision) {
        delete step.assignee;
        delete step.assignees;
        delete step.anyOne;
      }
    return { text, pickNext };
  }

  /** 沒走流程的卡 */
  async function withoutFlow(
    card: Card,
    ctx: Scope,
    { manual, definition }: NoFlow,
    me: Person | null,
    metadata: object,
  ): Promise<WorkflowView | null> {
    if (manual) {
      const view = {
        flowId: null,
        manual,
        canAttach:
          me?.kind === "human" &&
          !roIn(me, card.project) &&
          (await isManager(ctx, me, card.project)),
      };
      return view;
    }
    if (definition.mode !== "configured" && !Object.keys(metadata).length)
      return null;
    const note = "這張卡沒套流程，照 AI 自己判斷";
    const view = { flowId: null, note, ...metadata };
    return view;
  }

  async function cardWorkflow(
    card: Card,
    ctx: Scope,
    given: LoadedFlow | NoFlow | null = null,
    me: Person | null = null,
    options: WorkflowOptions = {},
  ): Promise<WorkflowView | null> {
    const loaded = given ?? (await load(card, ctx));
    const metadata = loaded.manual
      ? {}
      : await workflowMetadata(card, ctx, loaded);
    if (!loaded.flow) return withoutFlow(card, ctx, loaded, me, metadata);
    const { definition, flow, people, marks } = loaded;
    const again = async () =>
      cardWorkflow(card, ctx, await load(card, ctx, loaded), me, options);
    const locked = isNewFlow(loaded) ? loaded : null;
    const steps = basicSteps(card, loaded, metadata);
    const stepOf = (id: string) =>
      steps.findLast((step) => step.stepId === id)!;

    const applied = locked
      ? await applyState(card, locked, steps, ctx, me)
      : null;
    const released = locked && releasedState(locked);
    const finish = (fields: Partial<WorkflowStep>) => {
      for (const step of steps)
        if (!OVER.includes(step.status)) Object.assign(step, fields);
    };
    if (released)
      finish({
        status: "notRun",
        phase: "done",
        notRun: "已隨發布批次結案",
        conditions: [],
        actions: [],
        decision: null,
        auto: null,
      });
    const ready = readySteps(flow.steps, steps);
    const next = options.stepsOnly
      ? []
      : ready.map((step) =>
          nextOf(
            card,
            loaded,
            step,
            stepOf(step.id),
            !!applied?.steps.has(step.id),
            me,
          ),
        );
    for (const { id } of ready) {
      const current = stepOf(id);
      if (current.status === "pending") current.status = "ready";
    }

    let state = released;
    if (locked && applied) {
      const { events } = locked.v2;
      await addSkills(card, locked, steps);
      const last = events.findLast(
        ({ ev }) => ev === "pause" || ev === "resume",
      );
      const mayRun =
        !released && last?.ev !== "pause" && !manualStatus(events)?.parent;
      if (mayRun) {
        await wakeDoers(card, locked, steps, ctx, me); // 要在對外通知之前，同一位才不會收兩次
        await dispatch(card, locked, steps, ctx, me);
      }
      if (!released) {
        await addTimeouts(card, locked, steps);
        state = await syncState(card, locked, steps, applied, ctx, me);
      }
      if (await repairLocks(card, locked, steps, me)) return again();
      if (state?.kind === "parentClosed")
        finish({
          status: "skipped",
          phase: "skipped",
          reason: "隨母卡結案",
          canMark: false,
        });
      // 剛套上流程：第一步自動選了的話，用寫入後的結果
      if (locked.v2.fresh && mayRun) {
        locked.v2.fresh = false;
        const actor =
          me ?? people.get(card.owner_id ?? "") ?? people.get(card.created_by);
        const advanced = await advance(
          card,
          locked,
          steps,
          actor,
          ctx,
          options,
        );
        if (advanced) return actor === me ? advanced : again();
      }
    }
    if (options.stepsOnly) return { steps };

    await shareSkills(card, steps, next, me);
    // 改流程拿掉的步驟，做過的紀錄照樣列出
    const removed = marks
      .filter(({ step_id }) => !flow.steps.some(({ id }) => id === step_id))
      .map((mark) => ({
        stepId: mark.step_id,
        name: mark.name || mark.step_id,
        status: mark.status,
        revision: mark.revision,
        at: mark.at,
        by: personRef(people, mark.by_id),
        ...(mark.reason ? { reason: mark.reason } : {}),
        removed: true,
      }));
    const guide =
      locked && applied && me?.kind === "ai"
        ? await guideFor(me, card, locked, steps, next, applied.leads)
        : null;
    for (const step of steps) delete (step as { doerWoken?: true }).doerWoken;
    const stage = locked
      ? await stageOf(card, locked.v2.events, me, ctx)
      : null;
    const view = {
      ...(stage ? { stage } : {}),
      ...(guide?.text
        ? { flowText: guide.text + (stage?.text ? `\n${stage.text}` : "") }
        : {}),
      ...(guide?.pickNext.length ? { pickNext: guide.pickNext } : {}),
      flowId: flow.id,
      flowName: flow.name,
      revision: definition.revision,
      steps,
      next,
      ...(loaded.notices?.length ? { notices: loaded.notices } : {}),
      ...metadata,
      ...(removed.length ? { removed } : {}),
      ...(locked && applied
        ? { flowV2: flowFields(card, locked, applied, state, me) }
        : {}),
    };
    return view;
  }
  return { cardWorkflow };
}
export type FlowCardView = ReturnType<typeof flowCardView>;
