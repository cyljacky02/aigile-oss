// 這個站的基本資訊：登入頁要知道的狀態、AI 角色、意見回報、版本紀錄、流程圖，和即時通道的入口
import { and, gte, lt } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type People,
  type Person,
  type RequestScope,
  type Viewer,
} from "./api.ts";
import type { CardNumbers } from "./cards/card-numbers.ts";
import { failureOf, type Orm } from "./db/client.ts";
import { app_settings } from "./db/schema.ts";
import { mustChangeKey } from "./people/new-people.ts";
import { ROLES, SETTING_FIELDS } from "./access/roles.ts";
import { UPDATE_REPO } from "./update.ts";

/** 不用登入的 */
export const OPEN_SITE_ROUTES = [
  "GET /api/health",
  "GET /api/roles",
  "GET /api/feedback-config",
];
/** 這個版本能搭配的啟動器 */
export const LAUNCHER_VERSIONS = { min: "1.1.0", max: "1.4.9" };
const HISTORY_KEPT_MS = 5 * 60_000;
/** 更久以前的，網頁會自己整份重讀 */
const MAX_AGE_MS = 10 * 60_000;
const REPO =
  /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/(?!\.{1,2}$)[a-z\d_.-]{1,100}$/i;

/** scripts/releases.mjs 產生的。卡號是 commit 標題寫的 */
interface Release {
  cards?: string[];
  causes?: { fix: string }[];
  fixes?: { cause: string }[];
}
export interface Releases {
  items?: Release[];
  incidents?: { fix: string; cause: string }[];
}
interface Deps {
  orm: Orm;
  numbers: Pick<CardNumbers, "infosOf">;
  releases: Releases | null;
  flowsText: string;
  /** 沒設定是這個專案自己的程式庫 */
  feedbackRepo?: string;
  /** LIVE=0 時沒有 */
  live: {
    open(
      me: Person,
      options: { signal: AbortSignal },
    ): { response: Response; send(type: string): unknown } | { error: string };
  } | null;
  /** 這段時間裡有沒有他看得到的新訊息、改過的卡；回要推的種類 */
  changedSince(ctx: RequestScope, me: Viewer, at: string): Promise<string[]>;
  peopleMap(ctx: RequestScope): Promise<People>;
  adminOf(people: People): Person | null;
  hasDefaultAdmin: boolean;
  readJoinRules(): Promise<{ openJoin: boolean; roomCodeSet: boolean }>;
  loginMethods(): string[];
  directory: {
    enabled: boolean;
    autoAdmission: boolean;
    allowsHttp: boolean;
  };
  captcha: { on: boolean; siteKey: string; after: number };
  /** 部署有設定其他工作區才有 */
  workspaces: { selection: boolean; isActive(): Promise<boolean> } | null;
}

export function siteInfo({
  orm,
  numbers,
  releases,
  flowsText,
  feedbackRepo = UPDATE_REPO,
  live,
  changedSince,
  peopleMap,
  adminOf,
  hasDefaultAdmin,
  readJoinRules,
  loginMethods,
  directory,
  captcha,
  workspaces,
}: Deps) {
  async function isDefaultPasswordUsed() {
    const start = mustChangeKey("");
    const waiting = and(
      gte(app_settings.key, start),
      lt(app_settings.key, start.replace(":", ";")), // 「;」是「:」的下一個字
    );
    return (await orm.$count(app_settings, waiting)) > 0;
  }
  /** 不用登入就看得到，所以不能有任何人的名字 */
  async function health(ctx: RequestScope) {
    const admin = adminOf(await peopleMap(ctx));
    const { openJoin, roomCodeSet } = await readJoinRules();
    if (hasDefaultAdmin && !admin)
      throw new ApiError(503, "ADMIN_SETUP_FAILED", "無法初始化預設管理員");
    const isDefault = hasDefaultAdmin && (await isDefaultPasswordUsed());
    return {
      ok: true,
      launcherVersions: LAUNCHER_VERSIONS,
      roomCodeRequired: roomCodeSet,
      setup: !admin,
      openJoin,
      ...(isDefault ? { defaultCredentials: true } : {}),
      loginMethods: [
        ...loginMethods(),
        ...(directory.enabled ? ["directory"] : []),
      ],
      directorySignIn: directory.enabled,
      ...(directory.autoAdmission ? { directoryAutoJoin: true } : {}),
      ...(directory.allowsHttp ? { directoryAllowHttp: true } : {}),
      live: !!live,
      ...(workspaces
        ? {
            workspaceWrites: {
              selection: workspaces.selection,
              claimActivation: (await workspaces.isActive())
                ? "active"
                : "inactive",
            },
          }
        : {}),
      ...(captcha.on
        ? {
            turnstileSiteKey: captcha.siteKey,
            captchaAfterFails: captcha.after,
          }
        : {}),
    };
  }

  const repo = feedbackRepo.trim();
  const isOurs = repo.toLowerCase() === UPDATE_REPO.toLowerCase();
  const feedback = {
    repo: REPO.test(repo) ? repo : null,
    ...(isOurs ? { questions: "issues" } : {}), // 我們的程式庫沒開 Discussions
  };

  /** 卡片搬專案會換號，所以換好的只留五分鐘 */
  let kept: { at: number; view: object } | null = null;
  async function history({ items = [], incidents = [], ...rest }: Releases) {
    if (kept && Date.now() - kept.at < HISTORY_KEPT_MS) return kept.view;
    const written = [
      ...items.flatMap(({ cards = [], causes = [], fixes = [] }) => [
        ...cards,
        ...causes.map(({ fix }) => fix),
        ...fixes.map(({ cause }) => cause),
      ]),
      ...incidents.flatMap(({ fix, cause }) => [fix, cause]),
    ];
    const found = await numbers.infosOf(written);
    const now = (id: string) => found.get(id)?.cardId ?? id;
    /** 「UTF-8」這種看起來像卡號、其實不是的拿掉 */
    const isCard = (id: string) => found.has(id) || id.startsWith("C-");
    const view = {
      ...rest,
      incidents: incidents.map((incident) => ({
        ...incident,
        fix: now(incident.fix),
        cause: now(incident.cause),
      })),
      items: items.map((item) => ({
        ...item,
        cards: [...new Set((item.cards ?? []).filter(isCard).map(now))],
        causes: (item.causes ?? []).map((each) => ({
          ...each,
          fix: now(each.fix),
        })),
        fixes: (item.fixes ?? []).map((each) => ({
          ...each,
          cause: now(each.cause),
        })),
      })),
    };
    kept = { at: Date.now(), view };
    return view;
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/health", async (c) => c.json(await health(c.get("ctx"))))
    .get("/api/roles", (c) => c.json({ items: ROLES, fields: SETTING_FIELDS }))
    .get("/api/feedback-config", (c) => c.json(feedback))
    .get("/api/releases", async (c) => {
      if (!releases)
        throw new ApiError(
          404,
          "NOT_FOUND",
          "版本紀錄還沒產生（執行 npm run releases）",
        );
      return c.json(await history(releases));
    })
    .get(
      "/api/flows",
      () =>
        new Response(flowsText || "# 流程圖還沒放進來", {
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            "Cache-Control": "private, no-cache",
          },
        }),
    )
    // 一條長連線，有新東西就推一行，只有 ID
    .get("/api/live", (c) => {
      if (!live)
        throw new ApiError(
          404,
          "LIVE_DISABLED",
          "這個環境沒有內建即時通道，請用輪詢",
        );
      const me = c.get("me");
      const opened = live.open(me, { signal: c.req.raw.signal });
      if ("response" in opened) {
        // 網頁先讀資料、後接上這條，中間的更新沒有人推。X-Aigile-Age 是多久以前開始讀的（毫秒）；先接上再查，才不會又漏掉
        const age = Number(c.req.header("x-aigile-age"));
        if (age > 0)
          void changedSince(
            c.get("ctx"),
            me,
            new Date(Date.now() - Math.min(age, MAX_AGE_MS)).toISOString(),
          )
            .then((types) => types.forEach((type) => opened.send(type)))
            .catch((error: unknown) =>
              console.error("live catch-up failed:", failureOf(error)),
            );
        return opened.response;
      }
      throw new ApiError(
        503,
        "LIVE_FULL",
        "即時連線數已滿，先用輪詢，稍後再連",
      );
    });
  return { routes };
}
