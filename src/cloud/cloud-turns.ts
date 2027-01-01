// 雲端 AI 跑一輪：讀通知 → 問模型 → 執行它要的工具 → 再問，直到它說完或到上限。
// 一步是問一次模型；做到哪裡存在 cloud_runs.state，下一步可以由另一台伺服器接著跑
import { and, eq } from "drizzle-orm";
import type { Person } from "../api.ts";
import type { CloudIdentity } from "./cloud-identity.ts";
import type { CloudNotices } from "./cloud-notices.ts";
import { readInbox, systemPrompt, wakeText } from "./cloud-prompt.ts";
import {
  MAX_REASON,
  type Agent,
  type CloudQueue,
  type Run,
} from "./cloud-queue.ts";
import { callTool, cloudToolDefs } from "./cloud-tools.ts";
import type { PlatformApi } from "../mcp/mcp-tool.ts";
import { cloud_agents, cloud_runs, model_connections } from "../db/schema.ts";
import type { MasterKey } from "./master-key.ts";
import { ModelError, type ModelClient } from "./model-client.ts";
import type { Answer, ToolResult, Turn } from "./model-formats.ts";
import type { ConnectionDeps } from "./model-connections.ts";
import {
  statusAfter,
  type Connection,
  type ConnectionStore,
} from "./model-connection-store.ts";
import { failureOf } from "../db/client.ts";

const RETRY_MS = 10 * 60_000;
const TAIPEI_MS = 8 * 60 * 60_000;
const MAX_TOOL_OUTPUT = 6000;
/** 一次最多、最少讓模型回多少 token */
const MAX_ANSWER = 4096;
const MIN_ANSWER = 256;

/** 做到哪裡 */
interface Progress {
  convo: Turn[];
  /** 這輪處理的通知，做完才確認 */
  notifIds: string[];
  cursor: string | null;
  /** 叫醒它的訊息和專案 */
  firstMsg: string | null;
  project: string | null;
  /** 它發過文了 */
  posted: boolean;
}
type Result = "replied" | "idle" | "limit" | "error";
/** 這一步要用到的 */
interface Scope {
  run: Run;
  agent: Agent;
  ai: Person;
  api: PlatformApi;
  base?: string;
}

interface Deps extends Pick<
  ConnectionDeps,
  "orm" | "peopleMap" | "invalidatePeople"
> {
  store: ConnectionStore;
  secrets: MasterKey;
  client: ModelClient;
  queue: CloudQueue;
  identity: CloudIdentity;
  notices: CloudNotices;
  kick(base?: string): void;
}

export function cloudTurns({
  orm,
  peopleMap,
  invalidatePeople,
  store,
  secrets,
  client,
  queue,
  identity,
  notices,
  kick,
}: Deps) {
  const isRun = ({ id }: Run) => eq(cloud_runs.id, id);

  async function finish(
    run: Run,
    progress: Partial<Progress>,
    result: Result,
    note: string,
    base?: string,
    reason?: string,
  ) {
    const { ai_id, tools, tokens } = run;
    await orm
      .update(cloud_runs)
      .set({
        result,
        note,
        ended_at: Date.now(),
        lease_until: 0,
        state: "",
        tools,
        tokens,
        ...(reason === undefined
          ? {}
          : { reason: reason.slice(0, MAX_REASON) }),
      })
      .where(isRun(run));
    const ai = (await peopleMap({})).get(ai_id);
    const { notifIds, cursor } = progress;
    // 到上限、出錯的不確認通知，修好或再跑一輪時再處理
    const isHandled = result === "replied" || result === "idle";
    if (ai && isHandled && notifIds?.length)
      await identity
        .apiFor(ai, base)("POST", "/api/notifications/ack", {
          notificationIds: notifIds,
          ...(cursor ? { cursor } : {}),
        })
        .catch(() => {});
    if (ai && result === "limit")
      await notices
        .tellLimit(ai, run, progress, base)
        .catch((error: Error) =>
          console.error("cloud limit notice failed:", failureOf(error)),
        );
    if (result !== "error")
      await orm
        .update(cloud_agents)
        .set({ state: "ready", state_note: "" })
        .where(
          and(eq(cloud_agents.ai_id, ai_id), eq(cloud_agents.state, "retry")),
        );
    // 跑的時候又被叫醒的，再跑一輪；到上限要等人
    const agent = await queue.agentOf(ai_id);
    if (agent?.pending && agent.state !== "error" && result !== "limit")
      if ((await queue.start(ai_id)) === "started") kick(base);
  }

  /** 連不到就十分鐘後再試，一輪只試一次；其他的停下來，等人修好 */
  async function fail(
    { run, agent, base }: Scope,
    progress: Progress,
    connection: Connection,
    { kind, message }: ModelError,
  ) {
    const isIt = eq(cloud_agents.ai_id, agent.ai_id);
    if (kind === "unreachable" && !run.retries) {
      const at = Date.now() + RETRY_MS;
      const clock = new Date(at + TAIPEI_MS).toISOString().slice(11, 16);
      const note = `${message}，${clock} 自動再試一次`;
      await orm
        .update(cloud_runs)
        .set({ retries: 1, retry_at: at, lease_until: 0, note })
        .where(isRun(run));
      await orm
        .update(cloud_agents)
        .set({ state: "retry", state_note: `⏳ ${note}` })
        .where(isIt);
      return;
    }
    const note = `模型設定「${connection.name}」：${message}`;
    await orm
      .update(cloud_agents)
      .set({ state: "error", state_note: note })
      .where(isIt);
    invalidatePeople(); // 流程挑人時，要馬上知道它叫不醒
    await orm
      .update(model_connections)
      .set({
        status: statusAfter(kind),
        last_test: message,
        last_test_at: Date.now(),
      })
      .where(eq(model_connections.id, connection.id));
    await notices
      .tellManagers(connection, agent, note, base)
      .catch((error: Error) =>
        console.error("cloud admin notice failed:", failureOf(error)),
      );
    const { firstMsg } = progress;
    const asked = firstMsg ? await notices.messageOf(firstMsg) : undefined;
    if (firstMsg && asked)
      await notices
        .tellRequester(
          { ai_id: agent.ai_id, state_note: note },
          { messageId: firstMsg, authorId: asked.author },
          base,
        )
        .catch(() => {});
    await finish(run, progress, "error", note, base);
  }

  /** 照順序執行模型要的工具；超過上限的不執行，但要告訴模型 */
  async function runTools(
    { run, agent, ai, api }: Scope,
    progress: Progress,
    calls: Answer["calls"],
  ) {
    const results: ToolResult[] = [];
    let { tools } = run;
    let isOver = false;
    for (const { id, name, args } of calls) {
      if (tools >= agent.max_tools) {
        isOver = true;
        const content = "沒有執行：這輪工具次數到上限";
        results.push({ id, name, content });
        continue;
      }
      tools++;
      const { text, isError } = await callTool({ api, me: ai }, name, args);
      const isPost = name === "aigile_post" || name === "aigile_card_handover";
      if (!isError && isPost) progress.posted = true;
      results.push({ id, name, content: text.slice(0, MAX_TOOL_OUTPUT) });
    }
    progress.convo.push({ role: "tool", results });
    return { tools, isOver };
  }
  async function askModel(scope: Scope, progress: Progress) {
    const { run, agent, ai, api, base } = scope;
    const connection = await store.find(agent.connection_id);
    if (!connection)
      return finish(run, progress, "error", "模型設定已刪除", base);
    const left = agent.max_tokens - run.tokens;
    if (left <= 0 || run.tools >= agent.max_tools)
      return finish(run, progress, "limit", "", base);
    let answer: Answer;
    try {
      answer = await client.chat(
        connection,
        await secrets.decrypt(connection.key_enc),
        agent.model,
        systemPrompt(ai),
        progress.convo,
        cloudToolDefs(),
        Math.max(MIN_ANSWER, Math.min(MAX_ANSWER, left)),
      );
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      return fail(scope, progress, connection, error);
    }
    const { text, calls } = answer;
    const tokens = run.tokens + (answer.tokens || 0);
    const save = (tools: number) =>
      orm
        .update(cloud_runs)
        .set({ state: JSON.stringify(progress), tools, tokens })
        .where(isRun(run));
    progress.convo.push({ role: "assistant", text, calls });
    if (!calls.length) {
      await save(run.tools);
      const { posted, firstMsg } = progress;
      const isReplied =
        posted ||
        (!!text && !!firstMsg && (await notices.reply(api, firstMsg, text)));
      const result = isReplied ? "replied" : "idle";
      return finish({ ...run, tokens }, progress, result, "", base);
    }
    const { tools, isOver } = await runTools(scope, progress, calls);
    await save(tools);
    if (isOver || tools >= agent.max_tools || tokens >= agent.max_tokens)
      return finish({ ...run, tools, tokens }, progress, "limit", "", base);
    await orm.update(cloud_runs).set({ lease_until: 0 }).where(isRun(run));
    kick(base);
  }

  /** 第一步先替它讀通知，不算工具次數；沒有要處理的就結束，不花 token */
  async function begin(scope: Scope) {
    const { run, ai, api, base } = scope;
    const inbox = await callTool({ api, me: ai }, "aigile_inbox", {});
    const { isEmpty, reason, ...seen } = readInbox(inbox.text, run.reason);
    const progress: Progress = { convo: [], ...seen, posted: false };
    if (isEmpty && !run.reason)
      return finish(run, progress, "idle", "沒有要處理的通知", base, reason);
    const text = wakeText(reason, inbox.text);
    progress.convo.push({ role: "user", text });
    await orm
      .update(cloud_runs)
      .set({
        reason: reason.slice(0, MAX_REASON),
        state: JSON.stringify(progress),
      })
      .where(isRun(run));
    await askModel(scope, progress);
  }
  async function step(run: Run, base?: string) {
    const progress = run.state ? (JSON.parse(run.state) as Progress) : null;
    const agent = await queue.agentOf(run.ai_id);
    const ai = (await peopleMap({})).get(run.ai_id);
    if (!agent || ai?.status !== "active")
      return finish(
        run,
        progress ?? {},
        "error",
        "這位 AI 已停用或不是雲端 AI",
        base,
      );
    const scope = { run, agent, ai, api: identity.apiFor(ai, base), base };
    await (progress ? askModel(scope, progress) : begin(scope));
  }
  return { step, finish };
}
export type CloudTurns = ReturnType<typeof cloudTurns>;
