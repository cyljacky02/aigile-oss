// 流程在卡片上的各個模組怎麼接在一起。互相要用的，用函式晚一點拿
import { Hono } from "hono";
import type { ApiEnv, Db, Person, ReadJson, Viewer } from "../../api.ts";
import { approvalMessages } from "./approval-messages.ts";
import { approvalReplies } from "./approval-replies.ts";
import type { CloseSelection } from "../../cards/card-status.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { flowAdvance, type FlowAdvance } from "./flow-advance.ts";
import { flowApprove } from "./flow-approve.ts";
import { flowApprovers } from "./flow-approvers.ts";
import { flowAsks } from "./flow-asks.ts";
import { flowAssignPeople } from "./flow-assign-people.ts";
import { flowAssignRoutes } from "./flow-assign-routes.ts";
import { flowAssign } from "./flow-assign.ts";
import { flowCardApproval } from "./flow-card-approval.ts";
import { flowCardFinish } from "./flow-card-finish.ts";
import { flowCardNext } from "./flow-card-fields.ts";
import { flowCardLoad } from "./flow-card-load.ts";
import { flowCardState } from "./flow-card-state.ts";
import { flowCardSteps } from "./flow-card-steps.ts";
import { flowCardSync } from "./flow-card-sync.ts";
import type { CardStep } from "../flow-card-types.ts";
import { flowCardUpkeep } from "./flow-card-upkeep.ts";
import { flowCardView, type FlowCardView } from "./flow-card-view.ts";
import { flowChoosing } from "./flow-choosing.ts";
import { flowClose } from "./flow-close.ts";
import { flowControl } from "./flow-control.ts";
import { flowJudging } from "./flow-judging.ts";
import { flowJump } from "./flow-jump.ts";
import type {
  CardPeople,
  CardReview,
  LoadedFlow,
  LoadedNewFlow,
  NoFlow,
  ReleaseBatches,
  Scope,
} from "../flow-loaded-types.ts";
import { type ESCALATION_CHOICES, flowProtect } from "./flow-protect.ts";
import { flowQuestionConfirm } from "../questions/flow-question-confirm.ts";
import { flowQuestionEntry } from "../questions/flow-question-entry.ts";
import { flowQuestionNotices } from "../questions/flow-question-notices.ts";
import { flowQuestionPage } from "../questions/flow-question-page.ts";
import { flowQuestionReminders } from "../questions/flow-question-reminders.ts";
import { flowQuestions } from "../questions/flow-questions.ts";
import { flowReminders } from "./flow-reminders.ts";
import { flowReviewStep } from "./flow-review-step.ts";
import { flowSendBack } from "./flow-send-back.ts";
import { flowStageBack } from "./flow-stage-back.ts";
import { flowStageRoutes } from "./flow-stage-routes.ts";
import { flowStage } from "./flow-stage.ts";
import { flowStepDone } from "./flow-step-done.ts";
import { flowStepOpen } from "./flow-step-open.ts";
import { flowStepReport } from "./flow-step-report.ts";
import { flowTurnNotices } from "./flow-turn-notices.ts";
import { flowTurns } from "./flow-turns.ts";
import type { FlowDefinition, NewStep } from "../flow-types.ts";
import { flowVersion } from "./flow-version.ts";
import { flowWaiting } from "./flow-waiting.ts";
import type { SendMessage } from "../../messages/message-send.ts";
import type { Member } from "../../people/people.ts";
import type { Waiver } from "../settings/project-approval-rules.ts";
import type { Repo } from "../../reviews/review-rules.ts";

interface Deps extends Omit<CardPeople, "projectsOf"> {
  orm: Orm;
  db: Db;
  readJson: ReadJson;
  nowIso(): string;
  projectsOf: {
    (person: Person): string[];
    /** 自己加入的，不含管理員看得到的 */
    joined(person: Person): string[];
  };
  projectName(project: string): string;
  isOnline(person: Member): boolean;
  /** AI 工作資料夾的名稱 */
  folderOf(ai: Person): string;
  memberReady(): Promise<unknown>;
  loadProjects(): Promise<unknown>;
  assertWritable(me: Viewer, project: string): Promise<void>;
  cardSeqByKey(key: string): Promise<number | null>;
  cardKey(card: Pick<Card, "seq" | "project" | "proj_no">): string;
  reposMap(): Promise<Record<string, { items: Repo[] } | undefined>>;
  workflowOf(
    projects: string[],
    ctx?: Scope,
  ): Promise<Record<string, FlowDefinition>>;
  readWorkflow(project: string): Promise<FlowDefinition>;
  v2On(project: string | null): Promise<boolean>;
  v2Projects(): Promise<string[]>;
  releaseBatches: ReleaseBatches;
  projectActionWaivers(
    project: string,
    ctx: Scope,
  ): Promise<Map<string, Waiver>>;
  reviewOf(card: Card, ctx: Scope): Promise<CardReview>;
  createMessage: SendMessage;
  assertQuotable(me: Viewer, ids: string[], project: string): Promise<unknown>;
  /** 卡片模組：讀人挑的子卡、換欄之後要做的、收掉請人選母卡的通知 */
  cards: {
    closeSelection(
      me: Viewer,
      card: Card,
      body: Record<string, unknown>,
    ): Promise<CloseSelection>;
    afterClosedChange(
      ctx: Scope,
      me: Person,
      card: Card,
      from: string,
      to: string,
      selection?: CloseSelection,
    ): Promise<unknown>;
    resolveParentPrompt(card: Card): Promise<unknown>;
  };
  /** flow-outside.ts */
  ext: {
    dispatch(
      card: Card,
      loaded: LoadedNewFlow,
      steps: CardStep[],
      ctx: Scope,
      me: Person | null,
    ): Promise<unknown>;
    decide(
      card: Card,
      step: NewStep,
      me: Person,
      choice: (typeof ESCALATION_CHOICES)[number],
      reason: string,
    ): Promise<unknown>;
  };
}

export function flowCards(deps: Deps) {
  const { orm, db, nowIso, cardKey, releaseBatches, v2On, v2Projects } = deps;
  const { createMessage, readWorkflow, ext } = deps;

  // ---------- 讀 ----------
  const loader = flowCardLoad(deps);
  const { load, humansIn, leadersOf, readLock, readMarks, readEvents } = loader;
  const { reviewStepOf } = flowReviewStep({ ...deps, ...loader });
  const { ruleOf, stepRule } = flowApprovers({ ...deps, humansIn });
  const approval = flowCardApproval({ ...deps, stepRule });
  const assignPeople = flowAssignPeople(deps);
  const { doerOf } = assignPeople;
  const stage = flowStage(deps);
  const cardWorkflow: FlowCardView["cardWorkflow"] = (...args) =>
    view.cardWorkflow(...args);
  const after: FlowAdvance["after"] = (...args) => moving.after(...args);
  const stepsOf = async (
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow | NoFlow | null = null,
    me: Person | null = null,
  ) =>
    (await cardWorkflow(card, ctx, loaded, me, { stepsOnly: true }))?.steps ??
    [];

  // ---------- 找人、通知、往下走 ----------
  const open = flowStepOpen({
    ...deps,
    humansIn,
    load,
    cardWorkflow,
    assertNotRevised: stage.assertNotRevised,
  });
  const { leadsOf, whoIds, notify } = open;
  const asks = flowAsks({ ...deps, leadsOf, notify });
  const moving = flowAdvance({ ...deps, asks, load, cardWorkflow });
  const { advance } = moving;
  const notices = flowQuestionNotices({ ...deps, leadsOf });
  const upkeep = flowCardUpkeep({
    ...deps,
    load,
    readLock,
    cardWorkflow,
    locking: notices,
  });
  const { syncFlow } = upkeep;
  const assign = flowAssign({ orm, nowIso, people: assignPeople });
  const turns = flowTurns({
    ...deps,
    notices: flowTurnNotices({
      ...deps,
      readEvents,
      stepApproval: approval.stepApproval,
    }),
    people: assignPeople,
  });

  // ---------- 一張卡的流程 ----------
  const { applyState } = flowCardState({
    ...deps,
    humansIn,
    stepRule,
    approval,
    doerOf,
  });
  const { syncState } = flowCardSync({
    ...deps,
    upstreamWait: stage.upstreamWait,
    afterStatus: (...args) => deps.cards.afterClosedChange(...args),
    finish: flowCardFinish({
      ...deps,
      resolveParentPrompt: (card) => deps.cards.resolveParentPrompt(card),
    }),
  });
  const settings = flowCardSteps(deps);
  const { settingsOf } = settings;
  const view = flowCardView({
    ...deps,
    load,
    settings,
    ...flowCardNext({ ...deps, approval, settingsOf }),
    applyState,
    syncState,
    upkeep,
    wakeDoers: turns.run,
    picksForAi: assign.forAi,
    advance,
    stageOf: stage.view,
    dispatch: (...args) => ext.dispatch(...args),
  });

  // ---------- 動一步、動整張卡 ----------
  const shared = { orm, db, nowIso, cardKey, open, load, stepsOf, after };
  const back = flowSendBack({
    ...shared,
    syncFlow,
    whoIds,
    leadsOf,
    notify,
  });
  const approving = flowApprove({ ...deps, open, back, after });
  const { approve } = approving;
  const { closeJudgeCalls, dismissSteps } = asks;
  const { closeFlow } = flowClose({ ...deps, ...shared, dismissSteps });
  const control = flowControl({
    ...shared,
    projectsOf: deps.projectsOf,
    createMessage,
    cardWorkflow,
    syncFlow,
    closeFlow,
    readWorkflow,
    v2On,
  });
  const reminders = flowReminders({ ...deps, load, stepsOf, advance, whoIds });
  const waiting = flowWaiting({ ...deps, stepsOf, whoIds });
  const { remindQuestions } = flowQuestionReminders({
    ...deps,
    cardsWith: reminders.cardsWith,
    load,
    stepsOf,
    notices,
  });
  const routes = new Hono<ApiEnv>();
  for (const module of [
    flowStepDone({
      ...deps,
      ...shared,
      cardWorkflow,
      approval,
      assertNotRevised: stage.assertNotRevised,
      handleMissing: back.handleMissing,
      doerOf,
      assign,
    }),
    flowStepReport({ ...shared, assertQuotable: deps.assertQuotable }),
    approving,
    flowProtect({ ...shared, approve, back }),
    flowJudging({ ...shared, approve, back, closeJudgeCalls }),
    flowChoosing({
      ...shared,
      assign,
      decideAuto: (...args) => ext.decide(...args),
    }),
    flowAssignRoutes({
      ...deps,
      load,
      stepsOf,
      after,
      people: assignPeople,
      writes: assign.writes,
    }),
    control,
    flowJump({
      ...deps,
      ...shared,
      closeFlow,
      closeSelection: (...args) => deps.cards.closeSelection(...args),
    }),
    flowVersion({
      ...shared,
      readLock,
      readMarks,
      releaseBatches,
      readWorkflow,
      v2On,
    }),
    waiting,
    flowQuestions({ ...shared, notices, cardWorkflow }),
    flowQuestionPage({
      ...deps,
      after,
      entries: flowQuestionEntry({ ...deps, load, stepsOf }),
      confirming: flowQuestionConfirm({ orm, db, nowIso, notices }),
      notices,
    }),
    flowStageRoutes({
      ...deps,
      after,
      stage,
      back: flowStageBack({ ...deps, leadersOf, after, stage }),
    }),
  ])
    routes.route("/", module.routes);

  return {
    routes,
    ...approvalMessages({ ...deps, leadersOf, ruleOf }),
    ...approvalReplies({ ...deps, load, stepsOf, syncFlow }),
    cardWorkflow,
    stepsOf,
    after,
    reviewStepOf,
    reviewed: back.reviewed,
    syncFlow,
    flowViews: upkeep.flowViews,
    flowSeqs: upkeep.flowSeqs,
    flowManaged: upkeep.flowManaged,
    createFlowLock: control.createFlowLock,
    manualFlowStatus: control.manualFlowStatus,
    waiting,
    remindTimeouts: reminders.remindTimeouts,
    remindQuestions,
    v2Projects,
  };
}
