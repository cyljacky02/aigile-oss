// 存專案的流程：確認能改、內容對、沒有被別人先改，存成新的一版，通知專案
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../../api.ts";
import { isSetting } from "../../app-settings.ts";
import { asStatement, type Orm, failureOf } from "../../db/client.ts";
import { app_settings, skill_syncs } from "../../db/schema.ts";
import type { FlowAccess } from "../flow-access.ts";
import { validateWorkflow } from "./flow-check.ts";
import { editorProblem } from "./flow-editors.ts";
import { flowHealth } from "./flow-health.ts";
import type { FlowRoster } from "./flow-roster.ts";
import { hasV2 } from "../flow-rules.ts";
import { flowSaveCards, type SaveCardsDeps } from "./flow-save-cards.ts";
import { flowKey, typesInFlow } from "../flow-select.ts";
import type { StepRules } from "./flow-step-input.ts";
import type { FlowStore } from "./flow-store.ts";
import { compileFlowText, type TextWarning } from "../text/flow-text-apply.ts";
import type {
  Flow,
  FlowDefinition,
  FlowPeople,
  FlowSettings,
} from "../flow-types.ts";
import { type LegacyReview, upgradeReview } from "./flow-upgrade.ts";
import type { FlowWarning } from "./flow-warning.ts";

type Connections = Pick<NonNullable<StepRules["ext"]>, "conns" | "scripts">;
interface Deps extends SaveCardsDeps, Pick<FlowPeople, "roIn" | "roleNamesIn"> {
  db: Db;
  readJson: ReadJson;
  nowIso(): string;
  nameOf(project: string): string;
  /** 專案 → 程式庫 */
  reposMap(): Promise<Record<string, { items: { url: string }[] } | undefined>>;
  /** 專案現在有的連線和腳本 */
  extRefs(project: string, ctx: RequestScope): Promise<Connections>;
  store: FlowStore;
  roster: FlowRoster;
  access: FlowAccess;
  warningText: FlowWarning["warningText"];
}

const conflict = () =>
  new ApiError(
    409,
    "REVISION_CONFLICT",
    "Workflow changed. Reload before saving.",
  );
/** 流程/步驟 */
const stepKeys = ({ flows }: FlowSettings) =>
  flows.flatMap(({ id, steps }) => steps.map((step) => `${id}/${step.id}`));
/** 提交不用人同意的流程 */
const uncheckedCommits = ({ flows }: FlowSettings) =>
  flows
    .filter(({ steps }) =>
      steps.some(
        ({ action, approval }) => action === "commit" && !approval.required,
      ),
    )
    .map(({ name }) => name);
/** 現在的通知用到的連線：連線拿掉了，沒改的通知還是可以存 */
const usedConnections = ({ flows }: FlowSettings) =>
  new Set(
    flows
      .flatMap(({ steps }) => steps)
      .flatMap((step) => (step.version === 2 ? (step.hooks ?? []) : []))
      .flatMap(({ to }) => (to?.kind === "conn" ? [to.id] : [])),
  );

/** 同一種工具的 AI 算同一位審查者；專案設成看廠商時才需要 */
export async function reviewFamilies(orm: Orm, review: LegacyReview) {
  const byTool = review.differ ? review.differ === "vendor" : review.diffTool;
  if (!byTool) return new Map<string, string>();
  const rows = await orm
    .select({ id: skill_syncs.ai_id, tool: skill_syncs.tool })
    .from(skill_syncs);
  return new Map(
    rows.flatMap(({ id, tool }) => (tool ? [[id, tool] as const] : [])),
  );
}

export function flowSave(deps: Deps) {
  const { orm, db, readJson, nowIso, nameOf, reposMap, extRefs } = deps;
  const { roIn, roleNamesIn, createMessage } = deps;
  const { store, roster, access, warningText } = deps;
  const cards = flowSaveCards(deps);

  /** 打的字先解析成條件，再檢查整份 */
  async function readSettings(
    ctx: RequestScope,
    project: string,
    input: Record<string, unknown>,
    people: Person[],
    stored: Awaited<ReturnType<FlowStore["readStored"]>>,
  ) {
    const context = await roster.textContext(project, ctx);
    const compiled = compileFlowText(input, context);
    const writers = people.filter((person) => !roIn(person, project));
    const settings = validateWorkflow(compiled.input, {
      projectName: nameOf(project),
      members: new Set(writers.map(({ id }) => id)),
      humans: new Set(
        writers.filter(({ kind }) => kind === "human").map(({ id }) => id),
      ),
      roles: await roster.rolesOf(ctx, project),
      repositoryUrls: new Set(
        ((await reposMap())[project]?.items ?? []).map(({ url }) => url),
      ),
      families: await reviewFamilies(orm, stored.legacy),
      retired: stored.retired,
      ext: {
        ...(await extRefs(project, ctx)),
        keptHookConns: usedConnections(stored.definition),
      },
      skillCatalog: context.skills,
    });
    checkChoosers(settings, writers, project);
    return { settings, warnings: compiled.warnings };
  }
  /** 決策點由某個角色的 AI 直接選時，那個角色要剛好一隻 AI */
  function checkChoosers(
    { flows }: FlowSettings,
    writers: Person[],
    project: string,
  ) {
    for (const step of flows.flatMap(({ steps }) => steps)) {
      const who = step.version === 2 ? step.decision?.ai?.who : null;
      if (who?.kind !== "role") continue;
      const { length: count } = writers.filter(
        (person) =>
          person.kind === "ai" && roleNamesIn(person, project).includes(who.id),
      );
      if (count !== 1)
        throw invalid(
          `「${step.name}」設定由 ${who.id} 的 AI 直接選，但這個角色裡${count ? `有 ${count} 隻 AI` : "沒有 AI"}，請指定一隻`,
        );
    }
  }
  /** 寫進版本紀錄的：提交要不要人同意變了、審查設定搬了 */
  function describeChange(
    before: FlowDefinition,
    after: FlowDefinition,
    upgrades: string[],
  ) {
    const old = new Set(uncheckedCommits(before));
    const now = uncheckedCommits(after);
    const notes = [
      ...now
        .filter((name) => !old.has(name))
        .map((name) => `「${name}」提交不用人同意`),
      ...[...old]
        .filter((name) => !now.includes(name))
        .map((name) => `「${name}」提交改回要人同意`),
      ...(upgrades.length ? [`升級：${upgrades.join("；")}`] : []),
    ];
    return `流程設定 v${after.revision}${notes.length ? `（${notes.join("；")}）` : ""}`;
  }

  /** 有新版流程才有體檢；AI 存的另外告訴它哪些卡會走 */
  async function respond(
    ctx: RequestScope,
    me: Person,
    definition: FlowDefinition,
    people: Person[],
    warnings: TextWarning[],
  ) {
    const { project, flows } = definition;
    if (!flows.some(hasV2)) return definition;
    const hint = me.kind === "human" ? null : await warningText(project);
    const humans = people.filter(
      (person) => person.kind === "human" && !roIn(person, project),
    );
    const leads: string[] = [];
    for (const person of humans)
      if (await access.isLead(ctx, person, project)) leads.push(person.id);
    const humansInRole = (role: string) =>
      humans
        .filter((person) => roleNamesIn(person, project).includes(role))
        .map(({ id }) => id);
    return {
      ...definition,
      ...(me.kind === "human"
        ? {}
        : { appliedToTypes: typesInFlow(definition) }),
      ...(hint ? { flowWarning: hint } : {}),
      warnings: [
        ...flowHealth(definition, { humansInRole, leads }),
        ...warnings,
      ],
    };
  }

  return new Hono<ApiEnv>().put("/api/projects/:id/workflow", async (c) => {
    const me = c.get("me");
    const ctx = c.get("ctx");
    const project = c.req.param("id");
    access.assertMember(me, project);
    await access.assertWritable(me, project);
    const isLead = await access.isLead(ctx, me, project);
    const mayEdit = ({ editors }: Flow) =>
      me.kind === "human" && !roIn(me, project) && !!editors?.includes(me.id);
    if (!isLead && !(await store.read(project)).flows.some(mayEdit))
      throw new ApiError(
        403,
        "FORBIDDEN",
        "Only a project manager can change the workflow",
      );
    const input = await readJson(c.req.raw);
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw invalid("Expected a workflow object");
    const stored = await store.readStored(project);
    const before = stored.definition;
    if (input.baseRevision !== before.revision) throw conflict();

    const people = await roster.membersOf(ctx, project);
    const { settings, warnings } = await readSettings(
      ctx,
      project,
      input,
      people,
      stored,
    );
    const problem = isLead ? null : editorProblem(before, settings, mayEdit);
    if (problem) throw new ApiError(403, "FORBIDDEN", problem);

    // 第一次從「自動」改成照流程走：舊的審查設定這時搬進來
    const upgrade = before.reviewUpgraded
      ? null
      : upgradeReview({ ...settings, reviewUpgraded: false }, stored.legacy);
    const definition: FlowDefinition = {
      project,
      revision: before.revision + 1,
      ...(upgrade?.definition ?? settings),
      reviewUpgraded: true,
    };
    const kept = new Set(stepKeys(settings));
    const removed = stepKeys(before).filter((key) => !kept.has(key));
    const value = JSON.stringify({
      definition,
      retired: [...new Set([...stored.retired, ...removed])],
      changeId: crypto.randomUUID(),
    });
    const at = nowIso();
    const key = flowKey(project);
    const write =
      before.revision && stored.text !== undefined
        ? orm
            .update(app_settings)
            .set({ value })
            .where(isSetting(key, stored.text))
        : orm.insert(app_settings).values({ key, value }).onConflictDoNothing();
    const canUpdateCards =
      definition.mode === "configured" && (await store.v2On(project));
    const [saved] = await db.batch([
      asStatement(write),
      store.eventIfSaved(
        project,
        value,
        at,
        me.id,
        describeChange(before, definition, upgrade?.notes ?? []),
      ),
      ...(canUpdateCards
        ? await cards.updates(me, at, before, definition, value)
        : []),
    ]);
    if (!saved) throw conflict();

    await createMessage(ctx, me, {
      project,
      text: `[通知] ${me.name} 已更新專案流程（v${definition.revision}）。`,
      audience: "all",
      replyFrom: [],
      requestId: `workflow_${project}_${definition.revision}`,
    });
    if (await store.v2On(project))
      await cards
        .notifyOwners(ctx, me, before, definition)
        .catch((error: Error) =>
          console.error("flow newer notice failed:", failureOf(error)),
        );
    return c.json(await respond(ctx, me, definition, people, warnings));
  });
}
