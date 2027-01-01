// 每天在看的：讀和發訊息、搜尋、復原、通知和推播、AI 重新接上、團隊狀態、收件匣
import { scriptDownloads } from "../agent-scripts.ts";
import { aiReconnect } from "../ai/ai-reconnect.ts";
import { toolOf } from "../ai/ai-tool-settings.ts";
import type { Access } from "./core-access.ts";
import type { Ais } from "./core-ais.ts";
import type { Base } from "./core-base.ts";
import type { Cards } from "./core-cards.ts";
import type { Flows } from "./core-flows.ts";
import type { Knowledge } from "./core-knowledge.ts";
import type { Logins } from "./core-logins.ts";
import type { Messages } from "./core-messages.ts";
import type { PeopleParts } from "./core-people.ts";
import type { Projects } from "./core-projects.ts";
import { isInWorkspaces } from "../gate-rules.ts";
import { inbox } from "../messages/inbox.ts";
import { messageReader } from "../messages/message-list.ts";
import { messagePosts } from "../messages/message-post.ts";
import { messageRecovery } from "../messages/message-recovery.ts";
import { messageSearch } from "../messages/message-search.ts";
import { notificationCenter } from "../messages/notifications.ts";
import { folderOf, watcherEnv } from "../ai/onboarding-facts.ts";
import { isOnline } from "../people/people.ts";
import { push } from "../messages/push.ts";
import { teamStatus } from "../people/team-status.ts";

interface Parts {
  base: Base;
  access: Access;
  logins: Logins;
  messages: Messages;
  projects: Projects;
  people: PeopleParts;
  ais: Ais;
  flows: Flows;
  cards: Cards;
  knowledge: Knowledge;
}

export function coreActivity({
  base,
  access,
  logins,
  messages,
  projects,
  people,
  ais,
  flows,
  cards: { cards, searchQuota },
  knowledge,
}: Parts) {
  const { config, settings, live, background, scriptHashes } = base;
  const { numbers, managers, visibility, lists, writes } = access;
  const { view, files, pushed, access: seen } = messages;
  const { memory, stops, instructions } = ais;
  const { onCards: flow, review } = flows;
  const { versions: approvalRuleVersions } = flows.approvalRules;
  const shared = { ...base.tools, ...access.tools, writes, view, access: seen };
  const { adminOf, isPlatformAdmin, isWorkspaceAdmin, workspaceOf } = shared;
  const { peopleMap, invalidateTeam } = shared;

  // ---------- 訊息 ----------
  const recovery = messageRecovery({
    ...shared,
    requireReauth: logins.requireReauth,
    projectAccess: managers.projectAccess,
    canSeeMessage: seen.canSee,
    serializeMessage: view.view,
    refresh: invalidateTeam,
    noticesFor: projects.noticesFor,
    removeFiles: files.cleanPurged,
    policy: projects.policy,
    isAdmin: managers.isAdminHere,
    async notify(ctx, { id, project }, type) {
      if (project) await pushed.toProject(ctx, project, type, { project, id });
    },
  });
  const reader = messageReader({
    ...shared,
    projectsIn: visibility.projectsIn,
    permissionsFor: recovery.permissions,
  });
  const search = messageSearch({
    ...shared,
    searchQuota,
    listCards: cards.listCards,
    reader,
  });
  const posts = messagePosts({
    ...shared,
    cardSeqByKey: numbers.seqByKey,
    isFlowManaged: flow.flowManaged,
    syncFlow: flow.syncFlow,
    assertBatchReply: flow.assertBatchReply,
    recordReply: flow.recordReply,
    waitingOf: cards.waitingOf,
    reviews: review,
    files,
    send: messages.createMessage,
  });

  // ---------- 通知 ----------
  const notifications = notificationCenter({
    ...shared,
    cardKey: numbers.keyOf,
    forceStop: stops,
    approvalRuleVersions,
    readState: memory.read,
    writeState: memory.write,
  });
  const reconnect = aiReconnect({
    ...shared,
    keyOf: numbers.shownOf,
    memory,
    notifications,
    approvalRuleVersions,
    liftForceStop: stops.reconnected,
    instructionsFor: (url, me, tool, oneLine) =>
      instructions.write(url, me, {
        consent: true,
        tool: toolOf(tool) || "claude",
        token: null,
        oneLine,
      }),
    // setup 是接入檢查自己的雜湊（不同就自己更新）；extras 舊版看不懂就略過
    watcherSetup: async (url, me) => ({
      agent: folderOf(me),
      env: watcherEnv(url, me),
      approvalRuleVersions: await approvalRuleVersions(me),
      ...scriptDownloads(scriptHashes),
    }),
  });

  // ---------- 團隊狀態、收件匣 ----------
  const { changes } = access;
  const team = teamStatus({
    ...shared,
    inherits: visibility.inherits,
    projectRolesOf: lists.rolesOf,
    isOnline,
    seesPerson: managers.seesPerson,
    keyOf: numbers.shownOf,
    memory,
    notifications,
    reviews: review,
    intros: people.intros,
    forceStop: stops,
    limits: settings.team,
    loadRoles: () =>
      Promise.all([
        access.projects.load(),
        lists.roles.load(),
        access.cross.load(),
      ]),
    adminIds: (all, workspace) =>
      workspace === "default"
        ? adminOf.ids(all)
        : new Set(
            [...all.values()].filter(isWorkspaceAdmin).map(({ id }) => id),
          ),
    forProject: access.views.forProject,
    isCurrent: (ctx) => !changes.team.byOther() && access.people.isCurrent(ctx),
  });
  const inboxes = inbox({
    ...shared,
    cardSeqByKey: numbers.seqByKey,
    notifications,
    team,
    joins: people.joins,
    skills: knowledge.skills,
    reviews: review,
    projectRequests: projects.requests,
    listCards: cards.listCards,
    listSuggestions: cards.listSuggestions,
    isAdmin: (me, all) =>
      adminOf.is(all, me) || isWorkspaceAdmin(me) || isPlatformAdmin(me),
    isAvailable: (me, path) =>
      workspaceOf(me) === "default" || isInWorkspaces(path),
    flows: flow.waiting,
    stepsOf: (card, ctx, me) => flow.stepsOf(card, ctx, null, me),
    showResolved(ctx, message) {
      if (live)
        background(async () =>
          pushed.message(await peopleMap(ctx), message, [], "response-items"),
        );
    },
  });
  return {
    recovery,
    reader,
    search,
    posts,
    notifications,
    reconnect,
    team,
    inbox: inboxes,
    push: push({ ...shared, config }),
  };
}
export type Activity = ReturnType<typeof coreActivity>;
