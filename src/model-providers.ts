// 模型的供應者：有哪幾種、顯示的名稱、預設的網址
interface Provider {
  label: string;
  url: string;
  /** 供應者自己的網址；其他都算私人模型 */
  official: boolean;
}
const PROVIDERS: Record<string, Provider | undefined> = {
  gemini: {
    label: "Gemini",
    url: "https://generativelanguage.googleapis.com/v1beta/openai/",
    official: true,
  },
  openai: { label: "OpenAI", url: "https://api.openai.com/v1", official: true },
  anthropic: {
    label: "Anthropic",
    url: "https://api.anthropic.com",
    official: true,
  },
  ollama: {
    label: "Ollama",
    url: "http://localhost:11434/v1",
    official: false,
  },
  custom: { label: "自訂 OpenAI 相容", url: "", official: false },
};
export const KINDS = Object.keys(PROVIDERS);

export const isKind = (value: unknown): value is string =>
  KINDS.includes(value as string);
export const labelOf = (kind: string) => PROVIDERS[kind]?.label ?? kind;
export const defaultUrlOf = (kind: string) => PROVIDERS[kind]?.url ?? "";
/** 新增表單的選項 */
export const listKinds = () =>
  KINDS.map((key) => ({ key, ...(PROVIDERS[key] as Provider) }));

const plain = (url: unknown) =>
  String(url || "")
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase();
export function isOfficial(kind: string, url: unknown) {
  const provider = PROVIDERS[kind];
  return !!provider?.official && plain(url) === plain(provider.url);
}
