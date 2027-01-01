// 請 AI 設計介面配色：雲端模型馬上回；自己的 AI 要等它交回（theme-jobs.ts）。滿意的再存起來（theme-styles.ts）
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Person,
  type RequestScope,
} from "../api.ts";
import { ModelError } from "../cloud/model-client.ts";
import { themeAis, type AiDeps } from "./theme-ais.ts";
import { checkAndAdjustTheme, type Draft } from "./theme-check.ts";
import { themeJobs, type JobDeps } from "./theme-jobs.ts";
import { isActive, nameTheme, secondsSince, viewJob } from "./theme-request.ts";
import { themeStyles, type StyleDeps } from "./theme-styles.ts";
import { extractJson, replaceText, SYSTEM_PROMPT } from "./theme-text.ts";

/** 畫面選「雲端 AI」時的代號 */
const CLOUD = "__cloud__";
const MAX_PROMPT = 200;
const MAX_PREVIOUS = 1500;
const MAX_ANSWER = 1400;

interface Wish {
  prompt: string;
  refinePrompt: string;
  /** 要修改的上一版 */
  previous: unknown;
}
type Model = NonNullable<
  Awaited<ReturnType<ReturnType<typeof themeAis>["findModel"]>>
>;

/** 給雲端模型的問題 */
function questionOf({ prompt, refinePrompt, previous }: Wish) {
  if (!refinePrompt) return `風格描述：${prompt}`;
  const { name, light, dark, radius } = (previous || {}) as Draft;
  const last = JSON.stringify({ name, light, dark, radius });
  return [
    `原本風格描述：${prompt}`,
    ...(previous ? [`上一版結果：${last.slice(0, MAX_PREVIOUS)}`] : []),
    `請依這句調整：${refinePrompt}`,
  ].join("\n");
}

export function themeAi(deps: AiDeps & JobDeps & StyleDeps) {
  const { readJson, peopleMap, cloud } = deps;
  const ais = themeAis(deps);
  const jobs = themeJobs({ ...deps, ais });
  const styles = themeStyles({ ...deps, ais, jobs });

  async function askCloud(model: Model, wish: Wish) {
    const { project, connectionId } = model;
    const started = Date.now();
    const answer = await cloud
      .complete(project, {
        connectionId,
        model: model.model,
        system: SYSTEM_PROMPT,
        convo: [{ role: "user", text: questionOf(wish) }],
        maxOut: MAX_ANSWER,
      })
      .catch((error: unknown) => {
        if (!(error instanceof ModelError)) throw error;
        const { kind, message } = error;
        if (kind === "quota")
          throw new ApiError(429, "QUOTA_EXCEEDED", message);
        throw new ApiError(
          502,
          "MODEL_ERROR",
          `雲端 AI 無法產生風格：${message}`,
        );
      });
    const draft: Draft | null = extractJson(answer.text);
    if (!draft)
      throw new ApiError(
        502,
        "AI_PARSE_ERROR",
        "AI 回傳的配色格式無法解析，請再試一次",
      );
    return {
      mode: "cloud",
      ...nameTheme(draft, wish.prompt),
      prompt: wish.prompt,
      ...checkAndAdjustTheme(draft),
      byAiId: CLOUD,
      byAiName: "雲端 AI",
      durationSec: secondsSince(started),
    };
  }

  type Own = Awaited<ReturnType<typeof ais.listOwn>>;
  /** 沒指定就用上次那隻，再來是在線的 */
  async function choose(me: Person, own: Own, wanted: string) {
    if (!own.length)
      throw new ApiError(
        409,
        "NO_AI",
        "你還沒有接上任何 AI。到「我的 AI」接一隻就能用。",
      );
    const online = own.filter((ai) => ai.online);
    const last = wanted ? null : await styles.lastAi(me);
    const chosen = wanted
      ? own.find(({ id }) => id === wanted)
      : (online.find(({ id }) => id === last) ?? online.at(0) ?? own[0]);
    if (!chosen) throw new ApiError(400, "INVALID", "只能選自己名下的 AI");
    if (!chosen.online)
      throw new ApiError(
        409,
        "AI_OFFLINE",
        `${chosen.name} 目前不在線，請到「我的 AI」喚醒，或改選其他在線 AI。`,
      );
    return chosen.id;
  }
  /** 一次只能有一件；指名要換掉的（replaced）才取消 */
  async function clearCurrent(
    ctx: RequestScope,
    me: Person,
    own: Own,
    replaced: string,
  ) {
    const current = await jobs.read(me.id);
    if (!isActive(current)) return;
    if (replaced === current.id) {
      await jobs.cancel(ctx, me, current, replaceText(current.id));
      return;
    }
    const isAiOnline = !!own.find(({ id }) => id === current.aiId)?.online;
    throw new ApiError(
      409,
      "JOB_IN_PROGRESS",
      `已經有一件風格設計進行中（請 ${current.aiName}）`,
      { job: viewJob(current, isAiOnline) },
    );
  }

  const routes = new Hono<ApiEnv>().post(
    "/api/me/custom-styles/generate",
    async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      if (me.kind !== "human")
        throw new ApiError(403, "FORBIDDEN", "只有真人帳號可以請 AI 設計風格");
      const body = (await readJson(c.req.raw)) as Record<
        string,
        unknown
      > | null;
      const textOf = (key: string) => {
        const value = body?.[key];
        return typeof value === "string" ? value.trim() : "";
      };
      const prompt = textOf("prompt");
      const refinePrompt = textOf("refinePrompt");
      const wanted = textOf("aiId");
      if (!prompt || prompt.length > MAX_PROMPT)
        throw new ApiError(400, "INVALID", "請輸入 1 到 200 字的風格描述");
      if (refinePrompt.length > MAX_PROMPT)
        throw new ApiError(400, "INVALID", "補充修改描述最多 200 字");
      const wish = { prompt, refinePrompt, previous: body?.previous };

      const [own, model] = await Promise.all([
        ais.listOwn(ctx, me),
        ais.findModel(ctx, me),
      ]);
      const isAnyOnline = own.some(({ online }) => online);
      if (wanted === CLOUD || (!wanted && !isAnyOnline && model)) {
        if (!model)
          throw new ApiError(
            409,
            "NO_CLOUD_AI",
            "站台還沒設定雲端 AI，請改選自己名下的 AI。",
          );
        const made = await askCloud(model, wish);
        if (wanted) await styles.rememberAi(me, CLOUD);
        return c.json(made);
      }

      const chosen = await choose(me, own, wanted);
      await clearCurrent(ctx, me, own, textOf("replaceJobId"));
      const ai = (await peopleMap(ctx)).get(chosen);
      if (!ai) throw new ApiError(404, "NOT_FOUND", "找不到指定的 AI");
      const job = await jobs.start(me, ai, wish, () =>
        styles.rememberAi(me, ai.id),
      );
      return c.json({ mode: "ai", job: viewJob(job, true) });
    },
  );
  for (const part of [jobs.routes, styles.routes]) routes.route("/", part);
  return { routes, themeMeta: styles.themeMeta };
}
