// 雲端 AI 用自己的身分呼叫平台的 API，權限和流量限制都跟一般 AI 一樣。它的 Token 只有伺服器用，加密存著
import { eq } from "drizzle-orm";
import type { PlatformApi } from "./cloud-tools.ts";
import type { Orm } from "./db/client.ts";
import { cloud_agents, participants } from "./db/schema.ts";
import type { MasterKey } from "./master-key.ts";

export interface IdentityDeps {
  orm: Orm;
  newToken(): string;
  /** 存進資料庫的樣子 */
  tokenKey(token: string): Promise<string>;
  invalidatePeople(): void;
  /** core.js 處理一個請求 */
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
  async function tokenOf(ai: string) {
    const isIt = eq(cloud_agents.ai_id, ai);
    const [agent] = await orm
      .select({ token_enc: cloud_agents.token_enc })
      .from(cloud_agents)
      .where(isIt);
    if (agent?.token_enc) return secrets.decrypt(agent.token_enc);
    // 從備份還原的沒有 Token：重發一組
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
