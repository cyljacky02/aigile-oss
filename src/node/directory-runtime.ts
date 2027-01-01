// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// 登入（directory-ldaps.ts）和診斷（directory-diagnosis.ts）共用的準備：讀設定、載入憑證和 ldapts、組查詢條件
import { resolveSrv as dnsResolveSrv } from "node:dns/promises";
import type { Filter } from "ldapts";
import {
  parseDirectoryConfig,
  type TimeoutOptions,
} from "./directory-config.ts";
import { loadTrustedCa } from "./directory-connection.ts";
import {
  createIsolatedDnsResolver,
  createSrvDiscovery,
  type ResolveSrv,
} from "./directory-dns.ts";
import { BASE_ATTRIBUTES, guidOctets } from "./directory-identity.ts";
import { createDirectorySearch } from "./directory-search.ts";
import type { Controller } from "./directory-srv.ts";

const DEFAULT_SRV_CACHE_TTL_MS = 60_000;

/** 除了逾時，其他只有測試會換 */
export interface DirectoryOptions extends TimeoutOptions {
  now?(): number;
  random?(): number;
  resolveSrv?: ResolveSrv;
  srvCacheTtlMs?: number;
  maxSrvCandidates?: number;
  onDiagnostic?(event: Record<string, unknown>): void;
}
export type DirectoryEnvironment = Parameters<typeof parseDirectoryConfig>[0];
export type DirectoryRuntime = NonNullable<
  Awaited<ReturnType<typeof loadRuntime>>
>;

/** 沒有開公司登入是 null */
export async function loadRuntime(
  env: DirectoryEnvironment,
  options: DirectoryOptions = {},
) {
  const config = parseDirectoryConfig(env, options);
  if (!config) return null;

  // 只有明文模式沒有 caPath（directory-config.ts）
  const ca = config.caPath === null ? null : await loadTrustedCa(config.caPath);

  // 選用的套件：沒有裝的站，其他功能照常
  let ldap: typeof import("ldapts");
  try {
    ldap = await import("ldapts");
  } catch {
    throw new Error(
      "Directory sign-in requires ldapts. Run npm ci with optional dependencies enabled.",
    );
  }
  const { EqualityFilter, FilterParser, InvalidCredentialsError } = ldap;

  let extraFilter: Filter | null = null;
  if (config.searchFilter) {
    try {
      extraFilter = FilterParser.parseString(config.searchFilter);
    } catch {
      throw new Error("AD_SEARCH_FILTER is not a valid RFC 4515 LDAP filter");
    }
  }

  const equals = (attribute: string, value: string | Buffer) =>
    new EqualityFilter({ attribute, value });
  const extraLoginAttribute =
    config.userAttribute === "auto" ? null : config.userAttribute;
  const searchAttributes = extraLoginAttribute
    ? Array.from(new Set([...BASE_ATTRIBUTES, extraLoginAttribute]))
    : BASE_ATTRIBUTES;

  const now = options.now ?? (() => Date.now());
  const remainingMs = (deadline: number) => Math.max(0, deadline - now());
  const activeTargets = (candidates: Controller[]) =>
    config.failoverEnabled ? candidates : candidates.slice(0, 1);

  const isolatedDns = createIsolatedDnsResolver(
    config.dnsServers,
    config.connectTimeoutMs,
  );
  const discovery = createSrvDiscovery({
    config,
    resolveSrv: options.resolveSrv ?? isolatedDns?.resolveSrv ?? dnsResolveSrv,
    now,
    random: options.random ?? Math.random,
    srvCacheTtlMs: options.srvCacheTtlMs ?? DEFAULT_SRV_CACHE_TTL_MS,
    maxSrvCandidates: options.maxSrvCandidates ?? 64,
    remainingMs,
  });
  const search = createDirectorySearch({
    config,
    ca,
    ldap,
    searchAttributes,
    extraLoginAttribute,
    remainingMs,
    customLookup: isolatedDns?.lookup ?? null,
  });

  /** 是人的使用者，而且符合 AD_SEARCH_FILTER */
  function userFilters() {
    const filters: Filter[] = [
      equals("objectCategory", "person"),
      equals("objectClass", "user"),
    ];
    if (extraFilter) filters.push(extraFilter);
    return filters;
  }
  function loginFilters(login: string) {
    const attribute =
      extraLoginAttribute ??
      (login.includes("@") ? "userPrincipalName" : "sAMAccountName");
    return [...userFilters(), equals(attribute, login)];
  }
  /** 生命週期查詢不套用 AD_SEARCH_FILTER 或可變登入屬性 */
  const idFilters = (id: string) => [
    equals("objectCategory", "person"),
    equals("objectClass", "user"),
    equals("objectGUID", guidOctets(id)),
  ];

  return {
    config,
    ...discovery,
    ...search,
    activeTargets,
    extraLoginAttribute,
    idFilters,
    isWrongPassword: (error: unknown) =>
      error instanceof InvalidCredentialsError,
    loginFilters,
    now,
    onDiagnostic: options.onDiagnostic ?? null,
    remainingMs,
    userFilters,
  };
}
