// 雲端 AI 用自己的身分呼叫平台的 API，權限和流量限制都跟一般 AI 一樣。它的 Token 只有伺服器用，加密存著
import { eq } from "drizzle-orm";
import type { PlatformApi } from "../mcp/mcp-tool.ts";
import type { Orm } from "../db/client.ts";
import { cloud_agents, participants } from "../db/schema.ts";
import type { MasterKey } from "./master-key.ts";
import { ModelError } from "./model-client.ts";

export interface IdentityDeps {
  orm: Orm;
  newToken(): string;
  /** 存進資料庫的樣子 */
  tokenKey(token: string): Promise<string>;
  invalidatePeople(): void;
  /** core.ts 處理一個請求 */
  inner(req: Request, base: string): Promise<Response>;
  /** 排程叫的沒有請求，用設定的網址 */
  publicBase?: string;
}

export function cloudIdentity({
  orm,
  newToken,
  tokenKey,
  invalidatePeople,
  inner,
  publicBase,
  secrets,
}: IdentityDeps & { secrets: MasterKey }) {
  /** 不會過期 */
  async function saveToken(ai: string, token: string) {
    await orm
      .update(participants)
      .set({ token: await tokenKey(token), token_expires_at: 0 })
      .where(eq(participants.id, ai));
  }
  /** 存著的 Token 還能不能用；解不開（換過主密鑰）也算不能用 */
  async function keptToken(ai: string) {
    const [saved] = await orm
      .select({
        token_enc: cloud_agents.token_enc,
        token: participants.token,
        expiresAt: participants.token_expires_at,
      })
      .from(cloud_agents)
      .innerJoin(participants, eq(participants.id, cloud_agents.ai_id))
      .where(eq(cloud_agents.ai_id, ai));
    if (!saved?.token_enc || saved.expiresAt) return null;
    const token = await secrets.decrypt(saved.token_enc).catch((error) => {
      if (error instanceof ModelError && error.kind === "key") return null;
      throw error;
    });
    if (!token) return null;
    return [token, await tokenKey(token)].includes(saved.token) ? token : null;
  }
  async function tokenOf(ai: string) {
    const kept = await keptToken(ai);
    if (kept) return kept;
    // 從備份還原、主人按過重發、停用過、設過期限的：只有伺服器在用，自己換一組就好
    const isIt = eq(cloud_agents.ai_id, ai);
    const token = newToken();
    await saveToken(ai, token);
    const token_enc = await secrets.encrypt(token);
    await orm.update(cloud_agents).set({ token_enc }).where(isIt);
    invalidatePeople();
    return token;
  }
  function apiFor(ai: { id: string }, base?: string): PlatformApi {
    const site = base || publicBase || "http://localhost";
    let token: string | undefined;
    return async (method, path, body) => {
      token ??= await tokenOf(ai.id);
      const request = new Request(site + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Aigile-Source": "cloud",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const reply = await inner(request, site);
      return {
        status: reply.status,
        body: await reply.json().catch(() => null),
      };
    };
  }
  return { saveToken, apiFor };
}
export type CloudIdentity = ReturnType<typeof cloudIdentity>;
