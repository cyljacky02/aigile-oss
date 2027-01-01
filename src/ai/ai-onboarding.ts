// 把 AI 接上來：給人複製的接入說明，和 AI 自己讀的一次性連結。
// 資料庫只存 Token 的雜湊，說明裡要寫原文，所以每次產生都換一組新的，舊的立刻失效
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { ApiError, type ApiEnv, type Person, type ReadJson } from "../api.ts";
import type { Orm } from "../db/client.ts";
import { app_settings, participants } from "../db/schema.ts";
import type { MyAis } from "./my-ais.ts";
import type { ConvoMode } from "./onboarding-text.ts";

const LINK_TTL_MS = 15 * 60_000;
const SHELLS = ["powershell", "cmd", "bash"];
/** 不用登入：AI 拿一次性連結來讀，還沒有 Token */
export const OPEN_SETUP_ROUTES = ["GET /api/setup/:key"];

interface Choices {
  /** 主人同意 AI 自動待命 */
  consent: boolean;
  /** 對話接續方式；null 用預設 */
  convo: ConvoMode | null;
  tool: string | null;
}
/** 存在 app_settings 的 olink:<AI>，只存密碼的雜湊 */
interface Link extends Choices {
  h: string;
  exp: number;
  /** 網頁「複製一行啟動」產生的 */
  start: boolean;
}
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  requireHuman(me: Person): void;
  newToken(): string;
  tokenKey(token: string): Promise<string>;
  sha256(text: string): Promise<string>;
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  invalidatePeople(): void;
  ais: Pick<MyAis, "find" | "issueToken">;
  toolOf(value: unknown): string | null;
  convoOf(value: unknown): ConvoMode | null;
  /** 管理員關掉的工具就丟錯 */
  assertToolOn(tool: unknown): Promise<void>;
  /** 工具被關掉時是它的名稱；沒關是 null */
  closedTool(tool: string | null): Promise<string | null>;
  /** AI 在電腦上的資料夾名 */
  folderOf(ai: Person): string;
  /** 貼到終端機就能啟動的一行；這個工具沒有是 null */
  startLineFor(
    base: string,
    ai: Person,
    link: string,
    tool: string | null,
    shell: string,
  ): Promise<string | null>;
  instructionsFor(
    base: string,
    ai: Person,
    options: Choices & { token: string; oneLine?: boolean },
  ): Promise<string>;
}

const plainText = (status: 200 | 403 | 410, text: string) =>
  new Response(text, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...(status === 200 ? { "X-Robots-Tag": "noindex" } : {}),
    },
  });
const expired = () =>
  plainText(
    410,
    "這個接入連結已失效（15 分鐘內、只能讀一次）。請告訴所屬人類，請他在網頁「我的 AI」重按「複製接入文字」。",
  );

export function aiOnboarding({
  orm,
  readJson,
  nowIso,
  requireHuman,
  newToken,
  tokenKey,
  sha256,
  getJson,
  setJson,
  invalidatePeople,
  ais,
  toolOf,
  convoOf,
  assertToolOn,
  closedTool,
  folderOf,
  startLineFor,
  instructionsFor,
}: Deps) {
  function assertActive({ status }: Person) {
    if (status !== "active")
      throw new ApiError(409, "AI_DISABLED", "這個 AI 已停用，先重新啟用。");
  }
  async function rotate(ai: Person) {
    const { token, columns } = await ais.issueToken();
    await orm
      .update(participants)
      .set({ ...columns, updated_at: nowIso() })
      .where(eq(participants.id, ai.id));
    invalidatePeople();
    return { ai: { ...ai, ...columns }, token };
  }
  /** 剛重發過、手上有新 Token 的可以帶來，就不會再換一次 */
  async function reuse(ai: Person, token: unknown) {
    if (typeof token !== "string" || (await tokenKey(token)) !== ai.token)
      throw new ApiError(
        400,
        "TOKEN_MISMATCH",
        "token 不是這個 AI 現在的 Token（可能已經重發過）",
      );
    if ((ai.token_expires_at ?? 0) < Date.now())
      throw new ApiError(
        409,
        "TOKEN_EXPIRED",
        "Token 已過期，請先按「重發 Token」。",
      );
    return { ai, token };
  }
  async function instructions(
    base: string,
    me: Person,
    id: string,
    choices: Choices,
    given?: unknown,
  ) {
    const found = await ais.find(me, id);
    await assertToolOn(choices.tool);
    assertActive(found);
    const rotated = given === undefined;
    const { ai, token } = rotated
      ? await rotate(found)
      : await reuse(found, given);
    return {
      text: await instructionsFor(base, ai, { ...choices, token }),
      token,
      expiresAt: new Date(ai.token_expires_at ?? 0).toISOString(),
      rotated,
    };
  }
  const linkKey = (id: string) => `olink:${id}`;

  const routes = new Hono<ApiEnv>()
    .get("/api/my-ais/:id/onboarding", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const query = new URL(c.req.url).searchParams;
      return c.json(
        await instructions(c.env.base, me, c.req.param("id"), {
          consent: ["1", "true"].includes(query.get("autoStandby") ?? ""),
          convo: convoOf(query.get("convo")),
          tool: toolOf(query.get("tool")),
        }),
      );
    })
    .post("/api/my-ais/:id/onboarding", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const body: Record<string, unknown> = await readJson(c.req.raw).catch(
        () => ({}),
      );
      return c.json(
        await instructions(
          c.env.base,
          me,
          c.req.param("id"),
          {
            consent: body.autoStandby === true,
            convo: convoOf(body.convo),
            tool: toolOf(body.tool),
          },
          body.token,
        ),
      );
    })
    // 重產就讓舊的失效。Token 過期也可以，AI 讀的時候會拿到新的
    .post("/api/my-ais/:id/onboarding-link", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const ai = await ais.find(me, c.req.param("id"));
      assertActive(ai);
      const body: Record<string, unknown> = await readJson(c.req.raw).catch(
        () => ({}),
      );
      await assertToolOn(body.tool);
      const secret = newToken();
      const tool = toolOf(body.tool);
      const link: Link = {
        h: await sha256(secret),
        exp: Date.now() + LINK_TTL_MS,
        consent: body.autoStandby === true,
        convo: convoOf(body.convo),
        tool,
        start: body.start === true,
      };
      await setJson(linkKey(ai.id), link);
      const { base } = c.env;
      const url = `${base}/api/setup/${ai.id}.${secret}`;
      const isWindows = /windows/i.test(
        c.req.raw.headers.get("user-agent") || "",
      );
      const shell =
        SHELLS.find((name) => name === body.shell) ??
        (isWindows ? "powershell" : "bash");
      const startLine = await startLineFor(base, ai, url, tool, shell);
      return c.json({
        url,
        expiresAt: new Date(link.exp).toISOString(),
        agent: folderOf(ai),
        ...(startLine ? { startLine } : {}),
      });
    })
    // 讀的這一刻才發新 Token
    .get("/api/setup/:key", async (c) => {
      const [id, secret] = c.req.param("key").split(".");
      if (!secret || !/^p_[A-Za-z0-9]+$/.test(id)) return expired();
      const link = (await getJson(linkKey(id))) as Link | null;
      if (!link || link.h !== (await sha256(secret)) || Date.now() > link.exp)
        return expired();
      // 只能讀一次：同時兩個請求，刪得掉的那個才給
      const taken = await orm
        .delete(app_settings)
        .where(
          and(
            eq(app_settings.key, linkKey(id)),
            eq(app_settings.value, JSON.stringify(link)),
          ),
        )
        .returning({ key: app_settings.key });
      const [found] = taken.length
        ? await orm.select().from(participants).where(eq(participants.id, id))
        : [];
      if (found?.kind !== "ai" || found.status !== "active") return expired();
      const tool = toolOf(link.tool);
      const closed = await closedTool(tool); // 連結產生之後才被關掉
      if (closed)
        return plainText(
          403,
          `${closed} 已被管理員關閉。請告訴所屬人類，請他在網頁「我的 AI」改選其他工具再複製。`,
        );
      const { ai, token } = await rotate(found as Person);
      return plainText(
        200,
        await instructionsFor(c.env.base, ai, {
          consent: !!link.consent,
          convo: link.convo,
          tool,
          token,
          oneLine: !!link.start,
        }),
      );
    });
  return { routes };
}
