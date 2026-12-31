// 對話的兩種格式：Anthropic 有自己的，其他都用 OpenAI 的。平台裡只用 Turn 這一種寫法，送出前才換
export interface ToolCall {
  id: string;
  /** 模型沒給名稱是 undefined */
  name?: string;
  args: object | null;
}
export interface ToolResult {
  id: string;
  name?: string;
  content: string;
}
export type Turn =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; calls?: ToolCall[] }
  | { role: "tool"; results: ToolResult[] };
export interface ToolDefinition {
  name: string;
  description: string;
  schema: object;
}
export interface Answer {
  text: string;
  calls: ToolCall[];
  tokens: number;
}
export interface AnthropicReply {
  content?: {
    type: string;
    text?: string;
    id: string;
    name?: string;
    input?: object;
  }[];
  usage?: { input_tokens?: number; output_tokens?: number };
}
export interface OpenAiReply {
  choices?: {
    message?: {
      content?: unknown;
      tool_calls?: {
        id?: string;
        function?: { name?: string; arguments?: unknown };
      }[];
    };
  }[];
  usage?: {
    total_tokens?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
  };
}
/** 壞掉的當成空的 */
export function parseObject(value: unknown) {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse((value as string) || "{}") as object | null;
  } catch {
    return {};
  }
}

export function toOpenAi(system: string, turns: Turn[]) {
  const messages: object[] = [{ role: "system", content: system }];
  for (const turn of turns) {
    if (turn.role === "user")
      messages.push({ role: "user", content: turn.text });
    else if (turn.role === "tool")
      for (const { id, content } of turn.results)
        messages.push({ role: "tool", tool_call_id: id, content });
    else {
      const tool_calls = turn.calls?.map(({ id, name, args }) => ({
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args || {}) },
      }));
      messages.push({
        role: "assistant",
        content: turn.text || "",
        ...(tool_calls?.length ? { tool_calls } : {}),
      });
    }
  }
  return messages;
}
export const toAnthropic = (turns: Turn[]) =>
  turns.map((turn) => {
    if (turn.role === "user") return { role: "user", content: turn.text };
    if (turn.role === "tool")
      return {
        role: "user",
        content: turn.results.map(({ id, content }) => ({
          type: "tool_result",
          tool_use_id: id,
          content,
        })),
      };
    const calls = (turn.calls ?? []).map(({ id, name, args }) => ({
      type: "tool_use",
      id,
      name,
      input: args || {},
    }));
    const said = turn.text ? [{ type: "text", text: turn.text }] : [];
    return { role: "assistant", content: [...said, ...calls] };
  });
export function fromAnthropic({ content, usage }: AnthropicReply): Answer {
  const parts = Array.isArray(content) ? content : [];
  return {
    text: parts
      .filter(({ type }) => type === "text")
      .map(({ text }) => text)
      .join("\n")
      .trim(),
    calls: parts
      .filter(({ type }) => type === "tool_use")
      .map(({ id, name, input }) => ({ id, name, args: input || {} })),
    tokens: (usage?.input_tokens || 0) + (usage?.output_tokens || 0),
  };
}
export function fromOpenAi({ choices, usage }: OpenAiReply): Answer {
  const message = choices?.[0]?.message;
  return {
    text: String(message?.content || "").trim(),
    calls: (message?.tool_calls || []).map((call, i) => ({
      id: call.id || `call_${Date.now()}_${i}`,
      name: call.function?.name,
      args: parseObject(call.function?.arguments),
    })),
    tokens:
      usage?.total_tokens ??
      (usage?.prompt_tokens || 0) + (usage?.completion_tokens || 0),
  };
}
