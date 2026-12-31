// 我的 AI：清單、建立、修改、換 Token、停用、刪除。都只有所屬的人能做
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  ilike,
  inArray,
  min,
  count,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Statement,
} from "./api.ts";
import { activeGrants, grantsKey, type SavedGrants } from "./ai-grants.ts";
import { runtimeKey } from "./ai-presence.ts";
import * as cardState from "./card-state.js";
import { UNFINISHED, type Card } from "./card-view.ts";
import { MAX_SETTING, settingLabel } from "./custom-roles.ts";
import { anyOf, asStatement, type Orm } from "./db/client.ts";
import {
  ai_state,
  app_settings,
  cards,
  dms,
  messages,
  notifications,
  participants,
  skill_syncs,
} from "./db/schema.ts";
import type { forceStop } from "./force-stop.ts";
import type { SendMessage } from "./message-send.ts";
import { ROLES, SETTING_FIELDS } from "./roles.js";

const MAX_ROLE = 30;
const STALE_MS = 20 * 60_000; // 多久沒回報就不算待命、狀態不算數
/** 等我回的只算最近幾天 */
const WAITING_DAYS = 7;
const DAY_MS = 86400_000;

type Body = Record<string, unknown>;
type Role = { role: string; roleKey: string; avatar: string } & Record<
  "duties" | "style" | "autonomy" | "mustConfirm" | "handoff",
  string
>;
interface Deps {
  orm: Orm;
  /** 刪除時卡片、通知要一起改；卡片狀態的 SQL 由 card-state.js 組 */
  db: Pick<Db, "batch">;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Person): void;
  newToken(): string;
  /** 資料庫只存 Token 的雜湊 */
  tokenKey(token: string): Promise<string>;
  tokenTtlMs: number;
  /** 成員的短代碼，不重複 */
  newCode(): Promise<string>;
  peopleMap(ctx: RequestScope): Promise<People>;
  workspaceOf(person: Person): string;
  PROJECTS: string[];
  projectsOf: {
    (person: Person): string[];
    /** 自己加入的；AI 不繼承主人的管理權，只能放進這些專案 */
    joined(person: Person): string[];
  };
  nameOf(project: string): string;
  readProjects(value: unknown): string[];
  validateName(name: unknown): string;
  /** 同專案不能同名；exceptId：自己 */
  assertNameFree(
    name: string,
    options: { exceptId?: string; projects: string[] },
  ): Promise<void>;
  /** 每個專案都看得到的角色 */
  isCrossRole(person: Person): Promise<boolean>;
  /** 專案自訂、啟用中的角色代碼 */
  customRoleKeys(projects: string[]): Promise<string[]>;
  /** 主人在這些專案是唯讀就丟錯 */
  assertNotReadOnly(me: Person, projects: string[]): Promise<void>;
  /** 換專案：移出的專案，手上的卡退回待處理。dryRun：只看影響 */
  changeProjects(
    ctx: RequestScope,
    me: Person,
    change: { id: string; projects: string[] },
    dryRun: boolean,
  ): Promise<object>;
  /** 成員公開的資料 */
  publicView(
    person: Person,
    people: People,
  ): { participantId: string; isOnline: boolean };
  /** 接入設定裡的五題 */
  settingsOf(person: Person): object;
  /** 最近有心跳 */
  isAlive(person: Person): boolean;
  /** 對外的卡號 */
  keyOf(card: Pick<Card, "seq" | "project" | "proj_no">): string;
  readAvatarText(value: unknown): string;
  toolOf(value: unknown): string | null;
  /** 管理員關掉的工具 */
  toolsOff(): Promise<string[]>;
  skillsWaiting(list: Person[]): Promise<Map<string, number>>;
  forceStop: Pick<ReturnType<typeof forceStop>, "all" | "view">;
  cloud: {
    create(ctx: RequestScope, me: Person, body: Body): Promise<object>;
    /** 加上雲端 AI 的模型、用量 */
    decorate(items: object[]): Promise<unknown>;
  };
  send: SendMessage;
  invalidatePeople(): void;
}

const reissuedKey = (id: string) => `reissued:${id}`;
const isoOf = (time: number | null) =>
  time ? new Date(time).toISOString() : null;
function parse<Value>(text: string | undefined): Value | null {
  try {
    return JSON.parse(text ?? "null") as Value | null;
  } catch {
    return null;
  }
}

export function myAis({
  orm,
  db,
  readJson,
  randId,
  nowIso,
  requireHuman,
  newToken,
  tokenKey,
  tokenTtlMs,
  newCode,
  peopleMap,
  workspaceOf,
  PROJECTS,
  projectsOf,
  nameOf,
  readProjects,
  validateName,
  assertNameFree,
  isCrossRole,
  customRoleKeys,
  assertNotReadOnly,
  changeProjects,
  publicView,
  settingsOf,
  isAlive,
  keyOf,
  readAvatarText,
  toolOf,
  toolsOff,
  skillsWaiting,
  forceStop,
  cloud,
  send,
  invalidatePeople,
}: Deps) {
  // ---------- 共用 ----------
  async function find(me: Person, id: string) {
    const [ai] = await orm
      .select()
      .from(participants)
      .where(eq(participants.id, id));
    if (
      ai?.kind !== "ai" ||
      ai.owner_id !== me.id ||
      ai.status === "deleted" ||
      workspaceOf(ai as Person) !== workspaceOf(me)
    )
      throw new ApiError(404, "NOT_FOUND", "找不到此 AI");
    return ai as Person;
  }
  const view = (ai: Person, people: People) => ({
    ...publicView(ai, people),
    ...settingsOf(ai),
    tokenExpired: (ai.token_expires_at ?? 0) < Date.now(),
    version: ai.version,
    updatedAt: ai.updated_at,
  });
  /** 改 AI 的資料，回傳改完的樣子 */
  async function update(
    ctx: RequestScope,
    { id }: Person,
    changes: Partial<typeof participants.$inferInsert>,
  ) {
    const [ai] = await orm
      .update(participants)
      .set({ ...changes, updated_at: nowIso() })
      .where(eq(participants.id, id))
      .returning();
    invalidatePeople();
    return view(ai as Person, await peopleMap(ctx));
  }
  /** 換一組新 Token，舊的立刻失效。原文只有這時候拿得到 */
  async function issueToken() {
    const token = newToken();
    return {
      token,
      columns: {
        token: await tokenKey(token),
        token_expires_at: Date.now() + tokenTtlMs,
      },
    };
  }
  /** 沒帶的欄位用目前的 */
  function readRole(
    body: Body,
    customKeys: string[],
    current: Partial<Role> = {},
  ): Role {
    const text = (key: string, before = "") =>
      body[key] === undefined ? before : String(body[key]).trim();
    const role = text("role", current.role);
    if (!role || role.length > MAX_ROLE)
      throw invalid(`角色顯示名稱需為 1～${MAX_ROLE} 字`);
    const roleKey =
      body.roleKey === undefined
        ? (current.roleKey ?? "custom")
        : String(body.roleKey);
    if (
      roleKey !== current.roleKey &&
      !customKeys.includes(roleKey) &&
      !ROLES.some(({ key }) => key === roleKey)
    )
      throw invalid("roleKey 不存在");
    const avatar =
      body.avatar === undefined
        ? (current.avatar ?? "")
        : readAvatarText(body.avatar);
    const answers = SETTING_FIELDS.map(({ key, label: full }) => {
      const label = settingLabel(full);
      const value = text(key, current[key as keyof Role]);
      if (!value) throw invalid(`「${label}」為必填`);
      if (value.length > MAX_SETTING)
        throw invalid(`「${label}」上限 ${MAX_SETTING} 字`);
      return [key, value];
    });
    return { role, roleKey, avatar, ...Object.fromEntries(answers) } as Role;
  }
  const columnsOf = (role: Role) => ({
    role: role.role,
    role_key: role.roleKey,
    avatar: role.avatar,
    duties: role.duties,
    style: role.style,
    autonomy: role.autonomy,
    must_confirm: role.mustConfirm,
    handoff: role.handoff,
  });
  function assertMine(me: Person, projects: string[], nameFor = nameOf) {
    const mine = projectsOf.joined(me);
    const outside = projects.filter((id) => !mine.includes(id));
    if (outside.length)
      throw new ApiError(
        400,
        "OWNER_NOT_IN_PROJECT",
        `你不在「${outside.map(nameFor).join("、")}」，AI 的專案不能超出所屬人類。`,
      );
  }

  // ---------- 建立、修改 ----------
  async function create(ctx: RequestScope, me: Person, body: Body) {
    const name = validateName(body.name);
    const mine = projectsOf.joined(me);
    if (body.projects === undefined && mine.length !== 1)
      throw invalid(
        `projects 為必填：這位 AI 屬於哪些專案（至少一個，專案編號：${mine.join("、")}）`,
      );
    const projects =
      body.projects === undefined ? mine : readProjects(body.projects);
    await assertNameFree(name, { projects });
    const role = readRole(body, await customRoleKeys(projects));
    await assertNotReadOnly(me, projects);
    assertMine(me, projects, (id) => id);
    const { token, columns } = await issueToken();
    const at = nowIso();
    const [ai] = await orm
      .insert(participants)
      .values({
        id: randId("p"),
        kind: "ai",
        name,
        ...columnsOf(role),
        code: await newCode(),
        owner_id: me.id,
        ...columns,
        created_at: at,
        updated_at: at,
        projects: projects.join(","),
        workspace_id: workspaceOf(me),
      })
      .returning();
    invalidatePeople();
    return { ...view(ai as Person, await peopleMap(ctx)), token };
  }
  async function edit(ctx: RequestScope, me: Person, id: string, body: Body) {
    const ai = await find(me, id);
    const projects =
      body.projects === undefined ? null : readProjects(body.projects);
    if (projects) assertMine(me, projects);
    const name = body.name === undefined ? ai.name : validateName(body.name);
    const nextProjects = projects ?? projectsOf(ai);
    await assertNameFree(name, {
      exceptId: ai.id,
      projects: (await isCrossRole(ai)) ? PROJECTS : nextProjects,
    });
    const dryRun = body.dryRun === true;
    const impact = projects
      ? await changeProjects(ctx, me, { id: ai.id, projects }, dryRun)
      : undefined;
    if (impact && dryRun) return { dryRun, impact };
    const role = readRole(body, await customRoleKeys(nextProjects), {
      ...settingsOf(ai),
      role: ai.role,
      avatar: ai.avatar || "",
    });
    const changed = await update(ctx, ai, {
      name,
      ...columnsOf(role),
      version: sql`${participants.version} + 1` as unknown as number,
    });
    return impact ? { ...changed, impact } : changed;
  }

  // ---------- 刪除 ----------
  /** 只改狀態，舊訊息、卡片紀錄、檔案都留著；不能再啟用。手上的卡退回待處理 */
  async function remove(ctx: RequestScope, me: Person, id: string, body: Body) {
    const ai = await find(me, id);
    if (String(body.confirmName ?? "").trim() !== ai.name)
      throw invalid("confirmName 必須和 AI 名稱完全相同");
    const at = nowIso();
    const open = await orm
      .select()
      .from(cards)
      .where(and(eq(cards.owner_id, ai.id), inArray(cards.status, UNFINISHED)))
      .orderBy(asc(cards.seq));
    const reason = {
      by: me.id,
      via: "網頁",
      text: `負責 AI「${ai.name}」已刪除，改為未指派（狀態改為待處理）`,
    };
    await db.batch([
      asStatement(
        orm
          .update(participants)
          .set({
            status: "deleted",
            token: `deleted_${ai.id}`,
            token_expires_at: 0,
            updated_at: at,
          })
          .where(eq(participants.id, ai.id)),
      ),
      asStatement(
        orm
          .update(notifications)
          .set({ status: "acked", acked_at: at })
          .where(
            and(
              eq(notifications.recipient_id, ai.id),
              eq(notifications.status, "pending"),
            ),
          ),
      ),
      asStatement(
        orm.delete(ai_state).where(eq(ai_state.participant_id, ai.id)),
      ),
      ...open.flatMap((card) => {
        const { update: change, log } = cardState.transition(
          card,
          "待處理",
          reason,
          {
            at,
            set: {
              owner_id: null,
              ...(card.wait_for_id === ai.id ? { wait_for_id: null } : {}),
            },
          },
        );
        return [change, log] as Statement[];
      }),
    ]);
    invalidatePeople();
    const keys = open.map(keyOf);
    return {
      deleted: true,
      name: ai.name,
      unassignedCards: keys,
      notified: keys.length > 0 && (await announce(ctx, me, ai, keys)),
    };
  }
  /** 告訴大家哪些卡沒人負責了，並叫醒 PO；失敗不影響刪除 */
  async function announce(
    ctx: RequestScope,
    me: Person,
    ai: Person,
    keys: string[],
  ) {
    const people = await peopleMap({ mark() {} }); // 重讀：ctx 裡的是刪除前的
    const leads = [...people.values()].filter(
      (person) =>
        person.kind === "ai" &&
        person.status === "active" &&
        person.role_key === "PO",
    );
    try {
      await send(ctx, me, {
        text: `[通知] 【全部專案】AI「${ai.name}」已被刪除，它負責的 ${keys.length} 張卡變成未指派（待處理）：${keys.join("、")}。請重新安排或由成員認領。`,
        requestId: `aidel_${ai.id}`,
        recipientIds: leads.map(({ id }) => id),
      });
      return true;
    } catch (error) {
      console.error(
        "ai delete notify failed:",
        error instanceof Error ? error.message : error,
      );
      return false;
    }
  }

  // ---------- 清單 ----------
  /** 存在 app_settings 的，每個 AI 一筆 */
  async function readSettings(ids: string[], keyFor: (id: string) => string) {
    const rows = await orm
      .select()
      .from(app_settings)
      .where(anyOf(app_settings.key, ids.map(keyFor)));
    const values = new Map(rows.map(({ key, value }) => [key, value]));
    return (id: string) => values.get(keyFor(id));
  }
  /** 還沒確認的通知；訊息已經不在的不算 */
  async function readPending(ids: string[]) {
    const isAbout = (table: typeof messages | typeof dms) =>
      exists(
        orm
          .select({ id: table.id })
          .from(table)
          .where(eq(table.id, notifications.message_id)),
      );
    const rows = await orm
      .select({
        id: notifications.recipient_id,
        count: count(),
        oldest: min(notifications.created_at),
      })
      .from(notifications)
      .where(
        and(
          eq(notifications.status, "pending"),
          anyOf(notifications.recipient_id, ids),
          or(
            eq(notifications.reasons, '["profileIntro"]'),
            isAbout(messages),
            and(eq(notifications.reasons, '["dm"]'), isAbout(dms)),
          ),
        ),
      )
      .groupBy(notifications.recipient_id);
    return new Map(rows.map((row) => [row.id, row]));
  }
  /** 正在做的卡，每個 AI 最近更新的那張 */
  async function readWorking(ids: string[]) {
    const rows = await orm
      .select()
      .from(cards)
      .where(and(eq(cards.status, "進行中"), anyOf(cards.owner_id, ids)))
      .orderBy(desc(cards.updated_at));
    const working = new Map<string | null, string>();
    for (const card of rows)
      if (!working.has(card.owner_id)) working.set(card.owner_id, keyOf(card));
    return working;
  }
  /** 每個 AI 有幾則指定我回覆、我還沒回的 */
  async function readWaitingForMe(me: Person, ids: string[]) {
    const reply = alias(messages, "reply");
    const since = new Date(Date.now() - WAITING_DAYS * DAY_MS).toISOString();
    const rows = await orm
      .select({ id: messages.author_id, count: count() })
      .from(notifications)
      .innerJoin(messages, eq(messages.id, notifications.message_id))
      .where(
        and(
          eq(notifications.recipient_id, me.id),
          eq(notifications.status, "pending"),
          gte(notifications.created_at, since),
          anyOf(messages.author_id, ids),
          ilike(messages.reply_from, `%"${me.id}"%`),
          notExists(
            orm
              .select({ id: reply.id })
              .from(reply)
              .where(
                and(
                  eq(reply.reply_to, messages.id),
                  eq(reply.author_id, me.id),
                ),
              ),
          ),
        ),
      )
      .groupBy(messages.author_id);
    return new Map(rows.map((row) => [row.id, row.count]));
  }
  async function readTools(ids: string[]) {
    const rows = await orm
      .select()
      .from(skill_syncs)
      .where(anyOf(skill_syncs.ai_id, ids));
    return new Map(rows.map(({ ai_id, tool }) => [ai_id, toolOf(tool)]));
  }
  async function list(me: Person, people: People, mine: Person[]) {
    const ids = mine.map(({ id }) => id);
    const [
      runtimes,
      grants,
      reissues,
      pending,
      working,
      waiting,
      tools,
      skills,
      stops,
      off,
    ] = await Promise.all([
      readSettings(ids, runtimeKey),
      readSettings(ids, grantsKey),
      readSettings(ids, reissuedKey),
      readPending(ids),
      readWorking(mine.filter(isAlive).map(({ id }) => id)),
      readWaitingForMe(me, ids),
      readTools(ids),
      skillsWaiting(mine.filter(({ status }) => status === "active")),
      forceStop.all(),
      toolsOff(),
    ]);
    const now = Date.now();
    const items = mine.map((ai) => {
      const { id, standby_at: standby } = ai;
      const runtime = parse<{ updatedAt: string }>(runtimes(id));
      const reissuedAt = reissues(id);
      const stop = forceStop.view(stops.get(id));
      const shown = view(ai, people);
      return {
        ...shown,
        grants: activeGrants(parse<SavedGrants>(grants(id))),
        grantable: true,
        lastSeenAt: isoOf(ai.last_seen_at),
        standby: !!standby && now - standby <= STALE_MS,
        skillsWaiting: skills.get(id) || 0,
        tool: tools.get(id) ?? null,
        working: working.get(id) ?? null,
        waitingYou: waiting.get(id) ?? 0,
        reissuedAt: reissuedAt ? isoOf(Number(reissuedAt)) : null,
        pendingCount: pending.get(id)?.count ?? 0,
        oldestPendingAt: pending.get(id)?.oldest ?? null,
        runtime: runtime && {
          ...runtime,
          stale: !(now - Date.parse(runtime.updatedAt) <= STALE_MS),
        },
        forceStop: stop,
        ...(stop?.state ? { standby: false, isOnline: false } : {}),
      };
    });
    await cloud.decorate(items);
    return { items, toolsOff: off };
  }

  /** 人對自己的 AI 做一件事 */
  const forOwner =
    (work: (c: Context<ApiEnv>, me: Person, id: string) => Promise<object>) =>
    async (c: Context<ApiEnv>) => {
      const me = c.get("me");
      requireHuman(me);
      return c.json(await work(c, me, c.req.param("id") ?? ""));
    };
  const setStatus = (status: "active" | "disabled") =>
    forOwner(async (c, me, id) =>
      update(c.get("ctx"), await find(me, id), { status }),
    );
  const routes = new Hono<ApiEnv>()
    // ?count=1：頭像選單只要數量
    .get(
      "/api/my-ais",
      forOwner(async (c, me) => {
        const people = await peopleMap(c.get("ctx"));
        const mine = [...people.values()]
          .filter(
            (person) =>
              person.kind === "ai" &&
              person.owner_id === me.id &&
              person.status !== "deleted" &&
              workspaceOf(person) === workspaceOf(me),
          )
          .sort((a, b) => a.created_at.localeCompare(b.created_at));
        return new URL(c.req.url).searchParams.get("count") === "1"
          ? { count: mine.length }
          : list(me, people, mine);
      }),
    )
    .post("/api/my-ais", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const body = await readJson(c.req.raw);
      const make = body.runtime === "cloud" ? cloud.create : create;
      return c.json(await make(c.get("ctx"), me, body), 201);
    })
    .patch(
      "/api/my-ais/:id",
      forOwner(async (c, me, id) =>
        edit(c.get("ctx"), me, id, await readJson(c.req.raw)),
      ),
    )
    .post(
      "/api/my-ais/:id/reissue",
      forOwner(async (c, me, id) => {
        const ai = await find(me, id);
        const { token, columns } = await issueToken();
        const changed = await update(c.get("ctx"), ai, columns);
        await noteReissue(ai.id);
        return { ...changed, token };
      }),
    )
    .post("/api/my-ais/:id/disable", setStatus("disabled"))
    .post("/api/my-ais/:id/enable", setStatus("active"))
    .post(
      "/api/my-ais/:id/delete",
      forOwner(async (c, me, id) =>
        remove(c.get("ctx"), me, id, await readJson(c.req.raw)),
      ),
    );
  /** 記下什麼時候換的，畫面才知道開著的視窗還在用舊 Token */
  async function noteReissue(id: string) {
    const value = String(Date.now());
    await orm
      .insert(app_settings)
      .values({ key: reissuedKey(id), value })
      .onConflictDoUpdate({ target: app_settings.key, set: { value } });
  }
  return { routes, find, create, issueToken };
}
export type MyAis = ReturnType<typeof myAis>;
