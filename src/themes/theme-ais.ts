// 誰能幫忙設計配色：自己名下的 AI，或專案連好的雲端模型
import { asc, ne } from "drizzle-orm";
import { toolLabel } from "../ai/agent-tools.ts";
import type { People, Person, RequestScope } from "../api.ts";
import type { CloudAi } from "../cloud/cloud-ai.ts";
import { anyOf, type Orm } from "../db/client.ts";
import { cloud_agents, model_connections, skill_syncs } from "../db/schema.ts";
import { isOnline } from "../people/people.ts";

/** 待命的 AI 多久沒回報就不算在線 */
const STANDBY_MS = 20 * 60_000;

export interface AiDeps {
  orm: Orm;
  peopleMap(ctx: RequestScope): Promise<People>;
  /** 管理員是全部專案 */
  projectsOf(person: Person): string[];
  isAdmin(ctx: RequestScope, me: Person): Promise<boolean>;
  isNear(me: Person, project: string): boolean;
  /** 他在這個專案是不是唯讀 */
  roIn(me: Person, project: string): boolean;
  cloud: Pick<CloudAi, "usableModels" | "complete">;
}

export function themeAis({
  orm,
  peopleMap,
  projectsOf,
  isAdmin,
  isNear,
  roIn,
  cloud,
}: AiDeps) {
  /** 現在叫得動 */
  function isReady(ai: Person) {
    const { status, kind, token_expires_at, standby_at } = ai;
    const now = Date.now();
    if (status !== "active" || kind !== "ai") return false;
    if (token_expires_at && token_expires_at <= now) return false;
    return (
      isOnline(ai, now) || (!!standby_at && now - standby_at <= STANDBY_MS)
    );
  }
  /** 自己名下的，在線的、最近用過的在前面。雲端 AI 沒有交回配色的工具，不列 */
  async function listOwn(ctx: RequestScope, me: Person) {
    const mine = [...(await peopleMap(ctx)).values()].filter(
      ({ kind, owner_id, status }) =>
        kind === "ai" && owner_id === me.id && status === "active",
    );
    const inCloud = await orm
      .select({ id: cloud_agents.ai_id })
      .from(cloud_agents)
      .where(
        anyOf(
          cloud_agents.ai_id,
          mine.map(({ id }) => id),
        ),
      );
    const own = mine.filter(({ id }) => !inCloud.some((ai) => ai.id === id));
    const ids = own.map(({ id }) => id);
    const syncs = ids.length
      ? await orm
          .select({ id: skill_syncs.ai_id, tool: skill_syncs.tool })
          .from(skill_syncs)
          .where(anyOf(skill_syncs.ai_id, ids))
          .catch(() => [])
      : [];
    const tools = new Map(syncs.map(({ id, tool }) => [id, tool]));
    return own
      .map((ai) => {
        const tool = tools.get(ai.id) || null;
        return {
          id: ai.id,
          name: ai.name,
          role: ai.role || ai.role_key || "",
          tool,
          toolLabel: toolLabel(tool),
          shortCode: "", // 一直都是空的
          online: isReady(ai),
          lastSeenAt: Math.max(ai.last_seen_at, ai.standby_at ?? 0) || null,
        };
      })
      .sort(
        (a, b) =>
          Number(b.online) - Number(a.online) ||
          (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0) ||
          a.name.localeCompare(b.name, "zh-Hant"),
      );
  }
  /** 自己的專案裡第一個能用的模型；管理員再找同工作區的其他專案。唯讀的專案不能花錢 */
  async function findModel(ctx: RequestScope, me: Person) {
    const projects = [...projectsOf(me)];
    if (await isAdmin(ctx, me)) {
      const { project } = model_connections;
      const rows = await orm
        .selectDistinct({ project })
        .from(model_connections)
        .where(ne(project, ""))
        .orderBy(asc(project));
      projects.push(...rows.map((row) => row.project));
    }
    const usable = projects.filter(
      (project) => isNear(me, project) && !roIn(me, project),
    );
    for (const project of new Set(usable)) {
      const [model] = await cloud.usableModels(project);
      if (model) return { project, ...model };
    }
    return null;
  }
  return { isReady, listOwn, findModel };
}
export type ThemeAis = ReturnType<typeof themeAis>;
