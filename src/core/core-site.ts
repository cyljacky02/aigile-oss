// 整個站：備份、示範資料、平台設定、健康狀態、新版本、權限比對報告，和排程
import { accessReport } from "../access/access-shadow.ts";
import { backupAccess } from "../backup/backup-access.ts";
import { siteBackup } from "../backup/backup.ts";
import type { Access } from "./core-access.ts";
import type { Activity } from "./core-activity.ts";
import type { Ais } from "./core-ais.ts";
import type { AppOptions, Base } from "./core-base.ts";
import type { Cards } from "./core-cards.ts";
import type { Flows } from "./core-flows.ts";
import type { Knowledge } from "./core-knowledge.ts";
import type { Logins } from "./core-logins.ts";
import type { Messages } from "./core-messages.ts";
import type { PeopleParts } from "./core-people.ts";
import type { Projects } from "./core-projects.ts";
import { demoData } from "../demo/demo.ts";
import { LOGIN_METHODS } from "../login/logins.ts";
import { platformSettings } from "../platform-settings.ts";
import { documentUpkeep } from "../knowledge/document-storage.ts";
import { schedule } from "../schedule.ts";
import { siteInfo } from "../site-info.ts";
import { updateCheck } from "../update.ts";

interface Parts {
  options: AppOptions;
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
  activity: Activity;
}

export function coreSite({
  options,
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
  activity,
}: Parts) {
  const { config, settings, workspaces, restoreWrites, docStorage } = base;
  const { directory, captcha } = logins;
  const { lists } = access;
  const shared = {
    ...base.tools,
    ...access.tools,
    config,
    writes: access.writes,
    policy: projects.policy,
  };
  const { invalidatePeople, isPlatformAdmin, requireAdmin } = shared;
  const reloadProjects = () => access.projects.load(true);

  const assertWholeSite = backupAccess({
    ...shared,
    accessList: shared.listOf,
  });
  const backup = siteBackup({
    ...shared,
    async requireAdmin(ctx, me, what) {
      await requireAdmin(ctx, me, what);
      await assertWholeSite(me);
    },
    docStorage,
    rawDocStorage: base.rawDocStorage,
    async afterRestore() {
      invalidatePeople();
      knowledge.docs.invalidateUsage();
      await access.people.publish(true);
      await Promise.all([
        reloadProjects(),
        lists.leaders.load(true),
        lists.readOnly.load(true),
        lists.roles.load(true),
      ]);
    },
  });
  const demo = demoData({
    ...shared,
    newCode: access.names.newCode,
    docStorage,
    async afterChange() {
      invalidatePeople();
      await access.people.publish(true);
      await reloadProjects();
    },
  });
  const info = siteInfo({
    ...shared,
    numbers: access.numbers,
    releases: options.releases ?? null,
    flowsText: options.flowsText ?? "",
    feedbackRepo: config.feedbackRepo,
    live: base.live,
    async changedSince(ctx, me, at) {
      const latest = await activity.reader.list(
        ctx,
        me,
        new URL("?limit=1", "http://x"),
      );
      const changed = await cards.cards.listCards(
        ctx,
        me,
        new URLSearchParams({ since: at, limit: "1" }),
      );
      const hasMessage = (latest.items[0]?.createdAt ?? "") >= at;
      return [
        ...(hasMessage ? ["message"] : []),
        ...(changed.items.length ? ["card"] : []),
      ];
    },
    hasDefaultAdmin: settings.hasDefaultAdmin,
    readJoinRules: people.group.joinRules,
    loginMethods: () => LOGIN_METHODS,
    directory: {
      enabled: directory.enabled,
      autoAdmission: directory.autoAdmission,
      allowsHttp: !!config.directory?.allowInsecureHttp,
    },
    captcha,
    workspaces: options.workspaceDeployment
      ? { selection: workspaces.hasOthers, isActive: workspaces.isActive }
      : null,
  });

  const restore = {
    current: backup.restoring,
    snapshot: restoreWrites.snapshot,
    guard: restoreWrites.run,
  };
  const upkeep = documentUpkeep({
    ...shared,
    disk: base.rawDocStorage?.onDisk ?? null,
  });
  const scheduled = schedule({
    ...shared,
    heavyEvery: config.scheduleHeavyMs,
    inTransaction: base.transactions.run,
    isSecondaryReady: workspaces.isSecondaryReady,
    restore,
    jobs: {
      purgeProjects: projects.purge.purgeExpired,
      purgeMessages: (includeSecondary) =>
        activity.recovery.purgeExpired(
          includeSecondary,
          workspaces.withWorkspaceWrite,
        ),
      cleanFiles: messages.files.cleanExpired,
      archiveCards: () => cards.cards.archive(),
      expireProposals: ais.avatars.expireProposals,
      ackStale: activity.notifications.ackStale,
      remindTimeouts: () => flows.onCards.remindTimeouts(),
      runFlows: () => flows.outside.tick(),
      remindQuestions: () => flows.onCards.remindQuestions(),
      runCloudAis: () => ais.cloud.catchUp(3),
      indexAgain: knowledge.docs.catchUpKb,
      moveDocuments: upkeep.move,
      removeLostDocuments: upkeep.removeLost,
    },
  });
  return {
    backup,
    demo,
    info,
    restore,
    scheduled,
    update: updateCheck(shared),
    platform: platformSettings({
      ...shared,
      platformAdmin: isPlatformAdmin,
      requireReauth: logins.requireReauth,
      ttl: messages.ttl,
    }),
    accessReport: accessReport({ ...shared, shadow: base.shadow }),
  };
}
