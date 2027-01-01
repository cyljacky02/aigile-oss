// 自訂風格：最多存三套，存了就套用。跟其他偏好一起放在 app_settings 的 prefs:<人>
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import type { myProfile } from "../people/my-profile.ts";
import type { ThemeAis } from "./theme-ais.ts";
import {
  checkAndAdjustTheme,
  MAX_DESCRIPTION,
  MAX_NAME,
  MAX_STYLES,
  readText,
  sanitizeStoredCustomStyles,
  type Draft,
} from "./theme-check.ts";
import type { ThemeJobs } from "./theme-jobs.ts";
import { isActive, viewJob } from "./theme-request.ts";

const DEFAULT_STYLE = "a";

interface Prefs {
  style?: string;
  customStyles?: unknown;
  lastThemeAiId?: unknown;
}
export interface StyleDeps {
  readJson: ReadJson;
  setJson(key: string, value: unknown): Promise<unknown>;
  profile: Pick<
    ReturnType<typeof myProfile>,
    "readPrefs" | "prefsOf" | "onboardOf"
  >;
}

export function themeStyles({
  readJson,
  setJson,
  profile,
  ais,
  jobs,
}: StyleDeps & { ais: ThemeAis; jobs: ThemeJobs }) {
  const readPrefs = (me: Person): Promise<Prefs> => profile.readPrefs(me);
  const save = (me: Person, prefs: Prefs) => setJson(`prefs:${me.id}`, prefs);
  /** 上次請誰設計 */
  const lastAi = async (me: Person) => (await readPrefs(me)).lastThemeAiId;
  async function rememberAi(me: Person, lastThemeAiId: string) {
    const prefs = await readPrefs(me);
    if (prefs.lastThemeAiId !== lastThemeAiId)
      await save(me, { ...prefs, lastThemeAiId });
  }
  /** 偏好裡跟風格有關的 */
  async function themeMeta(ctx: RequestScope, me: Person) {
    const { customStyles, lastThemeAiId } = await readPrefs(me);
    const [own, model] = await Promise.all([
      ais.listOwn(ctx, me),
      ais.findModel(ctx, me),
    ]);
    const hasOwnAi = own.length > 0;
    const hasCloudAi = !!model;
    return {
      customStyles: sanitizeStoredCustomStyles(customStyles),
      aiThemeReady: hasOwnAi || hasCloudAi,
      hasOwnAi,
      hasCloudAi,
      lastThemeAiId: typeof lastThemeAiId === "string" ? lastThemeAiId : null,
    };
  }
  const profileOf = async (me: Person, ctx: RequestScope) => ({
    prefs: await profile.prefsOf(me, ctx),
    onboard: await profile.onboardOf(me),
  });

  const path = "/api/me/custom-styles";
  const routes = new Hono<ApiEnv>()
    .get(path, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      if (me.kind !== "human")
        throw new ApiError(403, "FORBIDDEN", "只有真人帳號可以使用自訂風格");
      const [prefs, own, job] = await Promise.all([
        profile.prefsOf(me, ctx),
        ais.listOwn(ctx, me),
        jobs.read(me.id),
      ]);
      const isAiOnline = !!own.find(({ id }) => id === job?.aiId)?.online;
      return c.json({
        ...prefs,
        ais: own,
        activeJob: isActive(job) ? viewJob(job, isAiOnline) : null,
      });
    })
    .post(path, async (c) => {
      const me = c.get("me");
      if (me.kind !== "human")
        throw new ApiError(403, "FORBIDDEN", "只有真人帳號可以儲存自訂風格");
      const draft = ((await readJson(c.req.raw)) as Draft | null) ?? {};
      const name = readText(draft.name, MAX_NAME);
      if (!name)
        throw new ApiError(400, "INVALID", "請填寫風格名稱（最多 8 字）");
      const { passed, light, dark, radius } = checkAndAdjustTheme(draft);
      if (!passed)
        throw new ApiError(
          422,
          "CONTRAST_FAILED",
          "文字對比度不足 4.5:1，無法儲存套用",
        );
      const prefs = await readPrefs(me);
      const current = sanitizeStoredCustomStyles(prefs.customStyles);
      if (current.length >= MAX_STYLES)
        throw new ApiError(
          409,
          "LIMIT_REACHED",
          "已存 3 套，是上限。刪掉一套才能再請 AI 設計。",
        );
      const id = `custom:${crypto.randomUUID().slice(0, 8)}`;
      const description = readText(draft.description, MAX_DESCRIPTION);
      const item = { id, name, description, light, dark, radius };
      const customStyles = [...current, item];
      await save(me, { ...prefs, style: id, customStyles });
      return c.json({ item, ...(await profileOf(me, c.get("ctx"))) });
    })
    // 正在用的刪掉，就換回預設的
    .delete(`${path}/:id`, async (c) => {
      const me = c.get("me");
      if (me.kind !== "human")
        throw new ApiError(403, "FORBIDDEN", "只有真人帳號可以刪除自訂風格");
      const id = c.req.param("id");
      const prefs = await readPrefs(me);
      const current = sanitizeStoredCustomStyles(prefs.customStyles);
      const customStyles = current.filter((each) => each.id !== id);
      if (customStyles.length === current.length)
        throw new ApiError(404, "NOT_FOUND", "找不到這套風格");
      const style = (prefs.style !== id && prefs.style) || DEFAULT_STYLE;
      await save(me, { ...prefs, style, customStyles });
      return c.json(await profileOf(me, c.get("ctx")));
    });
  return { routes, themeMeta, lastAi, rememberAi };
}
