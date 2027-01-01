// 呼叫模型、讀模型清單，把供應者回的錯誤分成幾種
import { checkModelUrl } from "./model-addresses.ts";
import {
  fromAnthropic,
  fromOpenAi,
  toAnthropic,
  toOpenAi,
  type Answer,
  type AnthropicReply,
  type OpenAiReply,
  type ToolDefinition,
  type Turn,
} from "./model-formats.ts";
import { outsideTransaction } from "../request-transaction.ts";

/** 測試連線、讀模型清單：人在畫面上等 */
export const QUICK_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 60_000;
const MAX_MODELS = 200;
const MAX_QUOTE = 160;

/** 金鑰錯、額度用完、沒有這個模型、連不到、網址不准、其他 */
export type FailureKind =
  "key" | "quota" | "model" | "unreachable" | "blocked" | "bad";
export class ModelError extends Error {
  kind: FailureKind;
  /** 供應者的 HTTP 狀態；沒有連到是 0 */
  status: number;
  constructor(kind: FailureKind, status: number, message: string) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

export interface Endpoint {
  kind: string;
  url: string;
}
export type ModelFetch = (url: string, init: RequestInit) => Promise<Response>;

type Listed = { id?: string; name?: string }[];

// ---------- 供應者回的錯誤 ----------
/** 供應者說的原因。先遮金鑰才截短，不然會留下半把金鑰 */
function quote(text: string, key: string) {
  let said = text;
  try {
    const { error, message } = JSON.parse(text) as {
      error?: { message?: string } | string;
      message?: string;
    };
    const inner = typeof error === "string" ? error : error?.message;
    said = String(
      (typeof error === "object" && inner) || message || inner || text,
    );
  } catch {
    // 不是 JSON，用原文
  }
  return (key ? said.split(key).join("••••") : said)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_QUOTE);
}
function failureOf(status: number, text: string, model: string, key: string) {
  const said = quote(text, key);
  if (status === 401 || status === 403)
    return new ModelError("key", status, `金鑰被拒絕（${status}）`);
  // 多半是金鑰的問題，但原因不一定（例如少了工作區的標頭），所以附上原文
  if (
    status === 400 &&
    /api[_ ]?key|API_KEY_INVALID|invalid x-api-key|authentication/i.test(text)
  )
    return new ModelError(
      "key",
      status,
      `金鑰被拒絕（${status}）${said ? `：${said}` : ""}`,
    );
  if (status === 429 || /insufficient_quota|credit balance|quota/i.test(text))
    return new ModelError("quota", status, `供應者說額度用完（${status}）`);
  if (status === 404)
    return new ModelError("model", status, `找不到模型 ${model}（404）`);
  if (status >= 300 && status < 400)
    return new ModelError(
      "unreachable",
      status,
      `網址被轉到別處（${status}），請填最後的網址`,
    );
  if (status >= 500)
    return new ModelError(
      "unreachable",
      status,
      `供應者暫時有問題（${status}）`,
    );
  return new ModelError("bad", status, `供應者回 ${status}：${said}`);
}

const headersFor = ({ kind }: Endpoint, key: string): HeadersInit =>
  kind === "anthropic"
    ? {
        "anthropic-version": "2023-06-01",
        ...(key ? { "x-api-key": key } : {}),
      }
    : key
      ? { Authorization: `Bearer ${key}` }
      : {};

export function createModelClient(
  fetchModel: ModelFetch = (url, init) => fetch(url, init),
) {
  async function send(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    model: string,
    key: string,
  ): Promise<unknown> {
    // 每次送出前都檢查：存好之後，規則或資料可能變了
    const checked = checkModelUrl(url);
    if (!checked.ok) throw new ModelError("blocked", 0, checked.error);
    let reply: { ok: boolean; status: number; text: string };
    try {
      reply = await outsideTransaction(async () => {
        const response = await fetchModel(url, {
          ...init,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        const { ok, status } = response;
        return { ok, status, text: await response.text().catch(() => "") };
      });
    } catch (error) {
      if (error instanceof ModelError) throw error; // 連線時才發現位址不准
      const { name } = (error ?? {}) as Partial<Error>;
      const isTimeout = name === "TimeoutError" || name === "AbortError";
      const why = isTimeout
        ? `逾時 ${Math.round(timeoutMs / 1000)} 秒`
        : "找不到主機或被拒絕";
      throw new ModelError("unreachable", 0, `連不到這個網址（${why}）`);
    }
    if (!reply.ok) throw failureOf(reply.status, reply.text, model, key);
    try {
      return JSON.parse(reply.text);
    } catch {
      throw new ModelError(
        "bad",
        reply.status,
        "供應者回的不是 JSON，請確認網址是不是 API 網址",
      );
    }
  }
  const pathOf = ({ url }: Endpoint, path: string) =>
    String(url).replace(/\/+$/, "") + path;

  return {
    async chat(
      endpoint: Endpoint,
      key: string,
      model: string,
      system: string,
      turns: Turn[],
      tools: ToolDefinition[] | null | undefined,
      maxTokens: number,
      timeoutMs = CALL_TIMEOUT_MS,
    ): Promise<Answer> {
      const post = (path: string, body: object) =>
        send(
          pathOf(endpoint, path),
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...headersFor(endpoint, key),
            },
            body: JSON.stringify(body),
          },
          timeoutMs,
          model,
          key,
        );
      if (endpoint.kind === "anthropic") {
        const given = tools?.map(({ name, description, schema }) => ({
          name,
          description,
          input_schema: schema,
        }));
        const reply = await post("/v1/messages", {
          model,
          system,
          max_tokens: maxTokens,
          messages: toAnthropic(turns),
          ...(given?.length ? { tools: given } : {}),
        });
        return fromAnthropic(reply as AnthropicReply);
      }
      const given = tools?.map(({ name, description, schema }) => ({
        type: "function",
        function: { name, description, parameters: schema },
      }));
      const reply = await post("/chat/completions", {
        model,
        messages: toOpenAi(system, turns),
        max_tokens: maxTokens,
        ...(given?.length ? { tools: given } : {}),
      });
      return fromOpenAi(reply as OpenAiReply);
    },
    /** 看不懂回應是 null */
    async listModels(endpoint: Endpoint, key: string) {
      const path = endpoint.kind === "anthropic" ? "/v1/models" : "/models";
      const { data, models } = (await send(
        pathOf(endpoint, path),
        { headers: headersFor(endpoint, key) },
        QUICK_TIMEOUT_MS,
        "",
        key,
      )) as { data?: Listed; models?: Listed };
      const listed = [data, models].find((list) => Array.isArray(list));
      if (!listed) return null;
      const names = listed.map(({ id, name }) =>
        String(id || name || "").replace(/^models\//, ""),
      );
      return [...new Set(names.filter(Boolean))].slice(0, MAX_MODELS);
    },
  };
}
export type ModelClient = ReturnType<typeof createModelClient>;
