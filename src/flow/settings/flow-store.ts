// 讀專案存的流程：舊的審查設定讀的時候就換好，負責人第一次打開才存下來；還有新版流程的開關
import { and, eq, gte, lt, or } from "drizzle-orm";
import type { Db, Person, RequestScope } from "../../api.ts";
import { hasSetting, isSetting, readSettingsOf } from "../../app-settings.ts";
import { parentFlow } from "../../cards/card-parents.ts";
import { asStatement, insertIf, type Orm } from "../../db/client.ts";
import { app_settings, project_events } from "../../db/schema.ts";
import { emptyWorkflow, flowKey, settingKey } from "../flow-select.ts";
import type { FlowDefinition, StoredFlows } from "../flow-types.ts";
import { type LegacyReview, upgradeReview } from "./flow-upgrade.ts";
import type { SendMessage } from "../../messages/message-send.ts";
import { readSetting } from "../../access/permission-lists.ts";

const MAX_EVENT = 500;
const REVIEW = "review";
type Reviews = Record<string, LegacyReview | undefined>;
/** 同一個請求讀過的流程，讀一張卡時用 */
type Scope = Partial<RequestScope> & {
  cardWorkflowDefinitions?: Map<string, unknown>;
};
type Definitions = Record<string, FlowDefinition>;

interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  /** 壞掉的當沒設定 */
  getJson(key: string): Promise<unknown>;
  createMessage: SendMessage;
}

export function flowStore({ orm, db, nowIso, getJson, createMessage }: Deps) {
  /** 專案的審查設定，流程還沒管審查之前用的 */
  const readLegacy = async (project: string) =>
    ((await getJson(REVIEW)) as Reviews | null)?.[project] ?? {};
  const upgraded = (definition: FlowDefinition, legacy?: LegacyReview) =>
    upgradeReview(definition, legacy)?.definition ?? definition;
  const withAfter = (definition: FlowDefinition): FlowDefinition => ({
    ...definition,
    flows: definition.flows.map(parentFlow),
  });

  async function read(project: string) {
    const stored = (await getJson(flowKey(project))) as StoredFlows | null;
    const definition = stored?.definition || emptyWorkflow(project);
    return withAfter(upgraded(definition, await readLegacy(project)));
  }
  /** 要改的時候用：text 是存的原文，寫入時確認沒被別人先改 */
  async function readStored(project: string) {
    const text = await readSetting(orm, flowKey(project));
    const stored =
      text === undefined ? null : (JSON.parse(text) as StoredFlows | null);
    const definition = stored?.definition || emptyWorkflow(project);
    const legacy = await readLegacy(project);
    return {
      text,
      retired: stored?.retired || [],
      definition: upgraded(definition, legacy),
      legacy,
    };
  }
  /** 好幾個專案一次讀 */
  async function forProjects(
    projects: string[],
    ctx?: Scope | null,
  ): Promise<Definitions> {
    const cache = ctx?.cardWorkflowDefinitions as
      Map<string, Promise<Definitions>> | undefined;
    const key = JSON.stringify([...projects].sort());
    const loading = cache?.get(key) ?? loadProjects(projects);
    cache?.set(key, loading);
    return loading;
  }
  async function loadProjects(projects: string[]) {
    const rows = await orm
      .select()
      .from(app_settings)
      .where(
        or(
          eq(app_settings.key, REVIEW),
          and(
            gte(app_settings.key, "workflow:"),
            lt(app_settings.key, "workflow;"),
          ),
        ),
      );
    const stored = new Map(rows.map(({ key, value }) => [key, value]));
    const reviews = parseReviews(stored.get(REVIEW));
    return Object.fromEntries(
      projects.map((project) => {
        const text = stored.get(flowKey(project));
        if (text === undefined) return [project, emptyWorkflow(project)];
        const { definition } = JSON.parse(text) as StoredFlows;
        return [project, withAfter(upgraded(definition, reviews[project]))];
      }),
    );
  }

  /** 換過的內容存下來，寫進版本紀錄，通知專案。沒換任何東西就不存，每次讀再換 */
  async function saveUpgrade(project: string, ctx: RequestScope, me: Person) {
    const key = flowKey(project);
    const text = await readSetting(orm, key);
    if (text === undefined) return;
    const stored = JSON.parse(text) as StoredFlows;
    const upgrade = upgradeReview(stored.definition, await readLegacy(project));
    if (!upgrade?.notes.length) return;
    const revision = stored.definition.revision + 1;
    const value = JSON.stringify({
      ...stored,
      definition: { ...upgrade.definition, revision },
      changeId: crypto.randomUUID(),
    });
    const summary = `流程設定 v${revision}（升級：${upgrade.notes.join("；")}）`;
    const [saved] = await db.batch([
      asStatement(
        orm.update(app_settings).set({ value }).where(isSetting(key, text)),
      ),
      eventIfSaved(project, value, nowIso(), "system", summary),
    ]);
    if (!saved) return;
    await createMessage(ctx, me, {
      project,
      text: `[通知] 審查併進流程：${summary}。`,
      audience: "all",
      replyFrom: [],
      requestId: `workflow_upgrade_${project}_${revision}`,
    }).catch(() => null); // 流程已經存好，通知沒送到不算失敗
  }
  /** 專案紀錄：同一批裡的流程真的存成 value 才寫 */
  const eventIfSaved = (
    project: string,
    value: string,
    at: string,
    by: string,
    text: string,
  ) =>
    asStatement(
      insertIf(
        orm,
        project_events,
        {
          project_id: project,
          at,
          actor_id: by,
          text: text.slice(0, MAX_EVENT),
        },
        hasSetting(orm, flowKey(project), value),
      ),
    );

  // ---------- 新版流程的開關 ----------
  const isOn = (value: unknown) => !!(value as { on?: unknown } | null)?.on;
  const v2On = async (project: string) =>
    isOn(await getJson(settingKey(project)));
  /** 開了新版流程的專案 */
  async function v2Projects() {
    const saved = await readSettingsOf(orm, "flowV2");
    return [...saved].flatMap(([project, text]) => {
      try {
        return isOn(JSON.parse(text)) ? [project] : [];
      } catch {
        return []; // 壞掉的當沒開
      }
    });
  }
  return {
    read,
    readStored,
    readLegacy,
    forProjects,
    saveUpgrade,
    eventIfSaved,
    v2On,
    v2Projects,
  };
}
export type FlowStore = ReturnType<typeof flowStore>;

function parseReviews(text: string | undefined) {
  try {
    return (JSON.parse(text || "{}") as Reviews | null) || {};
  } catch {
    return {};
  }
}
