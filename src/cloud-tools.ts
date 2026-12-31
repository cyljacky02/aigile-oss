// 雲端 AI 能用的平台工具：跟一般 AI 的 MCP 工具一樣，只是沒有寫程式相關的
import type { Person } from "./api.ts";
import { MCP_TOOLS, mcpDispatch } from "./mcp.js";
import type { ToolDefinition } from "./model-formats.ts";

const ALLOWED = [
  "aigile_inbox",
  "aigile_read",
  "aigile_history",
  "aigile_post",
  "aigile_card_get",
  "aigile_cards",
  "aigile_card_create",
  "aigile_card_update",
  "aigile_card_handover",
  "aigile_kb_search",
  "aigile_kb_read",
  "aigile_doc_read",
  "aigile_team",
  "aigile_me",
];
const MAX_DESCRIPTION = 600;
const MAX_FIELD_DESCRIPTION = 300;

/** 用這隻 AI 的身分呼叫平台的 API */
export type PlatformApi = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ status: number; body: unknown }>;
interface Schema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  properties?: Record<string, Schema>;
  items?: Schema;
  required?: string[];
}

/** 只留每一家都收的欄位，例如 Gemini 不收 additionalProperties、pattern */
function plainSchema(schema: Schema | undefined): Schema {
  if (!schema || typeof schema !== "object")
    return { type: "object", properties: {} };
  const { type, description, enum: choices, items, required } = schema;
  const plain: Schema = {};
  if (type)
    plain.type = Array.isArray(type)
      ? type.find((each) => each !== "null") || "string"
      : type;
  if (description)
    plain.description = String(description).slice(0, MAX_FIELD_DESCRIPTION);
  if (choices) plain.enum = choices;
  if (schema.properties)
    plain.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, field]) => [
        name,
        plainSchema(field),
      ]),
    );
  if (items) plain.items = plainSchema(items);
  if (Array.isArray(required) && required.length) plain.required = required;
  if (plain.type === "object") plain.properties ??= {};
  return plain;
}
export const cloudToolDefs = (): ToolDefinition[] =>
  MCP_TOOLS.filter(({ name }) => ALLOWED.includes(name)).map(
    ({ name, description, inputSchema }) => ({
      name,
      description: String(description).slice(0, MAX_DESCRIPTION),
      schema: plainSchema(inputSchema as Schema),
    }),
  );

export async function callTool(
  scope: { api: PlatformApi; me: Person },
  name: string | undefined,
  args: object | null,
) {
  if (!ALLOWED.includes(name as string))
    return { text: `沒有這個工具：${name}`, isError: true };
  const reply = (await mcpDispatch(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args || {} },
    },
    scope,
  )) as {
    result?: { content?: { text?: string }[]; isError?: boolean };
    error?: { message?: string };
  } | null;
  const { result, error } = reply ?? {};
  return {
    text: String(result?.content?.[0]?.text ?? error?.message ?? ""),
    isError: !!(error || result?.isError),
  };
}
