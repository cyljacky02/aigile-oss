// 整個後端：把各部分接起來，掛上 API，回傳處理請求的函式。server.js 和測試都從這裡開始。
// core-*.ts 各接一類功能，照順序建立；前面的要用到後面的，就傳一個晚點才呼叫的函式。規則都在各自的模組
import { OPEN_SETUP_ROUTES } from "./ai/ai-onboarding.ts";
import { HEARTBEATS } from "./ai/ai-presence.ts";
import { ne } from "drizzle-orm";
import { readSetting } from "./access/permission-lists.ts";
import { model_connections } from "./db/schema.ts";
import { KEY_FINGERPRINT } from "./cloud/master-key.ts";
import { readRound } from "./backup/backup-round.ts";
import { openAccess } from "./core/core-access.ts";
import { RESTORE_GENERATION, RESTORE_ROUND } from "./restore-write-guard.ts";
import { type Activity, coreActivity } from "./core/core-activity.ts";
import { type Ais, coreAis } from "./core/core-ais.ts";
import { type AppOptions, openBase } from "./core/core-base.ts";
import { type Cards, coreCards } from "./core/core-cards.ts";
import { type Flows, coreFlows } from "./core/core-flows.ts";
import { type Knowledge, coreKnowledge } from "./core/core-knowledge.ts";
import { coreLogins, type Logins } from "./core/core-logins.ts";
import { coreMessages } from "./core/core-messages.ts";
import { corePeople, type PeopleParts } from "./core/core-people.ts";
import { coreProjects, type Projects } from "./core/core-projects.ts";
import { coreSite } from "./core/core-site.ts";
import { OPEN_FLOW_ROUTES } from "./flow/outside/flow-outside.ts";
import { gate } from "./gate.ts";
import { OPEN_GROUP_ROUTES } from "./people/group-settings.ts";
import { OPEN_LAUNCHER_ROUTES } from "./launcher/launcher-devices.ts";
import { OPEN_LOGIN_ROUTES } from "./login/logins.ts";
import { mcpEndpoint } from "./mcp/mcp-endpoint.ts";
import { OPEN_JOIN_ROUTES } from "./people/new-people.ts";
import { apiRoutes, requestHandler } from "./request-handler.ts";
import { OPEN_SITE_ROUTES } from "./site-info.ts";
import { QUEUED_READS } from "./themes/theme-jobs.ts";

/** 不用登入的 API；其他都要 */
const OPEN_ROUTES = [
  ...OPEN_SITE_ROUTES,
  ...OPEN_LOGIN_ROUTES,
  ...OPEN_JOIN_ROUTES,
  ...OPEN_GROUP_ROUTES,
  ...OPEN_SETUP_ROUTES,
  ...OPEN_LAUNCHER_ROUTES,
  ...OPEN_FLOW_ROUTES,
];

export function createApp(options: AppOptions) {
  // ---------- 各部分 ----------
  const base = openBase(options);
  const access = openAccess(base, {
    forgetTeam: () => activity?.team.forget(),
    createFirstProject: () => projects.createFirst(),
    checkDirectory: (...args) => logins.directory.checkActor(...args),
  });
  const messages = coreMessages(base, access, {
    approvalsFor: (...args) => flows.onCards.forMessages(...args),
    deliveriesFor: (...args) => flows.outside.messageStatements(...args),
    readStopped: () => ais.stops.all(),
    wakeCloud: (...args) => ais.cloud.wake(...args),
    notify: (...args) => activity.push.notify(...args),
  });
  const logins: Logins = coreLogins(base, access, {
    currentRestore: () => site.backup.restoring(),
  });
  const projects: Projects = coreProjects(base, access, logins, messages, {
    readJoinSettings: () => people.joins.joinSettings(),
  });
  const people: PeopleParts = corePeople(
    base,
    access,
    logins,
    messages,
    projects,
    {
      themeMeta: (...args) => ais.themes.themeMeta(...args),
      readGrants: (...args) => ais.grants.read(...args),
      readWorkflows: (...args) => flows.settings.forProjects(...args),
      checkCloudAi: (...args) => ais.cloud.checkProjects(...args),
    },
  );
  const ais: Ais = coreAis(base, access, messages, projects, people, {
    readWorkflows: (...args) => flows.settings.forProjects(...args),
    skillsWaiting: (...args) => knowledge.skills.waitingAllow(...args),
    readScripts: (...args) => flows.outside.runsFor(...args),
    handle: (...args) => handleRequest(...args),
  });
  const flows: Flows = coreFlows(base, access, messages, projects, ais, {
    cards: {
      closeSelection: (...args) => cards.cards.closeSelection(...args),
      afterClosedChange: (...args) => cards.cards.afterClosedChange(...args),
      resolveParentPrompt: (card) => cards.cards.resolveParentPrompt(card),
    },
  });
  const cards: Cards = coreCards(base, access, messages, projects, flows);
  const knowledge: Knowledge = coreKnowledge(
    base,
    access,
    messages,
    projects,
    ais,
    cards,
  );
  const parts = {
    base,
    access,
    logins,
    messages,
    projects,
    people,
    ais,
    flows,
    cards,
    knowledge,
  };
  const activity: Activity = coreActivity(parts);
  const site = coreSite({ ...parts, options, activity });

  // ---------- API ----------
  const { projects: rows, visibility, login } = access;
  const { workspaces, restoreWrites, settings } = base;
  const select = projects.workspaces.select;
  const guard = gate({
    orm: base.tools.orm,
    optionsOf: (route, isRead) => ({
      open: OPEN_ROUTES.includes(route),
      queued: isRead
        ? QUEUED_READS.includes(route)
        : !HEARTBEATS.includes(route),
    }),
    transactions: base.transactions,
    assertKnown: login.assertKnown,
    authenticate: login.authenticate,
    prepare: {
      async start() {
        const saved = await access.syncCaches();
        await rows.load();
        return {
          generation: saved.get(RESTORE_GENERATION) ?? "",
          restoring: readRound(saved.get(RESTORE_ROUND)),
        };
      },
      async rest() {
        await access.sessions.hashOld();
        await people.prepareAdmin?.();
      },
    },
    selectWorkspace: select,
    compareAccess: access.compareAccess,
    workspaces: {
      of: access.tools.workspaceOf,
      areOn: workspaces.hasOthers,
      write: workspaces.withWorkspaceWrite,
    },
    restore: site.restore,
    projects: {
      loadLatest: () => rows.load("fresh"),
      find: rows.find,
      assertVisible: visibility.requireDiscoverable,
      joined: visibility.listOf,
      of: visibility.projectsOf,
      isPartial: visibility.isolatedFrom,
    },
    seqOf: access.numbers.seqOf,
    assertNotReadOnly: access.readOnly.assertRoute,
    hasDefaultAdmin: settings.hasDefaultAdmin,
    async publishChanges() {
      await access.people.publish();
      await rows.publish();
    },
    live: base.live && messages.pushed,
  });
  // 先註冊的優先；順序不要隨意換
  const api = apiRoutes(guard, [
    projects.policy.routes,
    projects.names.routes,
    projects.repositories.routes,
    projects.settings.routes,
    people.profile.routes,
    people.group.routes,
    people.aiTools.routes,
    projects.lifecycle.routes,
    ais.ais.routes,
    ais.grants.routes,
    ais.onboarding.routes,
    ais.direct.routes,
    ais.avatars.routes,
    projects.roles.routesFor(ais.direct),
    ais.memory.routes,
    ais.presence.routes,
    people.inProject.routes,
    people.accounts.routes,
    people.admins.routes,
    people.leaving.routes,
    flows.delegation.routes,
    ...messages.routes,
    ...logins.routes,
    people.invites.routes,
    logins.reauth.routes,
    logins.directory.routes,
    people.login.routes,
    people.newcomers.routes,
    projects.board.routes,
    projects.workspaces.routes,
    projects.requests.routes,
    people.audit,
    activity.recovery.routes,
    projects.templates,
    people.joins.routes,
    site.platform,
    cards.timing,
    knowledge.docs.routes,
    knowledge.skills.routes,
    site.backup.routes,
    site.update,
    site.demo.routes,
    flows.settings.routes,
    flows.approvalRules.routes,
    flows.batches.routes,
    flows.onCards.routes,
    cards.templates.routes,
    ais.cloud.routes,
    flows.talk.routes,
    ais.themes.routes,
    ...cards.cards.routes,
    activity.reader.routes,
    activity.search.routes,
    activity.push.routes,
    people.intros.routes,
    flows.review.routes,
    activity.posts.routes,
    activity.notifications.routes,
    activity.reconnect.routes,
    ais.stops.routes,
    ...ais.launchers.map(({ routes }) => routes),
    ...flows.outside.routes,
    knowledge.pages.routes,
    activity.team.routes,
    activity.inbox.routes,
    site.info.routes,
    site.accessReport,
  ]);
  const mcp = mcpEndpoint({
    loadProjects: () => rows.load(),
    authenticate: login.authenticate,
    selectWorkspace: select,
    projectsOf: visibility.projectsOf,
    v2Projects: flows.settings.v2Projects,
    handle: (...args) => handleRequest(...args),
  });
  const docs = {
    rules: options.docText,
    reference: options.apiRefText ?? "",
  };
  const handleRequest = requestHandler(api, docs, mcp);

  const handle = (req: Request, url: string) =>
    restoreWrites.unscoped(() => handleRequest(req, url));
  return Object.assign(handle, {
    pageHtml: people.page.render,
    refreshDirectory: logins.directory.refresh,
    /** 啟動時確認主密鑰是這個站用的那一把。不對就回原因，不能啟動 */
    async checkMasterKey(reset = false) {
      const { orm } = base.tools;
      const { key_enc } = model_connections;
      const [saved] = await orm
        .select({ sealed: key_enc })
        .from(model_connections)
        .where(ne(key_enc, ""))
        .limit(1);
      return base.vault.check({
        fingerprint: await readSetting(orm, KEY_FINGERPRINT),
        sealed: saved?.sealed,
        reset,
      });
    },
    /** 排程：server.js 每十分鐘叫一次 */
    runScheduled: site.scheduled.run,
    autoAckPending: site.scheduled.ackStale,
    cleanupExpired: messages.files.cleanExpired,
    accessShadowReport: async () => base.shadow?.stats ?? null,
    // ---------- 測試用：不等排程，或等背景的事做完 ----------
    flushBells: messages.bell.flush,
    flushBackground: base.flushBackground,
    flowTick: flows.outside.tick,
    cloudDrain: (drain?: Parameters<Ais["cloud"]["drain"]>[0]) =>
      ais.cloud.drain({ maxSteps: 100, ...drain }),
  });
}
