// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// 讀 AD_* 環境變數的一格：文字、true／false、正整數、主機名稱、DNS 伺服器
import { isIP } from "node:net";

export type Environment = Record<string, string | undefined>;

const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
// eslint-disable-next-line no-control-regex -- 就是要找控制字元
export const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/** 空白的當作沒設 */
export function rawValue(env: Environment, key: string) {
  const value = env[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function trimmedValue(env: Environment, key: string) {
  const value = rawValue(env, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseBool<Default extends boolean | undefined>(
  env: Environment,
  key: string,
  defaultValue: Default,
): boolean | Default {
  const raw = rawValue(env, key);
  if (raw === undefined) return defaultValue;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "true") return true;
  if (lowered === "false") return false;
  throw new Error(`${key} must be true or false`);
}

export function parsePositiveInt(
  env: Environment,
  key: string,
  defaultValue: number,
  max = 600_000,
) {
  const raw = rawValue(env, key);
  if (raw === undefined) return defaultValue;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed))
    throw new Error(`${key} must be a positive integer`);
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${key} must be an integer between 1 and ${max}`);
  }
  return value;
}

/** 回傳小寫、沒有結尾句點的名稱或 IP */
export function normalizeHostname(
  raw: string,
  varName: string,
  { allowIp = true } = {},
) {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    CONTROL_CHARS.test(trimmed) ||
    /\s/.test(trimmed) ||
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    trimmed.includes("@") ||
    trimmed.includes("*")
  ) {
    throw new Error(
      `${varName} must be a valid host without scheme, port or path`,
    );
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1);
    if (allowIp && isIP(inner) === 6) return inner.toLowerCase();
    throw new Error(`${varName} must be a valid host`);
  }
  if (isIP(trimmed)) {
    if (!allowIp)
      throw new Error(
        `${varName} must be a DNS domain name, not an IP address`,
      );
    return trimmed.toLowerCase();
  }
  if (trimmed.includes(":")) {
    throw new Error(`${varName} must not include a port; use AD_PORT instead`);
  }
  const stripped = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  if (!stripped || stripped.length > 253)
    throw new Error(`${varName} must be a valid DNS host`);
  const labels = stripped.split(".");
  if (labels.some((label) => !HOST_LABEL.test(label))) {
    throw new Error(`${varName} must be a valid DNS host`);
  }
  return stripped.toLowerCase();
}

function normalizeDnsServer(raw: string) {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    CONTROL_CHARS.test(trimmed) ||
    /\s/.test(trimmed) ||
    trimmed.includes("://") ||
    trimmed.includes("/")
  ) {
    throw new Error(
      "AD_DNS_SERVERS must be a comma-separated list of IP addresses (optional :port)",
    );
  }
  const parsePort = (portText: string) => {
    if (!/^\d+$/.test(portText))
      throw new Error(
        "AD_DNS_SERVERS port must be an integer between 1 and 65535",
      );
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(
        "AD_DNS_SERVERS port must be an integer between 1 and 65535",
      );
    }
    return port;
  };
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close < 0)
      throw new Error("AD_DNS_SERVERS contains an invalid IPv6 address");
    const ip = trimmed.slice(1, close);
    if (isIP(ip) !== 6)
      throw new Error("AD_DNS_SERVERS contains an invalid IPv6 address");
    const rest = trimmed.slice(close + 1);
    if (!rest) return ip.toLowerCase();
    if (!rest.startsWith(":"))
      throw new Error("AD_DNS_SERVERS contains an invalid IPv6:port entry");
    return `[${ip.toLowerCase()}]:${parsePort(rest.slice(1))}`;
  }
  if (isIP(trimmed)) return trimmed.toLowerCase();
  const colon = trimmed.lastIndexOf(":");
  if (colon > 0 && trimmed.indexOf(":") === colon) {
    const ip = trimmed.slice(0, colon);
    const portText = trimmed.slice(colon + 1);
    if (isIP(ip) === 4) return `${ip}:${parsePort(portText)}`;
  }
  throw new Error(
    "AD_DNS_SERVERS entries must be IPv4 or IPv6 addresses (optional :port)",
  );
}

export function parseDnsServers(env: Environment) {
  const raw = rawValue(env, "AD_DNS_SERVERS");
  if (raw === undefined) return null;
  const parts = raw.split(",");
  const servers: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (!part.trim())
      throw new Error("AD_DNS_SERVERS must not contain empty entries");
    const normalized = normalizeDnsServer(part);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      servers.push(normalized);
    }
  }
  if (servers.length === 0)
    throw new Error("AD_DNS_SERVERS must contain at least one IP address");
  return servers;
}
