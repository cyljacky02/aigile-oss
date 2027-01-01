// 外部連線的範本：內建的幾種，和網址裡「{名稱}」填寫格的檢查與填入

/** 通知或呼叫時送出去的內容 */
export type TemplateBody =
  | { mode: "fields"; fields: string[] }
  | { mode: "text" | "json"; text: string };
export interface ConnectionTemplate {
  id: string;
  name: string;
  scope: "builtin" | "platform" | "project";
  revision: number;
  /** 通知、請它做事，或都可以 */
  kind: "notify" | "act" | "any";
  /** 空的是使用者自己貼網址 */
  url: string;
  auth: "none" | "bearer" | "basic" | "header" | "hmac" | "any";
  allowBodyEdit: boolean;
  body: TemplateBody;
}

const MESSAGE = "{{card}}「{{step}}」{{event}} {{link}}";
const DEFAULTS = {
  scope: "builtin",
  revision: 1,
  kind: "any",
  auth: "none",
  allowBodyEdit: false,
  body: {
    mode: "fields",
    fields: ["card", "step", "event", "status", "link", "at"],
  },
} satisfies Omit<ConnectionTemplate, "id" | "name" | "url">;
const TEAMS_CARD = {
  type: "AdaptiveCard",
  version: "1.2",
  body: [{ type: "TextBlock", text: MESSAGE, wrap: true }],
};
const TEAMS_MESSAGE = {
  type: "message",
  attachments: [
    {
      contentType: "application/vnd.microsoft.card.adaptive",
      content: TEAMS_CARD,
    },
  ],
};

export const BUILTIN_CONNECTION_TEMPLATES: readonly ConnectionTemplate[] = [
  {
    ...DEFAULTS,
    id: "slack",
    name: "Slack",
    kind: "notify",
    url: "https://hooks.slack.com/services/{工作區}/{應用程式}/{金鑰}",
    body: { mode: "text", text: MESSAGE },
  },
  {
    ...DEFAULTS,
    id: "discord",
    name: "Discord",
    kind: "notify",
    url: "https://discord.com/api/webhooks/{Webhook編號}/{金鑰}",
    body: { mode: "text", text: MESSAGE },
  },
  {
    ...DEFAULTS,
    id: "teams",
    name: "Teams",
    kind: "notify",
    url: "",
    body: { mode: "json", text: JSON.stringify(TEAMS_MESSAGE) },
  },
  { ...DEFAULTS, id: "n8n", name: "n8n", url: "", auth: "header" },
  {
    ...DEFAULTS,
    id: "webhook",
    name: "通用 webhook",
    url: "",
    auth: "any",
    allowBodyEdit: true,
  },
];

const SLOT = /\{([\p{L}\p{N}_-]{1,24})\}/gu;
const MAX_SLOTS = 12;
const SECRET_NAME = /(?:token|secret|password|api[_-]?key|sig(?:nature)?)$/i;

/** 網址裡要填的名稱 */
export const templateSlots = (url: string): string[] => [
  ...new Set([...url.matchAll(SLOT)].map((match) => match[1])),
];

export function expandTemplateUrl(url: string, values: unknown): string {
  return url.replace(SLOT, (_slot, name: string) => {
    const given =
      values && Object.hasOwn(values, name)
        ? (values as Record<string, unknown>)[name]
        : "";
    const value = typeof given === "string" ? given.trim() : "";
    // 只能填一段路徑或一個查詢值；. 和 .. 會換到別的路徑
    if (!value || value.length > 500 || value === "." || value === "..")
      throw new Error(`請填寫 ${name}（1～500 字）`);
    return encodeURIComponent(value);
  });
}

type UrlCheck = (
  url: string,
) => { ok: true; host: string } | { ok: false; error: string };

/** 檢查管理員填的範本網址。主機要固定，填寫格只能放在路徑或查詢值 */
export function readTemplateUrl(
  input: unknown,
  checkUrl: UrlCheck,
  invalid: (message: string) => Error,
): { url: string; host: string } {
  if (typeof input !== "string" || input.length > 1000)
    throw invalid("網址格式最多 1000 字");
  const url = input.trim();
  const parts = /^https:\/\/([^/?#]+)(.*)$/i.exec(url);
  if (!parts || /[{}]/.test(parts[1]) || /[\\#]/.test(url))
    throw invalid("網址格式要用 https://，主機固定，不可有片段");
  const sample = url.replace(SLOT, "sample");
  if (/[{}]/.test(sample) || templateSlots(url).length > MAX_SLOTS)
    throw invalid("填寫格請用 {名稱}，最多 12 個");

  const query = parts[2].split("?").slice(1).join("?");
  for (const pair of query.split("&")) {
    const [name, ...rest] = pair.split("=");
    if (/[{}]/.test(name)) throw invalid("網址填寫格只能放在路徑或查詢值");
    const value = rest.join("=");
    if (SECRET_NAME.test(name) && value && !templateSlots(value).length)
      throw invalid("網址中的金鑰或簽章請用填寫格");
  }
  const checked = checkUrl(sample);
  if (!checked.ok) throw invalid(checked.error);
  return { url, host: checked.host };
}
