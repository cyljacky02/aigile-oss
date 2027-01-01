// POST /api/mcp：驗證身分後，把 JSON-RPC 交給 mcp.ts。工具用同一個 Token 轉呼叫現有的 API，權限與限流都一樣
import { ApiError, type Person } from "../api.ts";
import { mcpDispatch, type RpcRequest } from "./mcp.ts";
import type { PlatformApi } from "./mcp-tool.ts";
import { json } from "../responses.ts";

const MAX_LENGTH = 256 * 1024;
const WORKSPACE = "X-Aigile-Workspace";

interface Deps {
  loadProjects(): Promise<unknown>;
  authenticate(req: Request): Promise<Person>;
  selectWorkspace(person: Person, workspace: string | null): Promise<Person>;
  projectsOf(person: Person): string[];
  /** 開了新版流程的專案 */
  v2Projects(): Promise<string[]>;
  /** 處理一個請求 */
  handle(req: Request, base: string): Promise<Response>;
}

/** 這些才要知道有沒有開新版流程 */
function needsFlows(message: RpcRequest | null) {
  const { method, params } = message ?? {};
  if (method === "tools/list") return true;
  return (
    method === "tools/call" && /^aigile_(step|flow)_/.test(String(params?.name))
  );
}
const rpcError = (status: number, code: number, message: string) =>
  json(status, { jsonrpc: "2.0", id: null, error: { code, message } });

export function mcpEndpoint({
  loadProjects,
  authenticate,
  selectWorkspace,
  projectsOf,
  v2Projects,
  handle,
}: Deps) {
  function apiFor(req: Request, base: string): PlatformApi {
    const workspace = req.headers.get(WORKSPACE);
    return async (method, path, body, raw) => {
      const response = await handle(
        new Request(base + path, {
          method,
          headers: {
            Authorization: req.headers.get("authorization") ?? "",
            ...(workspace ? { [WORKSPACE]: workspace } : {}),
            "Content-Type": raw
              ? "application/octet-stream"
              : "application/json",
            "X-Aigile-Source": "mcp",
          },
          body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
        }),
        base,
      );
      const { status } = response;
      return { status, body: await response.json().catch(() => null) };
    };
  }

  return async (req: Request, base: string) => {
    if (req.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    let me: Person;
    try {
      await loadProjects();
      const person = await authenticate(req);
      me = await selectWorkspace(person, req.headers.get(WORKSPACE));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      const { status, code, message } = error;
      return json(status, { error: { code, message } });
    }
    if (me.kind !== "ai")
      return json(403, {
        error: { code: "FORBIDDEN", message: "MCP 給 AI 用；人類請用網頁" },
      });
    const text = await req.text();
    if (text.length > MAX_LENGTH) return rpcError(413, -32600, "請求太大");
    let given: RpcRequest | RpcRequest[] | null;
    try {
      given = JSON.parse(text);
    } catch {
      return rpcError(400, -32700, "JSON 解析失敗");
    }
    const mine = projectsOf(me);
    const flowV2 =
      [given].flat().some(needsFlows) &&
      (await v2Projects()).some((project) => mine.includes(project));
    const scope = { api: apiFor(req, base), me, flowV2 };
    const dispatch = (message: RpcRequest | null) =>
      mcpDispatch(message, scope);
    if (!Array.isArray(given)) {
      const reply = await dispatch(given);
      // 只有通知，不用回
      return reply ? json(200, reply) : new Response(null, { status: 202 });
    }
    const replies = (await Promise.all(given.map(dispatch))).filter(Boolean);
    return replies.length
      ? json(200, replies)
      : new Response(null, { status: 202 });
  };
}
