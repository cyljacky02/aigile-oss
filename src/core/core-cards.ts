// 卡片：看板、範本、時間報表、搜尋次數
import { cardTemplates } from "../cards/card-templates.ts";
import { cardTimingReports } from "../cards/card-timing.ts";
import { cardWriteRules } from "../cards/card-write-rules.ts";
import { registerCards } from "../cards/cards.ts";
import type { Access } from "./core-access.ts";
import type { Base } from "./core-base.ts";
import type { Flows } from "./core-flows.ts";
import type { Messages } from "./core-messages.ts";
import type { Projects } from "./core-projects.ts";
import { filesText } from "../files/message-files.ts";
import { searchLimit } from "../messages/message-search.ts";
import { MAX_TEXT } from "../messages/message-send.ts";

export function coreCards(
  base: Base,
  access: Access,
  messages: Messages,
  projects: Projects,
  { onCards: flow, review, settings: workflow }: Flows,
) {
  const { settings, transactions } = base;
  const { numbers, visibility, managers } = access;
  const shared = { ...base.tools, ...access.tools };
  const { nameOf, projectsOf } = shared;
  const { files, createMessage } = messages;
  const searchQuota = searchLimit({
    ...shared,
    inTransaction: transactions.run,
  });
  const templates = cardTemplates(shared);
  const cards = registerCards({
    ...shared,
    guard: cardWriteRules({
      ...shared,
      numbers,
      assertNoSecret: access.secrets.assertNone,
      isReadOnlyIn: shared.roIn,
      joinedProjects: projectsOf.joined,
    }),
    board: projects.board,
    accessList: visibility.listOf,
    projectsIn: visibility.projectsIn,
    projectName: nameOf,
    searchQuota,
    cardKey: numbers.keyOf,
    cardSeqByKey: numbers.seqByKey,
    createMessage,
    invalidatePeople: shared.invalidateTeam, // 卡片變動只影響團隊狀態
    canSeeMessage: messages.access.canSee,
    templates,
    // ---------- 附件 ----------
    readReturn: files.readReturn,
    storeReturnFile: files.storeReturnFile,
    checkFiles: files.check,
    filesText: (note, list) => filesText(note, list).slice(0, MAX_TEXT),
    // ---------- 流程、審查 ----------
    flowWarning: workflow.warningText,
    workflowOf: (card, ctx, me) => flow.cardWorkflow(card, ctx, null, me),
    flowViews: flow.flowViews,
    flowSeqs: flow.flowSeqs,
    isFlowManaged: flow.flowManaged,
    syncFlow: flow.syncFlow,
    createFlowLock: flow.createFlowLock,
    manualFlowStatus: flow.manualFlowStatus,
    reviewOf: review.reviewOf,
    uploadsOf: review.uploadsOf,
    // ---------- 上限 ----------
    archiveEveryMs: settings.archiveEveryMs,
    staleMs: settings.cardStaleMs,
    boardLimit: settings.boardLimit,
  });
  return {
    cards,
    templates,
    searchQuota,
    timing: cardTimingReports({
      ...shared,
      cardKey: numbers.keyOf,
      isLead: managers.isLead,
    }),
  };
}
export type Cards = ReturnType<typeof coreCards>;
