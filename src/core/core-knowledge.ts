// 知識：專案文件、知識頁、技能庫
import { claimsOf } from "../cards/card-team.ts";
import type { Access } from "./core-access.ts";
import type { Ais } from "./core-ais.ts";
import type { Base } from "./core-base.ts";
import type { Cards } from "./core-cards.ts";
import type { Messages } from "./core-messages.ts";
import type { Projects } from "./core-projects.ts";
import { projectDocs } from "../knowledge/docs.ts";
import { kbPages } from "../knowledge/kb-pages.ts";
import { skillLibrary } from "../knowledge/skills.ts";

export function coreKnowledge(
  base: Base,
  access: Access,
  messages: Messages,
  projects: Projects,
  { writeDm, ais }: Ais,
  { cards }: Cards,
) {
  const { settings, background, docStorage, scriptHashes } = base;
  const { numbers, visibility, secrets } = access;
  const shared = { ...base.tools, ...access.tools };
  const { isManager: kbManager } = shared;
  const { find: findSecret, assertNone: assertNoSecret } = secrets;

  const skills = skillLibrary({
    ...shared,
    assertNoSecret,
    writeDm,
    myAi: ais.find,
    setupSha: scriptHashes["aigile-setup.mjs"] || "",
    roleDefsMap: projects.roles.readAll,
    storage: base.storage,
    workspaceAdmin: shared.isWorkspaceAdmin,
    canDiscover: (me, project) => !visibility.isHidden(me, project),
  });
  const pages = kbPages({
    ...shared,
    kbManager,
    findSecret,
    createMessage: messages.createMessage,
    cardKey: numbers.keyOf,
    cardsApi: cards,
    claimsOf: (seqs) => claimsOf(shared.orm, seqs),
    kbSkillState: (project, list) =>
      skills.templateState(project, "kb-curation", list),
  });
  const docs = projectDocs({
    ...shared,
    cardSeqByKey: numbers.seqByKey,
    cardKey: numbers.keyOf,
    audit: messages.audit,
    docStorage,
    findSecret,
    background,
    kbManager,
    kbHooks: pages.hooks,
    kbMaxTotalChars: settings.kbMaxTotalChars,
    kbMaxProjectChunks: settings.kbMaxProjectChunks,
    maxFileBytes: settings.docMaxFileBytes,
    maxTotalBytes: settings.docMaxTotalBytes,
  });
  return { docs, pages, skills };
}
export type Knowledge = ReturnType<typeof coreKnowledge>;
