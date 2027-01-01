// 流程可以呼叫哪些網址。管理員在啟動設定用 FLOW_NET 選一種；雲端 metadata、網址裡寫帳密，每一種都擋
import { ApiError } from "../../api.ts";
import { classifyHost } from "../../cloud/model-addresses.ts";

interface Network {
  http: boolean;
  /** 直接打 IP */
  ip: boolean;
  /** 內網 */
  lan: boolean;
}
const STRICT: Network = { http: false, ip: true, lan: false };
const NETWORKS: Record<string, Network | undefined> = {
  cloud: { http: true, ip: false, lan: false },
  strict: STRICT,
  // 站台跟要打的系統常在同一個網路
  lan: { http: true, ip: true, lan: true },
};

export interface AllowedUrl {
  ok: true;
  url: string;
  host: string;
  /** 沒有加密 */
  insecure: boolean;
}
interface RefusedUrl {
  ok: false;
  code: string;
  error: string;
}
export type CheckedUrl = AllowedUrl | RefusedUrl;
const refuse = (code: string, error: string): RefusedUrl => ({
  ok: false,
  code,
  error,
});

/** 不認得的設定用最嚴的 */
export function checkFlowUrl(value: unknown, net = "cloud"): CheckedUrl {
  const allowed = NETWORKS[net] ?? STRICT;
  const text = String(value || "").trim();
  const url = URL.canParse(text) ? new URL(text) : null;
  if (!url || !["http:", "https:"].includes(url.protocol))
    return refuse("BAD_URL", "網址格式不對，要用 https:// 開頭");
  if (url.username || url.password)
    return refuse("BAD_URL", "網址不能帶帳號密碼");
  const { meta, privateNet, ip } = classifyHost(url.hostname);
  if (meta) return refuse("BLOCKED", "這個位址不能用");
  if (privateNet && !allowed.lan)
    return refuse(
      "HOSTED_PRIVATE",
      net === "cloud"
        ? "這是內網位址，平台在雲端連不到；請改用「腳本」，在同一個網路的電腦上打"
        : "這是內網位址；管理員在啟動設定關掉了內網連線",
    );
  if (ip && !allowed.ip)
    return refuse(
      "UNREACHABLE_HOST",
      "平台在雲端不能直接打 IP，請幫它設一個網域再填網域；或改用「腳本」",
    );
  const insecure = url.protocol === "http:";
  if (insecure && !allowed.http)
    return refuse(
      "NEED_HTTPS",
      "網址必須用 https；管理員在啟動設定關掉了 http",
    );
  return { ok: true, url: url.toString(), host: url.host, insecure };
}

export function assertAllowed(
  checked: CheckedUrl,
): asserts checked is AllowedUrl {
  if (!checked.ok) throw new ApiError(400, checked.code, checked.error);
}

const HIDDEN = "••••";
/** 路徑裡固定的字，不是金鑰 */
const PLAIN_PARTS = [
  "api",
  "webhook",
  "webhooks",
  "webhookb2",
  "incomingwebhook",
  "services",
  "hooks",
  "hook",
  "workflows",
  "triggers",
  "manual",
  "paths",
  "invoke",
  "v1",
  "v2",
  "v3",
];
/** 網址常帶金鑰：只露主機和固定的路徑字，其他都遮 */
export function maskUrl(value: string) {
  if (!URL.canParse(value)) return "";
  const { host, pathname, search } = new URL(value);
  const parts = pathname.split("/").filter(Boolean);
  const shown: string[] = [];
  for (const [i, part] of parts.entries()) {
    const isWebhookId =
      parts[i - 1]?.toLowerCase() === "webhooks" && /^\d{8,}$/.test(part);
    if (PLAIN_PARTS.includes(part.toLowerCase())) shown.push(part);
    // Discord 的 webhook 編號不是金鑰，露前四碼好認
    else if (isWebhookId) shown.push(`${part.slice(0, 4)}…`);
    else if (shown.at(-1) !== HIDDEN) shown.push(HIDDEN);
  }
  return [host, ...shown].join("/") + (search ? `?${HIDDEN}` : "");
}

/** testOrigin：試用站可以放行一個本機的接收端 */
export function flowAddresses({
  net,
  testOrigin,
}: {
  net: string;
  testOrigin: string;
}) {
  const isTest = (value: unknown) =>
    !!testOrigin &&
    URL.canParse(String(value)) &&
    new URL(String(value)).origin === testOrigin;
  /** 不能連回平台自己 */
  function refuseSelf(checked: CheckedUrl, base?: string): CheckedUrl {
    if (!checked.ok || !base) return checked;
    return new URL(checked.url).hostname === new URL(base).hostname
      ? refuse("SELF_URL", "不能連到這個平台自己")
      : checked;
  }
  return {
    allowsLan: !!NETWORKS[net]?.lan,
    isTest,
    check(value: unknown, base?: string): CheckedUrl {
      if (!isTest(value)) return refuseSelf(checkFlowUrl(value, net), base);
      const url = new URL(String(value));
      return { ok: true, url: url.toString(), host: url.host, insecure: false };
    },
    /** 範本的網址一律要公開的 https */
    checkTemplate: (value: unknown, base?: string) =>
      refuseSelf(checkFlowUrl(value, "strict"), base),
  };
}
export type FlowAddresses = ReturnType<typeof flowAddresses>;
