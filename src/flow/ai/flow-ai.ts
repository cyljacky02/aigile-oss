// 跟 AI 討論「一張卡怎麼走」：打開、跟專案連好的雲端模型說一句。跟本機 AI 談見 flow-ai-local.ts，紀錄見 flow-ai-history.ts。
// AI 只能問一題或提一條流程，提的只是草稿：人放進畫面再存才算，也不能拿掉平台保護。使用者的話、流程裡的名稱都只當資料
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type RequestScope,
  type Viewer,
} from "../../api.ts";
import { ModelError } from "../../cloud/model-client.ts";
import { flowBrief } from "./flow-ai-brief.ts";
import type { FlowAiDeps, UsableModel } from "./flow-ai-deps.ts";
import { flowAiHistory } from "./flow-ai-history.ts";
import { flowAiLocal } from "./flow-ai-local.ts";
import { flowAiProject, rosterNames } from "./flow-ai-project.ts";
import {
  FLOW_AI_LIMITS,
  FLOW_AI_TOOLS,
  readFiles,
  systemPrompt,
  type AttachedFile,
} from "./flow-ai-prompt.ts";
import { readAnswer } from "./flow-ai-reply.ts";
import {
  sessionStore,
  trimMessages,
  type Message,
  type Session,
} from "./flow-ai-session.ts";
import { flowAiTurns, humanMessage, stale, withFiles } from "./flow-ai-turn.ts";
import { keepSoFar } from "../../request-transaction.ts";

/** 等模型最多多久；伺服器停在一半的話，過了才能再說 */
const HOLD_MS = 90_000;
/** 給雲端模型看最近的幾則 */
const SHOWN_MESSAGES = 24;
/** 附檔可以比較大，內容上限放寬 */
const MAX_BODY = 400_000;
const UNSUPPORTED =
  "這個模型不支援（它沒有照平台要的格式回），請換一個模型再試。";
/** 沒有用工具，把流程或工具寫成一段文字 */
const TOOL_AS_TEXT = /"steps"\s*:|propose_flow|ask_user|"function"/;

type Body = Record<string, unknown>;

/** 對話寫成給模型看的；使用者的話標起來，只當資料 */
function conversation(messages: Message[], text: string) {
  const userTurn = (said: string) => ({
    role: "user" as const,
    text: `<使用者的話>${said}</使用者的話>`,
  });
  const before = messages.slice(-SHOWN_MESSAGES).map((message) =>
    message.from === "me"
      ? userTurn(message.text)
      : {
          role: "assistant" as const,
          text: message.memo || message.text,
        },
  );
  return [...before, userTurn(text)];
}
/** 模型出錯時給人看的；不是模型的錯就原樣丟出 */
function readModelError(error: unknown, model: string) {
  if (!(error instanceof ModelError)) return error;
  const { status, message } = error;
  const isUnsupported =
    [400, 404, 422, 501].includes(status) && /tool|function/i.test(message);
  return isUnsupported
    ? new ApiError(
        422,
        "MODEL_UNSUPPORTED",
        `模型「${model}」不支援，請換一個模型（它不會用平台要的回答格式）`,
      )
    : new ApiError(502, "MODEL_ERROR", `模型「${model}」：${message}`);
}
/** 沒用工具只回字：寫成工具的樣子，或連兩次都這樣，就請人換模型，不自己重試 */
function plainAnswer(message: Message, before: Message | undefined): Message {
  const { text } = message;
  const isBroken = !text || TOOL_AS_TEXT.test(text);
  const shown = before?.plain ? `${text}\n${UNSUPPORTED}` : text;
  return { ...message, text: isBroken ? UNSUPPORTED : shown, plain: true };
}

export function flowAi(deps: FlowAiDeps) {
  const { readJson, nowIso, cloud } = deps;
  const sessions = sessionStore(deps);
  const project = flowAiProject(deps, sessions);
  const turns = flowAiTurns(sessions);
  const local = flowAiLocal(deps, sessions, project, turns);

  /** 沒指定就用第一個 */
  async function pickModel(id: string, { connectionId, model }: Body) {
    const models = await cloud().usableModels(id);
    if (!models.length)
      throw new ApiError(
        409,
        "NO_MODEL",
        "這個專案還沒有連好的模型，請到「設定 › 模型設定」新增",
      );
    const picked =
      models.find(
        (item) => item.connectionId === connectionId && item.model === model,
      ) ?? (model ? null : models[0]);
    if (!picked) throw invalid("這個模型不在專案的模型設定裡");
    return picked;
  }
  async function assertTokensLeft(id: string, { tokens }: Session) {
    if (tokens >= FLOW_AI_LIMITS.tokens)
      throw new ApiError(
        409,
        "TOKEN_LIMIT",
        "這次對話的 token 用到上限，按「重新開始」再談",
      );
    const today = await sessions.usageOf(id);
    if (today.tokens >= FLOW_AI_LIMITS.dayTokens)
      throw new ApiError(
        409,
        "DAY_LIMIT",
        "這個專案今天跟 AI 討論流程的 token 用完了，明天再談",
      );
  }
  /** 問模型一次，回傳它說的那一則 */
  async function askModel(
    ctx: RequestScope,
    id: string,
    { connectionId, model }: UsableModel,
    session: Session,
    text: string,
    files: AttachedFile[] | undefined,
    onFail: () => Promise<unknown>,
  ) {
    const roster = await project.readRoster(ctx, id);
    const { info, original, stage } = await project.readBaseline(
      ctx,
      id,
      session.flowId,
    );
    const flow = flowBrief(original, roster.people);
    const prompt = systemPrompt(rosterNames(roster), flow, files, stage);
    let answer;
    try {
      answer = await cloud().complete(id, {
        connectionId,
        model,
        system: `${prompt}\n<已存版本>${JSON.stringify(info)}</已存版本>`,
        convo: conversation(session.messages, text),
        tools: FLOW_AI_TOOLS,
        maxOut: FLOW_AI_LIMITS.out,
      });
    } catch (error) {
      await onFail();
      keepSoFar(); // 不留的話，這份對話會一直顯示處理中
      throw readModelError(error, model);
    }
    const { calls = [], text: said, tokens = 0 } = answer;
    const call =
      calls.find(({ name }) => name === "propose_flow") ??
      calls.find(({ name }) => name === "ask_user");
    const message = readAnswer(
      { call, text: said, at: nowIso(), badFormat: UNSUPPORTED },
      project.proposalContext(id, roster, original),
      stage,
    );
    const before = session.messages.findLast(({ from }) => from === "ai");
    const shown = call
      ? { ...message, text: message.text || "我沒聽懂，可以換個說法嗎？" }
      : plainAnswer(message, before);
    return {
      message: shown,
      tokens: Number.isFinite(tokens) ? Math.max(0, tokens) : 0,
    };
  }
  async function askCloud(
    ctx: RequestScope,
    me: Viewer,
    id: string,
    body: Body,
    text: string,
    files: AttachedFile[],
  ) {
    const model = await pickModel(id, body);
    const turn = await turns.start(id, me, body);
    const { session } = turn;
    await assertTokensLeft(id, session);
    const kept = withFiles(session, files);
    // 等模型的時候別人還能存東西，所以先佔住這份對話
    const held = await turns.hold(turn, {
      ...session,
      busyUntil: Date.now() + HOLD_MS,
    });
    const { message, tokens } = await askModel(
      ctx,
      id,
      model,
      session,
      text,
      kept.files,
      () => sessions.replace(held, session),
    );
    const at = nowIso();
    const next: Session = {
      ...session,
      ...kept,
      turns: session.turns + 1,
      tokens: session.tokens + tokens,
      at,
      messages: trimMessages([
        ...session.messages,
        humanMessage(text, files, at),
        message,
      ]),
    };
    const isSaved = await sessions.replace(held, next);
    // 等的時候重新開始了：這一句丟掉，用量照算
    await sessions.addUsage(id, tokens);
    keepSoFar();
    if (!isSaved) throw stale();
    return { ...(await project.view(ctx, me, id, next)), model };
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/projects/:id/flow-ai", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const id = c.req.param("id");
      await project.gate(ctx, me, id);
      const session = (await sessions.find(id, me)) ?? sessions.fresh();
      return c.json(await project.view(ctx, me, id, session));
    })
    .post("/api/projects/:id/flow-ai/message", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const id = c.req.param("id");
      await project.gate(ctx, me, id);
      const body = (await readJson(c.req.raw, MAX_BODY)) ?? {};
      const files = readFiles(body.files);
      if (!files)
        throw invalid(
          `附檔只收 .md、.txt，一次最多 ${FLOW_AI_LIMITS.files} 個、每個最多 ${FLOW_AI_LIMITS.fileChars} 字`,
        );
      const given = typeof body.text === "string" ? body.text.trim() : "";
      const text = given || (files.length ? "請看我附的檔" : "");
      if (!text || text.length > FLOW_AI_LIMITS.text)
        throw invalid(`內容 1～${FLOW_AI_LIMITS.text} 字`);
      const ask = body.aiId === undefined ? askCloud : local.ask;
      return c.json(await ask(ctx, me, id, body, text, files));
    })
    .route("/", local.routes)
    .route("/", flowAiHistory(deps, sessions, project));
  return { routes };
}
