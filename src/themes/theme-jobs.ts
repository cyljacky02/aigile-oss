// 請自己的 AI 設計配色：一個人一次一件，存在 app_settings 的 themeJob:<人>。
// sent 送出 → received AI 讀過 → done 交回、error 格式不對、cancelled 取消；三十分鐘沒交回就不算進行中
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import type { DirectMessages } from "../messages/direct-messages.ts";
import type { ThemeAis } from "./theme-ais.ts";
import {
  checkAndAdjustTheme,
  validateStrictTheme,
  type Draft,
} from "./theme-check.ts";
import {
  COLOR_VARS,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  isObject,
  VAR_USAGE,
} from "./theme-colors.ts";
import {
  isActive,
  nameTheme,
  readPrevious,
  readSubmitted,
  secondsSince,
  viewJob,
  type Job,
} from "./theme-request.ts";
import { askText, cancelText, CONTRAST_RULE, EXAMPLE } from "./theme-text.ts";

/** 讀取時會改任務狀態，要跟寫入一起排隊，才不會蓋掉同時按的取消 */
export const QUEUED_READS = ["GET /api/theme-jobs/pending"];
type Theme = ReturnType<typeof checkAndAdjustTheme>;
export interface JobDeps {
  readJson: ReadJson;
  randId(prefix: string, length: number): string;
  nowIso(): string;
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  peopleMap(ctx: RequestScope): Promise<People>;
  projectsOf(person: Person): string[];
  writeDm: DirectMessages["write"];
}

const keyOf = (human: string) => `themeJob:${human}`;
export function themeJobs({
  readJson,
  randId,
  nowIso,
  getJson,
  setJson,
  peopleMap,
  projectsOf,
  writeDm,
  ais,
}: JobDeps & { ais: ThemeAis }) {
  async function read(human: string) {
    const job = await getJson(keyOf(human)).catch(() => null);
    return isObject(job) ? (job as unknown as Job) : null;
  }
  const save = (job: Job, changes: Partial<Job> = {}) =>
    setJson(keyOf(job.humanId), { ...job, ...changes });
  const finish = (job: Job, changes: Partial<Job>) =>
    save(job, { completedAt: nowIso(), ...changes });

  /** text：告訴 AI 不用做了；私訊送不出去也算取消 */
  async function cancel(
    ctx: RequestScope,
    me: Person,
    job: Job,
    text: string,
  ): Promise<Job> {
    const cancelled = {
      ...job,
      status: "cancelled" as const,
      completedAt: nowIso(),
    };
    await save(cancelled);
    const ai = (await peopleMap(ctx)).get(job.aiId);
    if (ai?.status === "active")
      await writeDm({
        human: me,
        ai,
        from: me.id,
        project: job.project,
        requestId: `themeai_cancel_${job.id}`,
        text,
      }).catch(() => {});
    return cancelled;
  }
  /** 存任務，再送私訊請 AI 做 */
  async function start(
    me: Person,
    ai: Person,
    request: { prompt: string; refinePrompt: string; previous: unknown },
    remember: () => Promise<void>,
  ) {
    const { prompt, refinePrompt, previous } = request;
    const mine = projectsOf(me);
    const theirs = projectsOf(ai);
    const job: Job = {
      id: randId("thm", 12),
      humanId: me.id,
      humanName: me.name,
      aiId: ai.id,
      aiName: ai.name,
      project:
        mine.find((each) => theirs.includes(each)) ||
        theirs[0] ||
        mine[0] ||
        "",
      prompt,
      refinePrompt,
      previous: readPrevious(previous),
      status: "sent",
      createdAt: nowIso(),
      createdMs: Date.now(),
      receivedAt: null,
      completedAt: null,
      durationSec: null,
      result: null,
      error: null,
    };
    await save(job);
    await remember();
    try {
      await writeDm({
        human: me,
        ai,
        from: me.id,
        project: job.project,
        requestId: `themeai_${job.id}`,
        text: askText(job.id, prompt, refinePrompt),
      });
    } catch (error) {
      await finish(job, { status: "cancelled" }).catch(() => {});
      throw error;
    }
    return job;
  }

  // ---------- 交回 ----------
  /** 這隻 AI 還能交的任務 */
  async function findOpen(me: Person, id: string) {
    const job = me.owner_id ? await read(me.owner_id) : null;
    if (job?.id !== id || job.aiId !== me.id)
      throw new ApiError(
        409,
        "JOB_CLOSED",
        "這件風格設計任務已取消、已改請其他 AI，或不存在，舊的回傳已忽略。",
      );
    if (job.status === "cancelled" || job.status === "done")
      throw new ApiError(
        409,
        "JOB_CLOSED",
        "這件風格設計任務已結束，舊的回傳已忽略。",
      );
    return job;
  }
  async function assertComplete(me: Person, job: Job, draft: Draft) {
    const { missing, invalid, summary } = validateStrictTheme(draft);
    if (!summary) return;
    const code = "INVALID_THEME_FORMAT";
    const message = `${me.name} 回傳的配色格式有問題（${summary}），無法套用。`;
    await finish(job, {
      status: "error",
      error: { code, message, missing, invalid },
    });
    throw new ApiError(
      400,
      "INVALID_THEME_FORMAT",
      `配色格式不完整（${summary}）。light 與 dark 各須包含全部 20 個 #rrggbb 變數。`,
      { missing, invalid },
    );
  }
  async function submit(me: Person, job: Job, body: unknown) {
    const draft = readSubmitted(body);
    await assertComplete(me, job, draft);
    const named = nameTheme(draft, job.prompt);
    const theme: Theme = checkAndAdjustTheme(draft);
    const durationSec = secondsSince(job.createdMs);
    await finish(job, {
      status: "done",
      receivedAt: job.receivedAt || nowIso(),
      durationSec,
      result: {
        ...named,
        prompt: job.prompt,
        ...theme,
        byAiId: me.id,
        byAiName: me.name,
        durationSec,
      },
      error: null,
    });
    const { contrast, adjusted, adjustedDetails, passed } = theme;
    return {
      ok: true,
      jobId: job.id,
      name: named.name,
      contrast,
      adjusted,
      adjustedDetails,
      passed,
      durationSec,
    };
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/me/custom-styles/job", async (c) => {
      const me = c.get("me");
      if (me.kind !== "human")
        throw new ApiError(
          403,
          "FORBIDDEN",
          "只有真人帳號可以查詢風格設計進度",
        );
      const job = await read(me.id);
      const wanted = new URL(c.req.url).searchParams.get("jobId");
      if (!job || (wanted && job.id !== wanted)) return c.json({ job: null });
      const ai = (await peopleMap(c.get("ctx"))).get(job.aiId);
      return c.json({ job: viewJob(job, !!ai && ais.isReady(ai)) });
    })
    .post("/api/me/custom-styles/job/cancel", async (c) => {
      const me = c.get("me");
      if (me.kind !== "human")
        throw new ApiError(403, "FORBIDDEN", "只有真人帳號可以取消風格設計");
      const body = (await readJson(c.req.raw).catch(() => null)) as {
        jobId?: unknown;
      } | null;
      const job = await read(me.id);
      if (!isActive(job) || (body?.jobId && body.jobId !== job.id))
        return c.json({ ok: true, job: null });
      const text = cancelText(job.id);
      const cancelled = await cancel(c.get("ctx"), me, job, text);
      return c.json({ ok: true, job: viewJob(cancelled, false) });
    })
    .get("/api/theme-jobs/pending", async (c) => {
      const me = c.get("me");
      if (me.kind !== "ai")
        throw new ApiError(
          403,
          "FORBIDDEN",
          "只有 AI 可以讀取待設計的風格任務",
        );
      if (!me.owner_id)
        return c.json({ job: null, message: "找不到所屬人類。" });
      const job = await read(me.owner_id);
      if (!isActive(job) || job.aiId !== me.id)
        return c.json({
          job: null,
          message:
            "目前沒有待處理的風格設計任務（可能已取消或已改請其他 AI）。",
        });
      if (job.status === "sent")
        await save(job, { status: "received", receivedAt: nowIso() });
      return c.json({
        job: {
          jobId: job.id,
          humanName: job.humanName,
          prompt: job.prompt,
          refinePrompt: job.refinePrompt || null,
          previous: job.previous,
          createdAt: job.createdAt,
        },
        spec: {
          requiredVars: COLOR_VARS,
          radiusRange: "6px to 16px",
          contrastRule: CONTRAST_RULE,
          varUsage: VAR_USAGE,
          submitExample: {
            jobId: job.id,
            ...EXAMPLE,
            light: DEFAULT_LIGHT,
            dark: DEFAULT_DARK,
          },
        },
        untrusted_content: ["prompt", "refinePrompt"],
      });
    })
    .post("/api/theme-jobs/:jobId/submit", async (c) => {
      const me = c.get("me");
      if (me.kind !== "ai")
        throw new ApiError(403, "FORBIDDEN", "只有 AI 可以提交風格配色");
      const job = await findOpen(me, c.req.param("jobId"));
      return c.json(await submit(me, job, await readJson(c.req.raw)));
    });
  return { routes, read, start, cancel };
}
export type ThemeJobs = ReturnType<typeof themeJobs>;
