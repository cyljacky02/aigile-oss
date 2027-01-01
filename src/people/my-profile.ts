// 自己：GET /api/me、改名稱和頭像文字、偏好（風格）、新手上路
import { and, eq, exists, gt, ilike } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import {
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import type { Orm } from "../db/client.ts";
import {
  app_settings,
  messages,
  notifications,
  participants,
} from "../db/schema.ts";
import { isBrief, slimMe } from "../mcp/slim.ts";
import { sanitizeStoredCustomStyles } from "../themes/theme-check.ts";

/** a 清爽、b 深色側欄、c 溫暖柔和 */
const STYLES = ["a", "b", "c"];
const FLAGS = ["dismissed", "collapsed"] as const;

type CustomStyle = { id: string };
interface Onboarding {
  /** 讀完說明第 2 章 */
  walkedAt?: string;
  /** 按了「不用了」 */
  dismissed?: boolean;
  /** 收成一行 */
  collapsed?: boolean;
  /** 三項都做完 */
  doneAt?: string;
}
/** 存在 app_settings 的 prefs:<人>，換裝置一樣 */
interface Prefs {
  style?: string;
  customStyles?: unknown;
  onboard?: Onboarding;
}
interface ThemeMeta {
  customStyles: CustomStyle[];
  aiThemeReady: boolean;
  hasOwnAi: boolean;
  hasCloudAi: boolean;
  lastThemeAiId: string | null;
}
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  /** 讀取時順便寫入，要排進寫入的隊伍 */
  inTransaction<Result>(work: () => Promise<Result>): Promise<Result>;
  requireHuman(me: Person): void;
  peopleMap(ctx: RequestScope): Promise<People>;
  invalidatePeople(): void;
  /** 公開的成員資料 */
  identity(person: Person, people: People): object;
  readAvatarText(value: unknown): string;
  validateName(name: unknown): string;
  /** 名稱在他的專案裡沒人用；管理員和跨專案的人看全部專案 */
  assertNameFree(me: Person, name: string): Promise<void>;
  /** AI 產生風格：有沒有可用的 AI、存過的風格 */
  themeMeta(ctx: RequestScope, me: Person): Promise<ThemeMeta>;
  /** GET /api/me 其餘的欄位，人和 AI 不同 */
  detailsOf(
    ctx: RequestScope,
    me: Viewer,
    people: People,
  ): Promise<{ shared: object; own: object }>;
}

const prefsKey = (id: string) => `prefs:${id}`;
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function readOnboard(given: unknown) {
  if (!isObject(given))
    throw invalid('onboard 需為物件，例如 { "walked": true }');
  for (const key of Object.keys(given))
    if (!["walked", ...FLAGS].includes(key))
      throw invalid(
        `onboard 不認得欄位 ${key}；只收 walked、dismissed、collapsed`,
      );
  if (given.walked !== undefined && given.walked !== true)
    throw invalid("onboard.walked 只能是 true（讀完說明第 2 章）");
  for (const key of FLAGS)
    if (given[key] !== undefined && typeof given[key] !== "boolean")
      throw invalid(`onboard.${key} 需為 true 或 false`);
  return given as { walked?: true; dismissed?: boolean; collapsed?: boolean };
}

export function myProfile({
  orm,
  readJson,
  nowIso,
  getJson,
  setJson,
  inTransaction,
  requireHuman,
  peopleMap,
  invalidatePeople,
  identity,
  readAvatarText,
  validateName,
  assertNameFree,
  themeMeta,
  detailsOf,
}: Deps) {
  // ---------- 偏好 ----------
  async function readPrefs({ id }: Pick<Person, "id">): Promise<Prefs> {
    const saved = await getJson(prefsKey(id));
    return isObject(saved) ? saved : {};
  }
  const stylesOf = (prefs: Prefs): CustomStyle[] =>
    sanitizeStoredCustomStyles(prefs.customStyles);
  async function prefsOf(me: Person, ctx: RequestScope) {
    const { style } = await readPrefs(me);
    const { customStyles, ...theme } = await themeMeta(ctx, me);
    const known = [...STYLES, ...customStyles.map(({ id }) => id)];
    return {
      style: style !== undefined && known.includes(style) ? style : "a",
      customStyles,
      ...theme,
    };
  }

  // ---------- 新手上路 ----------
  /** 名下有 AI 簽到過 */
  async function hasActiveAi(me: Person) {
    const [found] = await orm
      .select({ id: participants.id })
      .from(participants)
      .where(
        and(
          eq(participants.owner_id, me.id),
          eq(participants.kind, "ai"),
          gt(participants.last_seen_at, 0),
        ),
      )
      .limit(1);
    return !!found;
  }
  /** 回過一則指定他回覆的訊息；按「不用回」不算。從他的通知找，不掃整張訊息表 */
  async function hasAnswered(me: Person) {
    const answer = alias(messages, "answer");
    const [found] = await orm
      .select({ id: messages.id })
      .from(notifications)
      .innerJoin(messages, eq(messages.id, notifications.message_id))
      .where(
        and(
          eq(notifications.recipient_id, me.id),
          ilike(messages.reply_from, `%"${me.id}"%`),
          exists(
            orm
              .select({ id: answer.id })
              .from(answer)
              .where(
                and(
                  eq(answer.reply_to, messages.id),
                  eq(answer.author_id, me.id),
                ),
              ),
          ),
        ),
      )
      .limit(1);
    return !!found;
  }
  /** 三項照實際狀態打勾。做完或按了「不用了」就不再查 */
  async function onboardOf(me: Person) {
    if (me.kind !== "human") return { show: false };
    const { onboard = {} } = await readPrefs(me);
    const { dismissed, doneAt, walkedAt } = onboard;
    if (dismissed) return { show: false, collapsed: !!onboard.collapsed };
    const collapsed = onboard.collapsed ?? true;
    if (doneAt)
      return {
        show: false,
        collapsed,
        steps: { ai: true, walk: true, todo: true },
      };
    const [ai, todo] = await Promise.all([hasActiveAi(me), hasAnswered(me)]);
    const steps = { ai, walk: !!walkedAt, todo };
    const isDone = Object.values(steps).every(Boolean);
    if (isDone)
      await inTransaction(async () => {
        const now = await readPrefs(me);
        await setJson(prefsKey(me.id), {
          ...now,
          onboard: { ...now.onboard, doneAt: nowIso() },
        });
      });
    return { show: !isDone, collapsed, steps };
  }

  const routes = new Hono<ApiEnv>()
    // ?brief=1：流程只列名稱與版本
    .get("/api/me", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const people = await peopleMap(ctx);
      const { shared, own } = await detailsOf(ctx, me, people);
      const personal =
        me.kind === "human"
          ? { prefs: await prefsOf(me, ctx), onboard: await onboardOf(me) }
          : {};
      const all = { ...identity(me, people), ...shared, ...personal, ...own };
      return c.json(isBrief(new URL(c.req.url)) ? slimMe(all) : all);
    })
    .patch("/api/me", async (c) => {
      const me = c.get("me");
      const body = await readJson(c.req.raw);
      if (body.avatar === undefined && body.name === undefined)
        throw invalid("只能更新 name 或 avatar");
      const avatar =
        body.avatar === undefined
          ? me.avatar || ""
          : readAvatarText(body.avatar);
      const name = body.name === undefined ? me.name : validateName(body.name);
      if (body.name !== undefined) {
        requireHuman(me);
        await assertNameFree(me, name);
      }
      await orm
        .update(participants)
        .set({ name, avatar, updated_at: nowIso() })
        .where(eq(participants.id, me.id));
      invalidatePeople(); // 寫完才清，不然同時的讀取會把舊資料放回快取
      return c.json(
        identity({ ...me, name, avatar }, await peopleMap(c.get("ctx"))),
      );
    })
    // 風格和新手上路存在一起，改一個不洗掉另一個
    .put("/api/me/prefs", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const { style, onboard } = await readJson(c.req.raw);
      const saved = await readPrefs(me);
      if (style === undefined && onboard === undefined)
        throw invalid("要帶 style 或 onboard");
      const known = [...STYLES, ...stylesOf(saved).map(({ id }) => id)];
      if (style !== undefined && !known.includes(style as string))
        throw invalid(
          "style 需為 a（清爽）、b（深色側欄）、c（溫暖柔和）或已儲存的自訂風格",
        );
      const next = { ...saved };
      if (style !== undefined) next.style = style as string;
      if (onboard !== undefined) {
        const { walked, ...flags } = readOnboard(onboard);
        next.onboard = { ...saved.onboard, ...flags };
        if (walked) next.onboard.walkedAt ??= nowIso();
      }
      await setJson(prefsKey(me.id), next);
      return c.json({
        prefs: await prefsOf(me, c.get("ctx")),
        onboard: await onboardOf(me),
      });
    });
  return { routes, readPrefs, prefsOf, onboardOf };
}
/** 還沒做完第一次設定的站：管理員登入後會看到引導 */
export async function isSetupPending(orm: Orm) {
  const [row] = await orm
    .select({ value: app_settings.value })
    .from(app_settings)
    .where(eq(app_settings.key, "setup_wizard"));
  return row?.value === "pending";
}
