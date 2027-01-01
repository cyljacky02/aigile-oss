// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// 可配置式 LDAP／Active Directory 設定：讀 AD_* 環境變數，檢查有沒有衝突，也收舊格式（AD_LDAPS_URL）
import path from "node:path";
import {
  CONTROL_CHARS,
  normalizeHostname,
  parseBool,
  parseDnsServers,
  parsePositiveInt,
  rawValue,
  trimmedValue,
  type Environment,
} from "./directory-env.ts";

const DIRECTORY_ENV_KEYS = Object.freeze([
  "AD_ENABLED",
  "AD_ADMISSION",
  "AD_PROTOCOL",
  "AD_DISCOVERY_MODE",
  "AD_DOMAIN",
  "AD_DNS_SERVERS",
  "AD_DIRECTORY_SCOPE",
  "AD_HOST",
  "AD_HOSTS",
  "AD_PORT",
  "AD_BIND_DN",
  "AD_BIND_PASSWORD",
  "AD_BASE_DN",
  "AD_USER_ATTRIBUTE",
  "AD_SEARCH_FILTER",
  "AD_ALLOW_INSECURE",
  "AD_ALLOW_INSECURE_HTTP",
  "AD_TLS_CA_PATH",
  "AD_CONNECT_TIMEOUT",
  "AD_TIMEOUT",
  "AD_TOTAL_TIMEOUT",
  "AD_FAILOVER_ENABLED",
  "AD_LDAPS_URL",
  "AD_CA_FILE",
]);

const DEFAULT_PORTS = Object.freeze({ ldap: 389, starttls: 389, ldaps: 636 });
type Protocol = keyof typeof DEFAULT_PORTS;
const isProtocol = (value: string): value is Protocol =>
  Object.hasOwn(DEFAULT_PORTS, value);
/** 沒有設 AD_* 也可能連 env 都沒給 */
type MaybeEnvironment = Environment | null | undefined;
const LDAP_ATTR = /^(?:[A-Za-z][A-Za-z0-9-]{0,63}|\d+(?:\.\d+)+)$/;

function parseLegacyUrl(raw: string) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    // 下面一起說明格式
  }
  if (
    url?.protocol !== "ldaps:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["", "/"].includes(url.pathname)
  ) {
    throw new Error("AD_LDAPS_URL must be ldaps://host[:port]");
  }
  const host = normalizeHostname(url.hostname, "AD_LDAPS_URL");
  const port = url.port ? Number(url.port) : 636;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      "AD_LDAPS_URL must specify a valid port between 1 and 65535",
    );
  }
  return { host, port };
}

function validateSearchFilterSyntax(raw: string) {
  if (CONTROL_CHARS.test(raw))
    throw new Error("AD_SEARCH_FILTER must not contain control characters");
  const trimmed = raw.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) {
    throw new Error(
      "AD_SEARCH_FILTER must be a parenthesized RFC 4515 LDAP filter",
    );
  }
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth < 0)
        throw new Error("AD_SEARCH_FILTER has unbalanced parentheses");
      if (depth === 0 && i !== trimmed.length - 1) {
        throw new Error(
          "AD_SEARCH_FILTER must be a single RFC 4515 LDAP filter expression",
        );
      }
    }
  }
  if (depth !== 0)
    throw new Error("AD_SEARCH_FILTER has unbalanced parentheses");
  if (trimmed === "()" || /^\([&|!]\)$/.test(trimmed)) {
    throw new Error("AD_SEARCH_FILTER must not be empty");
  }
  return trimmed;
}

export function hasDirectoryEnv(env: MaybeEnvironment) {
  if (!env) return false;
  return DIRECTORY_ENV_KEYS.some((key) => rawValue(env, key) !== undefined);
}

export function isDirectorySignInEnabled(env: MaybeEnvironment) {
  if (!env) return false;
  const enabled = parseBool(env, "AD_ENABLED", undefined);
  if (enabled !== undefined) return enabled;
  return rawValue(env, "AD_LDAPS_URL") !== undefined;
}

export function isDirectoryInsecureHttpAllowed(env: MaybeEnvironment) {
  if (!env || !isDirectorySignInEnabled(env)) return false;
  return parseBool(env, "AD_ALLOW_INSECURE_HTTP", false);
}

export interface TimeoutOptions {
  connectTimeoutMs?: number;
  timeoutMs?: number;
  totalTimeoutMs?: number;
}
export type DirectoryConfig = NonNullable<
  ReturnType<typeof parseDirectoryConfig>
>;

/** 沒有設定、或關掉了，是 null */
export function parseDirectoryConfig(
  env: MaybeEnvironment,
  options: TimeoutOptions = {},
) {
  if (!env || !hasDirectoryEnv(env)) return null;

  const explicitEnabled = parseBool(env, "AD_ENABLED", undefined);
  if (explicitEnabled === false) return null;

  const rawLegacyUrl = rawValue(env, "AD_LDAPS_URL");
  const isLegacyOnly =
    explicitEnabled === undefined && rawLegacyUrl !== undefined;

  if (explicitEnabled === undefined && rawLegacyUrl === undefined) {
    const present = DIRECTORY_ENV_KEYS.filter(
      (key) => rawValue(env, key) !== undefined,
    );
    throw new Error(
      `Partial AD configuration detected (${present.join(", ")}); set AD_ENABLED=true to enable directory sign-in or AD_ENABLED=false to disable it`,
    );
  }

  const legacy =
    rawLegacyUrl !== undefined ? parseLegacyUrl(rawLegacyUrl) : null;

  const rawProtocol = trimmedValue(env, "AD_PROTOCOL");
  const protocol = rawProtocol ? rawProtocol.toLowerCase() : "ldaps";
  if (!isProtocol(protocol)) {
    throw new Error("AD_PROTOCOL must be one of ldap, ldaps, starttls");
  }
  if (legacy && protocol !== "ldaps") {
    throw new Error("AD_PROTOCOL conflicts with AD_LDAPS_URL (expected ldaps)");
  }

  const rawDiscovery = trimmedValue(env, "AD_DISCOVERY_MODE");
  const discoveryMode = rawDiscovery
    ? rawDiscovery.toLowerCase()
    : legacy
      ? "manual"
      : "auto";
  if (discoveryMode !== "auto" && discoveryMode !== "manual") {
    throw new Error("AD_DISCOVERY_MODE must be auto or manual");
  }
  if (legacy && discoveryMode !== "manual") {
    throw new Error(
      "AD_DISCOVERY_MODE conflicts with AD_LDAPS_URL (expected manual)",
    );
  }

  const rawDomain = trimmedValue(env, "AD_DOMAIN");
  const rawHost = rawValue(env, "AD_HOST");
  const rawHosts = rawValue(env, "AD_HOSTS");

  if (rawHost !== undefined && rawHosts !== undefined) {
    throw new Error("Set either AD_HOST or AD_HOSTS, not both");
  }

  let domain: string | null = null;
  let hosts: string[] = [];
  if (discoveryMode === "auto") {
    if (rawHost !== undefined || rawHosts !== undefined) {
      throw new Error(
        "AD_HOST and AD_HOSTS cannot be used when AD_DISCOVERY_MODE=auto",
      );
    }
    if (!rawDomain)
      throw new Error("AD_DISCOVERY_MODE=auto requires AD_DOMAIN");
    domain = normalizeHostname(rawDomain, "AD_DOMAIN", { allowIp: false });
  } else {
    if (rawDomain !== undefined) {
      throw new Error("AD_DOMAIN conflicts with manual discovery mode");
    }
    if (rawHost !== undefined) {
      hosts = [normalizeHostname(rawHost, "AD_HOST")];
    } else if (rawHosts !== undefined) {
      const parts = rawHosts.split(",");
      if (parts.length === 0)
        throw new Error("AD_HOSTS must contain at least one host");
      const seen = new Set<string>();
      for (const part of parts) {
        if (!part.trim())
          throw new Error("AD_HOSTS must not contain empty entries");
        const host = normalizeHostname(part, "AD_HOSTS");
        if (!seen.has(host)) {
          seen.add(host);
          hosts.push(host);
        }
      }
    } else if (legacy) {
      hosts = [legacy.host];
    } else {
      throw new Error("AD_DISCOVERY_MODE=manual requires AD_HOST or AD_HOSTS");
    }

    if (legacy) {
      if (hosts.length !== 1 || hosts[0] !== legacy.host) {
        throw new Error("AD_HOST/AD_HOSTS conflicts with AD_LDAPS_URL host");
      }
    }
  }

  const explicitPort =
    rawValue(env, "AD_PORT") !== undefined
      ? parsePositiveInt(env, "AD_PORT", 0, 65535)
      : undefined;
  if (legacy && explicitPort !== undefined && explicitPort !== legacy.port) {
    throw new Error("AD_PORT conflicts with AD_LDAPS_URL port");
  }
  const port = explicitPort ?? legacy?.port ?? DEFAULT_PORTS[protocol];

  const allowInsecure = parseBool(env, "AD_ALLOW_INSECURE", false);
  const allowInsecureHttp = parseBool(env, "AD_ALLOW_INSECURE_HTTP", false);
  if (protocol === "ldap" && !allowInsecure) {
    throw new Error(
      "AD_PROTOCOL=ldap requires AD_ALLOW_INSECURE=true to explicitly allow plaintext Simple Bind",
    );
  }
  if (protocol !== "ldap" && allowInsecure) {
    throw new Error(
      "AD_ALLOW_INSECURE=true is only allowed with AD_PROTOCOL=ldap and never disables TLS verification",
    );
  }

  const rawCaFile = trimmedValue(env, "AD_CA_FILE");
  const rawTlsCaPath = trimmedValue(env, "AD_TLS_CA_PATH");
  if (
    rawCaFile &&
    rawTlsCaPath &&
    path.resolve(rawCaFile) !== path.resolve(rawTlsCaPath)
  ) {
    throw new Error("AD_TLS_CA_PATH conflicts with AD_CA_FILE");
  }
  const caPath =
    protocol === "ldap" ? null : (rawTlsCaPath ?? rawCaFile ?? null);
  if (protocol !== "ldap" && !caPath) {
    throw new Error(
      "Set AD_TLS_CA_PATH (or legacy AD_CA_FILE) to a readable PEM CA bundle for LDAPS/StartTLS",
    );
  }

  const baseDN = trimmedValue(env, "AD_BASE_DN");
  const bindDN = trimmedValue(env, "AD_BIND_DN");
  const bindPassword = rawValue(env, "AD_BIND_PASSWORD");
  const scope = trimmedValue(env, "AD_DIRECTORY_SCOPE");

  if (!baseDN || !baseDN.includes("=") || CONTROL_CHARS.test(baseDN)) {
    throw new Error("AD_BASE_DN must be a valid directory search base DN");
  }
  if (!bindDN || !bindDN.includes("=") || CONTROL_CHARS.test(bindDN)) {
    throw new Error("AD_BIND_DN must be a valid read-only bind DN");
  }
  if (!bindPassword || bindPassword.includes("\0")) {
    throw new Error(
      "AD_BIND_PASSWORD is required when directory sign-in is enabled",
    );
  }
  if (!scope || CONTROL_CHARS.test(scope)) {
    throw new Error(
      "AD_DIRECTORY_SCOPE is required when directory sign-in is enabled",
    );
  }

  const rawUserAttr = trimmedValue(env, "AD_USER_ATTRIBUTE");
  let userAttribute = "auto";
  if (rawUserAttr && rawUserAttr.toLowerCase() !== "auto") {
    if (!LDAP_ATTR.test(rawUserAttr)) {
      throw new Error(
        "AD_USER_ATTRIBUTE must be auto or a valid LDAP attribute name",
      );
    }
    userAttribute = rawUserAttr;
  }

  // invite：沿用邀請或管理員連結；auto：通過 AD_BASE_DN／AD_SEARCH_FILTER 與密碼驗證的人首登即建立帳號
  const admission = (
    trimmedValue(env, "AD_ADMISSION") || "invite"
  ).toLowerCase();
  if (admission !== "invite" && admission !== "auto")
    throw new Error("AD_ADMISSION must be invite or auto");

  const rawSearchFilter = rawValue(env, "AD_SEARCH_FILTER");
  const searchFilter =
    rawSearchFilter !== undefined && rawSearchFilter.trim() !== ""
      ? validateSearchFilterSyntax(rawSearchFilter)
      : null;

  const baseDefaultTimeout = options.timeoutMs ?? (isLegacyOnly ? 3000 : 5000);
  const connectTimeoutMs = parsePositiveInt(
    env,
    "AD_CONNECT_TIMEOUT",
    options.connectTimeoutMs ?? baseDefaultTimeout,
  );
  const timeoutMs = parsePositiveInt(env, "AD_TIMEOUT", baseDefaultTimeout);
  const defaultTotalTimeout =
    options.totalTimeoutMs ??
    (options.timeoutMs !== undefined
      ? Math.max(options.timeoutMs * 3, options.timeoutMs)
      : 15_000);
  const totalTimeoutMs = parsePositiveInt(
    env,
    "AD_TOTAL_TIMEOUT",
    defaultTotalTimeout,
  );
  const failoverEnabled = parseBool(env, "AD_FAILOVER_ENABLED", true);
  const dnsServers = parseDnsServers(env);

  return {
    mode: isLegacyOnly ? "legacy" : "configured",
    protocol,
    discoveryMode,
    domain,
    dnsServers,
    hosts,
    port,
    baseDN,
    bindDN,
    bindPassword,
    scope,
    userAttribute,
    searchFilter,
    admission,
    allowInsecure,
    allowInsecureHttp,
    caPath,
    connectTimeoutMs,
    timeoutMs,
    totalTimeoutMs,
    failoverEnabled,
  };
}
