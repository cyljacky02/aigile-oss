// AI：建立和接入、私訊、工作記憶、強制停止、雲端 AI、配色，和電腦上的啟動器
import { toolDef } from "../ai/agent-tools.ts";
import { aiGrants } from "../ai/ai-grants.ts";
import { aiMemory } from "../ai/ai-memory.ts";
import { aiOnboarding } from "../ai/ai-onboarding.ts";
import { aiPresence } from "../ai/ai-presence.ts";
import { toolOf } from "../ai/ai-tool-settings.ts";
import { avatarImages, avatarProposals } from "../people/avatars.ts";
import { type CloudAi, cloudAi } from "../cloud/cloud-ai.ts";
import type { Access } from "./core-access.ts";
import type { Base } from "./core-base.ts";
import type { Messages } from "./core-messages.ts";
import type { PeopleParts } from "./core-people.ts";
import type { Projects } from "./core-projects.ts";
import { directMessages } from "../messages/direct-messages.ts";
import type { flowOutside } from "../flow/outside/flow-outside.ts";
import type { flowSettings } from "../flow/settings/flow-settings.ts";
import { forceStop } from "../ai/force-stop.ts";
import { launcherDevices } from "../launcher/launcher-devices.ts";
import { launcherFolderPicker } from "../launcher/launcher-folder-picker.ts";
import { launcherFolders } from "../launcher/launcher-folders.ts";
import { launcherJobSteps } from "../launcher/launcher-job-steps.ts";
import { launcherJobs } from "../launcher/launcher-jobs.ts";
import { launcherPairLimits } from "../launcher/launcher-pair-limits.ts";
import { launcherPairing } from "../launcher/launcher-pairing.ts";
import { launcherPolling } from "../launcher/launcher-polling.ts";
import { launcherState } from "../launcher/launcher-state.ts";
import { launcherUnregister } from "../launcher/launcher-unregister.ts";
import { launcherWindows } from "../launcher/launcher-windows.ts";
import { myAis } from "../ai/my-ais.ts";
import { folderOf, onboardingInstructions } from "../ai/onboarding-facts.ts";
import { convoOf } from "../ai/onboarding-text.ts";
import { readAvatarText, readPersonName } from "../people/people-names.ts";
import { isAiAlive } from "../people/people.ts";
import { settingsOf } from "../people/person-view.ts";
import type { skillLibrary } from "../knowledge/skills.ts";
import { startLine } from "../ai/start-line.ts";
import { themeAi } from "../themes/theme-ai.ts";

/** 後面的模組才有的 */
interface Later {
  readWorkflows: ReturnType<typeof flowSettings>["forProjects"];
  skillsWaiting: ReturnType<typeof skillLibrary>["waitingAllow"];
  readScripts: ReturnType<typeof flowOutside>["runsFor"];
  /** 處理一個請求；雲端 AI 用自己的身分呼叫平台 */
  handle(req: Request, base: string): Promise<Response>;
}

export function coreAis(
  base: Base,
  access: Access,
  messages: Messages,
  projects: Projects,
  people: PeopleParts,
  later: Later,
) {
  const { config, settings, live, scriptHashes, vault } = base;
  const { numbers, managers, visibility, cross, readOnly, views } = access;
  const shared = { ...base.tools, ...access.tools };
  const { ring } = messages.bell;
  const { createMessage } = messages;
  const { select: inWorkspace } = projects.workspaces;
  const { aiTools, group, members } = people;
  const { assertToolOn } = aiTools;
  const { aiTokenTtlMs: tokenTtlMs } = settings;

  // ---------- 私訊 ----------
  const direct = directMessages({
    ...shared,
    assertNoSecret: access.secrets.assertNone,
    inWorkspace,
    readSwitches: projects.settings.readDmSwitches,
    assertNotReadOnly: (me, human, project) =>
      readOnly.assertHumanCanWrite(me, human, project ? [project] : []),
    isWrapUp: (...args) => windows.wrapDone(...args),
    proposals: [avatarProposals(shared.orm), projects.roles.proposals],
    ring,
    showLive: (ids, id, workspace) =>
      live?.toPeople(ids, "dm", { id }, workspace),
  });
  const { write: writeDm } = direct;

  // ---------- 建立、接入 ----------
  const stops = forceStop({ ...shared, ring, realtime: !!live });
  const ais = myAis({
    ...shared,
    tokenTtlMs,
    newCode: access.names.newCode,
    readProjects: visibility.readProjects,
    validateName: readPersonName,
    assertNameFree: access.names.assertFree,
    async isCrossRole(person) {
      await cross.load();
      return cross.has(person);
    },
    customRoleKeys: projects.roles.activeKeys,
    assertNotReadOnly: (me, ids) => readOnly.assertHumanCanWrite(me, me, ids),
    changeProjects: (ctx, me, change, dryRun) =>
      members.change(ctx, me, [change], { dryRun }),
    publicView: views.publicView,
    settingsOf,
    isAlive: isAiAlive,
    keyOf: numbers.shownOf,
    readAvatarText,
    toolOf,
    toolsOff: aiTools.readOff,
    skillsWaiting: later.skillsWaiting,
    forceStop: stops,
    cloud: {
      create: (...args) => cloud.create(...args),
      decorate: (items) => cloud.decorate(items),
    },
    send: createMessage,
  });
  const memory = aiMemory({ ...shared, inWorkspace });
  const grants = aiGrants({ ...shared, myAi: ais.find });
  const instructions = onboardingInstructions({
    ...shared,
    settingsOf,
    groupName: group.nameOf,
    repositories: projects.repositories,
    grants,
    readWorkflows: later.readWorkflows,
    readMemory: memory.read,
    live: !!live,
    setupSha256: scriptHashes["aigile-setup.mjs"] || "",
    assertToolOn,
    tokenTtlMs,
  });
  const startSha256 = scriptHashes["aigile-start.mjs"] || "";
  const onboarding = aiOnboarding({
    ...shared,
    ais,
    toolOf,
    convoOf,
    assertToolOn,
    closedTool: aiTools.closedTool,
    folderOf,
    instructionsFor: instructions.write,
    startLineFor: async (url, ai, link, tool, shell) =>
      startSha256 && tool && toolDef(tool)?.startLine
        ? startLine(
            url,
            folderOf(ai),
            link,
            tool,
            await aiTools.readTransport(),
            startSha256,
            shell,
          )
        : null,
  });
  const avatars = avatarImages({ ...shared, myAi: ais.find, direct });
  const presence = aiPresence({
    ...shared,
    direct,
    noteWake: access.people.note,
  });

  // ---------- 雲端 AI、配色 ----------
  const cloud: CloudAi = cloudAi({
    ...shared,
    isNear: visibility.isNear,
    leadersOf: async (id) => (await shared.loadLeaders())[id] ?? [],
    createAi: ais.create,
    secrets: vault,
    fetchModel: config.cloudFetch,
    background: base.background,
    isAuto: config.cloudAuto !== "0",
    publicBase: config.publicBase,
    inner: later.handle,
  });
  const themes = themeAi({
    ...shared,
    isAdmin: managers.isAdmin,
    isNear: visibility.isNear,
    cloud,
    writeDm,
    profile: people.profile,
  });

  // ---------- 電腦上的啟動器 ----------
  const computers = launcherDevices(shared);
  const { requireLauncher } = computers;
  const launcher = { ...shared, requireLauncher, live };
  const limits = launcherPairLimits(shared);
  const folders = launcherFolders(launcher);
  const picker = launcherFolderPicker({ ...launcher, folders });
  const state = launcherState({
    ...shared,
    hasLocalPackage: config.localLauncherPackage === true,
  });
  const windows = launcherWindows({ ...launcher, writeDm });
  const launchers = [
    computers,
    limits,
    launcherPairing({ ...launcher, limits, folders }),
    state,
    folders,
    launcherUnregister({ ...launcher, state, folders }),
    picker,
    launcherJobs({ ...launcher, assertToolOn, state }),
    launcherJobSteps({ ...launcher, writeSetup: instructions.forLauncher }),
    windows,
    launcherPolling({
      ...launcher,
      folders,
      picker,
      readTransport: aiTools.readTransport,
      readScripts: later.readScripts,
    }),
  ];
  return {
    direct,
    writeDm,
    stops,
    ais,
    memory,
    grants,
    instructions,
    onboarding,
    avatars,
    presence,
    cloud,
    themes,
    requireLauncher,
    launchers,
  };
}
export type Ais = ReturnType<typeof coreAis>;
