// 處理一個 /api/* 請求：規格文件和 MCP 先處理，其他交給 Hono；丟出來的錯誤在這裡變成回應
import { Hono, type MiddlewareHandler } from "hono";
import { ApiError, type ApiEnv } from "./api.ts";
import type { GateEnv } from "./gate.ts";
import { errorResponse, serverTiming } from "./responses.ts";

interface Docs {
  /** 接入規格、API 參考；{{BASE_URL}} 換成這個站的網址 */
  rules: string;
  reference: string;
}

/** 每支 API 都先過 gate。routes 先註冊的優先 */
export function apiRoutes(
  gate: MiddlewareHandler<GateEnv>,
  routes: Hono<ApiEnv>[],
) {
  const api = new Hono<GateEnv>({
    // 照原始路徑比對；Hono 預設會先解碼
    getPath: (_, options) => (options?.env as GateEnv["Bindings"]).url.pathname,
  });
  // 往外丟，由下面統一回應。在這裡轉成 Response 的話，gate 會把失敗的寫入當成功
  api.onError((error) => {
    throw error;
  });
  api.notFound(() => {
    throw new ApiError(404, "NOT_FOUND", "找不到此 API");
  });
  api.use(gate);
  for (const each of routes) api.route("/", each);
  return api;
}

export function requestHandler(
  api: Hono<GateEnv>,
  docs: Docs,
  mcp: (req: Request, base: string) => Promise<Response>,
) {
  const documents = new Map([
    ["/api/docs/ai-integration", docs.rules],
    ["/docs/ai-integration.md", docs.rules],
    ["/api/docs/api-reference", docs.reference],
    ["/docs/api-reference.md", docs.reference],
  ]);
  /** base：這個站的網址，例如 https://team.example.com */
  return async (req: Request, base: string) => {
    const url = new URL(req.url);
    if (url.pathname === "/api/mcp") return mcp(req, base);
    const document = documents.get(url.pathname);
    if (document !== undefined)
      return new Response(document.replaceAll("{{BASE_URL}}", base), {
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    const timing = serverTiming();
    try {
      return await api.fetch(req, { url, base, timing });
    } catch (error) {
      return errorResponse(error, { method: req.method, url }, timing);
    }
  };
}
