// 專案「要先問的事」：AI 做哪些事之前要先問、怎麼問。改一次一版，留紀錄，通知專案的人
import { and, desc, eq, gte, ilike, lt } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Db,
  type Person,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "../../api.ts";
import {
  compareRules,
  defaultMethod,
  fullRules,
  isInFlow,
  readRules,
  type AskRule,
  type AskRules,
  type CustomRule,
} from "./approval-rules.ts";
import { hasSetting, isSetting } from "../../app-settings.ts";
import { asStatement, insertIf, type Orm } from "../../db/client.ts";
import { app_settings, projects } from "../../db/schema.ts";
import type { FlowPeople } from "../flow-types.ts";
import type { SendMessage } from "../../messages/message-send.ts";
import { readSetting } from "../../access/permission-lists.ts";

const SHOWN = 20;
/** 一則通知最多寄給幾位 */
const PER_MESSAGE = 40;
const settingKey = (project: string) =>
  `approval-rules:${encodeURIComponent(project)}`;
const historyKey = (project: string) =>
  `approval-rules-history:${encodeURIComponent(project)}:`;
const inHistory = (project: string) => {
  const prefix = historyKey(project);
  return and(
    gte(app_settings.key, prefix),
    lt(app_settings.key, `${prefix.slice(0, -1)};`), // 「;」是「:」的下一個字
  );
};

/** 一次修改的紀錄 */
interface Change {
  revision: number;
  at: string;
  by: string;
  changed: AskRule[];
  customChanged: boolean;
  loosened: boolean;
  previousCustom?: CustomRule[];
  custom?: CustomRule[];
}
/** 專案設成不用先問：誰、什麼時候設的。key、value 給寫入時再確認一次設定沒變 */
export interface Waiver {
  by: string;
  at: string;
  revision: number;
  key: string;
  value: string;
}
type Waivers = Promise<Map<string, Waiver>>;

interface Deps extends Pick<
  FlowPeople,
  "peopleMap" | "projectsOf" | "isManager"
> {
  orm: Orm;
  db: Db;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  assertWritable(me: Viewer, project: string): Promise<void>;
  /** 專案開了新版流程沒 */
  flowV2On(project: string): Promise<boolean>;
  createMessage: SendMessage;
}

const changedByOther = () =>
  new ApiError(409, "APPROVAL_RULES_CHANGED", "規則已更新，請重新整理再修改");

export function projectApprovalRules({
  orm,
  db,
  readJson,
  randId,
  nowIso,
  peopleMap,
  projectsOf,
  isManager,
  assertWritable,
  flowV2On,
  createMessage,
}: Deps) {
  async function open(ctx: RequestScope, me: Person, id: string) {
    const [project] = await orm
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(and(eq(projects.id, id), eq(projects.archived, 0)));
    const canEdit = !!project && (await isManager(ctx, me, project.id));
    if (!project || (!canEdit && !projectsOf(me).includes(project.id)))
      throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
    return { project, canEdit };
  }
  /** text：存的原文，沒存過是 undefined */
  async function load(project: string) {
    const text = await readSetting(orm, settingKey(project));
    const saved: AskRules =
      text === undefined
        ? { revision: 0, rules: [], custom: [] }
        : (JSON.parse(text) as AskRules);
    return { text, saved };
  }
  async function history(project: string) {
    const rows = await orm
      .select({ value: app_settings.value })
      .from(app_settings)
      .where(inHistory(project))
      .orderBy(desc(app_settings.key))
      .limit(SHOWN);
    return rows.map(({ value }) => JSON.parse(value) as Change);
  }

  /** 專案 → 規則的版本；AI 靠它知道要不要重讀 */
  async function versions(me: Person): Promise<Record<string, string>> {
    const entries = await Promise.all(
      projectsOf(me).map(async (project) => {
        const [{ saved }, flowV2] = await Promise.all([
          load(project),
          flowV2On(project),
        ]);
        return [project, `${saved.revision}:${Number(flowV2)}`] as const;
      }),
    );
    return Object.fromEntries(entries);
  }

  // ---------- 流程裡設成不用先問的 ----------
  /** 要有紀錄證明是誰設的才算 */
  async function loadWaivers(project: string) {
    const { text, saved } = await load(project);
    const waivers = new Map<string, Waiver>();
    if (text === undefined) return waivers;
    const waived = saved.rules.filter(
      ({ id, method }) => isInFlow(id) && method === "notify",
    );
    const found = await Promise.all(
      waived.map(async ({ id }) => {
        const [last] = await orm
          .select({ value: app_settings.value })
          .from(app_settings)
          .where(
            and(
              inHistory(project),
              ilike(app_settings.value, `%"id":"${id}","method":"notify"%`),
            ),
          )
          .orderBy(desc(app_settings.key))
          .limit(1);
        return {
          id,
          change: last && (JSON.parse(last.value) as Change | null),
        };
      }),
    );
    for (const { id, change } of found) {
      const isProven = change?.changed?.some(
        (rule) => rule.id === id && rule.method === "notify",
      );
      if (!isProven || !change?.by || !change.at) continue;
      const { by, at, revision } = change;
      waivers.set(id, {
        by,
        at,
        revision,
        key: settingKey(project),
        value: text,
      });
    }
    return waivers;
  }
  /** 同一個請求只讀一次 */
  const loaded = new WeakMap<Partial<RequestScope>, Map<string, Waivers>>();
  function protectedActionWaivers(
    project: string,
    ctx?: Partial<RequestScope> | null,
  ): Waivers {
    if (!ctx) return loadWaivers(project);
    const cache = loaded.get(ctx) ?? new Map<string, Waivers>();
    loaded.set(ctx, cache);
    const waivers = cache.get(project) ?? loadWaivers(project);
    cache.set(project, waivers);
    return waivers;
  }

  // ---------- 修改 ----------
  /** 規則和紀錄一起存；別人先改過了就都不存 */
  async function save(
    project: string,
    before: string | undefined,
    saved: AskRules,
    change: Change,
  ) {
    const key = settingKey(project);
    const value = JSON.stringify(saved);
    const write =
      before === undefined
        ? orm.insert(app_settings).values({ key, value }).onConflictDoNothing()
        : orm.update(app_settings).set({ value }).where(isSetting(key, before));
    const auditKey =
      historyKey(project) + String(saved.revision).padStart(12, "0");
    const audit = insertIf(
      orm,
      app_settings,
      { key: auditKey, value: JSON.stringify(change) },
      hasSetting(orm, key, value),
    ).onConflictDoNothing();
    const [written] = await db.batch([asStatement(write), asStatement(audit)]);
    if (!written) throw changedByOther();
  }
  /** 收緊了要大家回覆看過，放寬的只通知 */
  async function notify(
    ctx: RequestScope,
    me: Person,
    project: string,
    { revision, changeId }: AskRules,
    tightened: boolean,
  ) {
    const others = [...(await peopleMap(ctx)).values()]
      .filter(
        (person) =>
          person.id !== me.id &&
          person.status === "active" &&
          projectsOf(person).includes(project),
      )
      .map(({ id }) => id);
    for (let i = 0; i < others.length; i += PER_MESSAGE)
      await createMessage(ctx, me, {
        project,
        text: `[通知] 專案的「要先問的事」已更新到第 ${revision} 版，請看專案設定。`,
        recipientIds: others.slice(i, i + PER_MESSAGE),
        ...(tightened ? {} : { replyFrom: [] }),
        requestId: `${changeId}_${i}`,
      }).catch(() => null); // 規則已經存好，通知沒送到不算失敗
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/projects/:id/approval-rules", async (c) => {
      const { project, canEdit } = await open(
        c.get("ctx"),
        c.get("me"),
        c.req.param("id"),
      );
      const [{ saved }, flowV2, changes] = await Promise.all([
        load(project.id),
        flowV2On(project.id),
        history(project.id),
      ]);
      return c.json({
        ...fullRules(saved, flowV2),
        projectName: project.name,
        editable: canEdit,
        history: changes,
      });
    })
    .put("/api/projects/:id/approval-rules", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const { project, canEdit } = await open(ctx, me, c.req.param("id"));
      if (me.kind !== "human" || !canEdit)
        throw new ApiError(403, "NOT_ADMIN", "只有管理員或專案負責人能改規則");
      await assertWritable(me, project.id);
      const body = await readJson(c.req.raw);
      const next = readRules(body);
      const [{ text, saved: old }, flowV2] = await Promise.all([
        load(project.id),
        flowV2On(project.id),
      ]);
      if (body.revision !== old.revision) throw changedByOther();
      const before = fullRules(old, flowV2);
      const respond = async (rules: AskRules) =>
        c.json({
          ...fullRules(rules, flowV2),
          projectName: project.name,
          editable: true,
          history: await history(project.id),
        });
      const { changed, customChanged, loosened, tightened } = compareRules(
        before,
        next,
      );
      if (!changed.length && !customChanged) return respond(old);
      if (loosened && body.confirmProjectName !== project.name)
        throw new ApiError(
          400,
          "CONFIRM_PROJECT_NAME",
          "放寬前請輸入完整專案名稱",
        );
      const saved: AskRules = {
        rules: next.rules.filter(
          ({ id, method }) => method !== defaultMethod(id, flowV2),
        ),
        custom: next.custom,
        revision: old.revision + 1,
        changeId: randId("rules"),
      };
      await save(project.id, text, saved, {
        revision: saved.revision,
        at: nowIso(),
        by: me.name,
        changed,
        customChanged,
        loosened,
        ...(customChanged
          ? { previousCustom: before.custom, custom: next.custom }
          : {}),
      });
      await notify(ctx, me, project.id, saved, tightened);
      return respond(saved);
    });
  return { routes, versions, protectedActionWaivers };
}
