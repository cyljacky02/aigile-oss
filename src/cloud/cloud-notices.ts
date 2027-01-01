// 雲端 AI 自己發的訊息，不是模型寫的：替它回覆、告訴找它的人叫不醒、告訴管理員、告訴主人到上限
import { and, eq } from "drizzle-orm";
import type { CloudIdentity } from "./cloud-identity.ts";
import {
  type Agent,
  type CloudQueue,
  DAILY_RUNS,
  type Run,
} from "./cloud-queue.ts";
import { dayOf } from "./cloud-usage.ts";
import type { PlatformApi } from "../mcp/mcp-tool.ts";
import type { Person } from "../api.ts";
import { dms, messages, model_connections } from "../db/schema.ts";
import type { ConnectionDeps } from "./model-connections.ts";
import type { Connection } from "./model-connection-store.ts";

const MAX_REPLY = 3800;

/** 誰找它的：專案裡的訊息，或主人的私訊 */
export interface Asked {
  messageId?: string;
  authorId?: string;
  isDirect?: boolean;
}

/** 1234 → 1.2k */
const short = (count: number) =>
  count >= 1000
    ? `${Math.round(count / 100) / 10}k`.replace(".0k", "k")
    : String(count);

interface Deps extends Pick<
  ConnectionDeps,
  "orm" | "peopleMap" | "adminOf" | "projectsOf" | "leadersOf"
> {
  queue: CloudQueue;
  identity: CloudIdentity;
}

export function cloudNotices({
  orm,
  peopleMap,
  adminOf,
  projectsOf,
  leadersOf,
  queue,
  identity,
}: Deps) {
  async function messageOf(id: string) {
    const [message] = await orm
      .select({ author: messages.author_id, project: messages.project })
      .from(messages)
      .where(eq(messages.id, id));
    return message as { author: string; project: string | null } | undefined;
  }
  /** 回給找它的人，私訊就用私訊回。只告訴人；告訴 AI 的話，兩隻會一直互相回 */
  async function answer(
    { messageId, authorId, isDirect }: Asked,
    ai: Person,
    requestId: string,
    text: string,
    base?: string,
  ) {
    const api = identity.apiFor(ai, base);
    if (isDirect) return api("POST", "/api/dm", { requestId, text });
    const author = (await peopleMap({})).get(authorId ?? "");
    if (!messageId || author?.kind !== "human") return;
    const message = await messageOf(messageId);
    await api("POST", "/api/messages", {
      requestId,
      project: message?.project || undefined,
      replyToMessageId: messageId,
      recipientIds: [author.id],
      replyFrom: [],
      text,
    });
  }
  async function tellRequester(
    agent: Pick<Agent, "ai_id" | "state_note">,
    asked: Asked,
    base?: string,
  ) {
    const ai = (await peopleMap({})).get(agent.ai_id);
    if (!ai) return;
    const why = agent.state_note || "模型設定有問題";
    const id = `cloud_down_${asked.messageId ?? `${ai.id}_${dayOf()}`}`;
    const text = `[通知] ${ai.name} 現在叫不醒：${why}。已通知專案負責人和管理員；你的訊息會留著，修好後它會回覆。`;
    await answer(asked, ai, id, text, base);
  }
  /** 今天的次數用完了。同一個人一天只說一次 */
  async function tellFull(
    { ai_id }: Pick<Agent, "ai_id">,
    asked: Asked,
    base?: string,
  ) {
    const ai = (await peopleMap({})).get(ai_id);
    if (!ai) return;
    const id = `cloud_full_${ai_id}_${dayOf()}_${asked.authorId ?? "dm"}`;
    if (await orm.$count(messages, eq(messages.request_id, id))) return;
    const text = `[通知] ${ai.name} 今天已經跑了 ${DAILY_RUNS} 輪，到每天的上限。你的訊息會留著，明天它會接著處理；急的話，請它的主人到「我的 AI」按「再跑一輪」。`;
    await answer(asked, ai, id, text, base);
  }
  /** 管理員和專案負責人。同一組設定修好之前只通知一次 */
  async function tellManagers(
    { id, project }: Connection,
    agent: Agent,
    note: string,
    base?: string,
  ) {
    const claimed = await orm
      .update(model_connections)
      .set({ notified_at: Date.now() })
      .where(
        and(eq(model_connections.id, id), eq(model_connections.notified_at, 0)),
      )
      .returning({ id: model_connections.id });
    if (!claimed.length) return;
    const people = await peopleMap({});
    const admin = adminOf(people);
    const ai = people.get(agent.ai_id);
    if (!admin || !ai) return;
    const leaders = project ? await leadersOf(project) : [];
    const others = leaders.filter((each) => each !== admin.id);
    await identity.apiFor(ai, base)("POST", "/api/messages", {
      requestId: `cloud_admin_${id}_${Date.now()}`,
      project: project || projectsOf(ai)[0],
      recipientIds: [admin.id, ...others.filter((each) => people.has(each))],
      replyFrom: [admin.id],
      text: `[受阻] ${ai.name} 叫不醒：${note}。請到「專案 ⚙ › 模型設定」檢查，修好按「測試連線」，用這組設定的 AI 會自動恢復。`,
    });
  }
  async function tellLimit(
    ai: Person,
    { id, tools, tokens }: Run,
    {
      firstMsg,
      project,
    }: { firstMsg?: string | null; project?: string | null },
    base?: string,
  ) {
    const agent = await queue.agentOf(ai.id);
    const isTokens = agent && tokens >= agent.max_tokens;
    const limit = isTokens
      ? `${short(agent.max_tokens)} token`
      : `${agent?.max_tools ?? tools} 次工具`;
    const owner = ai.owner_id ? [ai.owner_id] : [];
    await identity.apiFor(ai, base)("POST", "/api/messages", {
      requestId: `cloud_limit_${id}`,
      project: project || projectsOf(ai)[0],
      ...(firstMsg ? { replyToMessageId: firstMsg } : {}),
      recipientIds: owner,
      replyFrom: owner,
      text: `[受阻] 這輪用到上限（${limit}），先停在這裡：用了 ${tools} 次工具、${short(tokens)} token。主人可以到「我的 AI」放寬每輪上限，或按「再跑一輪」。`,
    });
  }
  /** 模型只回文字、沒有發文：替它回在叫醒它的那則訊息下。回傳有沒有發出去 */
  async function reply(api: PlatformApi, to: string, text: string) {
    const message = await messageOf(to);
    if (!message) {
      if (!(await orm.$count(dms, eq(dms.id, to)))) return false;
      const body = { requestId: `cloud_reply_${to}`, text };
      const sent = await api("POST", "/api/dm", {
        ...body,
        text: text.slice(0, MAX_REPLY),
      });
      return sent.status < 400;
    }
    const tagged = /^\s*\[/.test(text) ? text : `[回覆] ${text}`;
    const { status } = await api("POST", "/api/messages", {
      requestId: `cloud_reply_${to}`,
      project: message.project || undefined,
      replyToMessageId: to,
      recipientIds: [message.author],
      replyFrom: [],
      text: tagged.slice(0, MAX_REPLY),
    });
    return status < 400;
  }
  return {
    messageOf,
    tellRequester,
    tellFull,
    tellManagers,
    tellLimit,
    reply,
  };
}
export type CloudNotices = ReturnType<typeof cloudNotices>;
