// 流程：設定、核准規則、上線批次、卡片上的流程、審查、對外通知和自動步驟、跟 AI 討論流程
import type { registerCards } from "../cards/cards.ts";
import type { Access } from "./core-access.ts";
import type { Ais } from "./core-ais.ts";
import type { Base } from "./core-base.ts";
import type { Messages } from "./core-messages.ts";
import type { Projects } from "./core-projects.ts";
import { flowAi } from "../flow/ai/flow-ai.ts";
import { flowCards } from "../flow/cards/flow-cards.ts";
import { flowDelegation } from "../flow/cards/flow-delegation.ts";
import { flowOutside } from "../flow/outside/flow-outside.ts";
import { flowReviewSettings } from "../flow/cards/flow-review-settings.ts";
import type { CardFlow } from "../flow/outside/flow-run-plan.ts";
import { flowSettings } from "../flow/settings/flow-settings.ts";
import { folderOf } from "../ai/onboarding-facts.ts";
import { isOnline } from "../people/people.ts";
import { projectApprovalRules } from "../flow/settings/project-approval-rules.ts";
import { releaseBatches } from "../flow/cards/release-batches.ts";
import { reviews } from "../reviews/reviews.ts";
import { ROLES } from "../access/roles.ts";

/** 後面的模組才有的 */
interface Later {
  cards: Pick<
    ReturnType<typeof registerCards>,
    "closeSelection" | "afterClosedChange" | "resolveParentPrompt"
  >;
}

export function coreFlows(
  base: Base,
  access: Access,
  messages: Messages,
  projects: Projects,
  { writeDm, cloud, requireLauncher }: Ais,
  { cards }: Later,
) {
  const { config, vault, background } = base;
  const { numbers, memberReady, managers, secrets } = access;
  const { createMessage, assertQuotable, audit } = messages;
  const shared = { ...base.tools, ...access.tools, createMessage, memberReady };
  const { nameOf, PROJECTS } = shared;
  const { readAll: roleDefsMap } = projects.roles;
  const { readAll: reposMap, keyOf: repoKeyOf } = projects.repositories;

  // ---------- 設定 ----------
  const settings: ReturnType<typeof flowSettings> = flowSettings({
    ...shared,
    roleDefsMap,
    reposMap,
    cardKey: numbers.keyOf,
    extRefs: (project, ctx) => outside.refs(ctx, project),
  });
  const { forProjects, v2On, v2Projects } = settings;
  const approvalRules = projectApprovalRules({ ...shared, flowV2On: v2On });
  const batches = releaseBatches({
    ...shared,
    reposMap,
    workflowOf: (ids) => forProjects(ids),
    reviewOf: (card, ctx) => review.reviewOf(card, ctx),
    cardSeqByKey: numbers.seqOf,
    cardKey: numbers.shownOf,
  });

  // ---------- 卡片上的流程 ----------
  const onCards: ReturnType<typeof flowCards> = flowCards({
    ...shared,
    // 寫進流程的字會進紀錄、發給別人：帶著密鑰的不收
    async readJson(req) {
      const body = await base.tools.readJson(req);
      await secrets.assertNone(JSON.stringify(body));
      return body;
    },
    projectName: nameOf,
    isOnline,
    folderOf,
    loadProjects: () => access.projects.load(),
    cardSeqByKey: numbers.seqOf,
    cardKey: numbers.shownOf,
    reposMap,
    workflowOf: forProjects,
    readWorkflow: settings.read,
    v2On,
    v2Projects,
    releaseBatches: batches,
    projectActionWaivers: approvalRules.protectedActionWaivers,
    reviewOf: (card, ctx) => review.reviewOf(card, ctx),
    assertQuotable,
    cards,
    ext: {
      // 會把執行紀錄寫回 loaded，所以要給同一個物件。舊格式的步驟沒有通知、自動步驟，會略過
      dispatch: (card, loaded, ...rest) =>
        outside.dispatch(card, loaded as CardFlow, ...rest),
      decide: (...args) => outside.decide(...args),
    },
  });
  const review: ReturnType<typeof reviews> = reviews({
    ...shared,
    cardSeqByKey: numbers.seqByKey,
    cardKey: numbers.keyOf,
    loadRoles: access.lists.roles.load,
    repoOf: async (project) => (await reposMap())[project] ?? null,
    repoKeyOf,
    gitFetch: config.gitFetch,
    docStorage: base.docStorage,
    audit,
    flowReviewOf: onCards.reviewStepOf,
    syncFlow: onCards.syncFlow,
    onReviewed: onCards.reviewed,
    ...flowReviewSettings(forProjects),
  });
  const outside = flowOutside({
    ...shared,
    encrypt: vault.encrypt,
    decrypt: vault.decrypt,
    sign: vault.sign,
    fetchOutside: config.flowFetch ?? ((url, init) => fetch(url, init)),
    net: config.flowNet || "cloud",
    testOrigin: config.flowTestOrigin || "",
    background,
    isAdmin: managers.isAdmin,
    isReadOnly: shared.roIn,
    cardKey: numbers.shownOf,
    requireLauncher,
    isKnownProject: (project) => PROJECTS.includes(project),
    ready: () => Promise.all([access.projects.load(), memberReady()]),
    refreshFlow: (card, ctx, me) => onCards.after(card, ctx, me ?? null),
  });
  return {
    settings,
    approvalRules,
    batches,
    onCards,
    review,
    outside,
    delegation: flowDelegation(shared),
    /** 跟 AI 討論流程 */
    talk: flowAi({
      ...shared,
      roleDefsMap,
      builtinRoles: ROLES.map(({ key }) => key),
      v2On,
      workflowRead: settings.read,
      cloud: () => cloud,
      writeDm,
    }),
  };
}
export type Flows = ReturnType<typeof coreFlows>;
