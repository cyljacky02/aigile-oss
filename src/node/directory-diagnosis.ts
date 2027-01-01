// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// npm run ad:check 用：把設定、DNS、每一台 DC 的連線、TLS、服務帳號和屬性都試一次，說出壞在哪一步
import { closeClient, type LdapClient } from "./directory-connection.ts";
import {
  isNonRetryable,
  NonRetryableDirectoryError,
  sanitizeDirectoryError,
} from "./directory-errors.ts";
import { validateDiagnosticAttributes } from "./directory-identity.ts";
import { directoryAdapter } from "./directory-ldaps.ts";
import {
  loadRuntime,
  type DirectoryEnvironment,
  type DirectoryOptions,
  type DirectoryRuntime,
} from "./directory-runtime.ts";
import type { Controller } from "./directory-srv.ts";

interface Stage {
  /** undefined：還沒做到；null：這個模式沒有這一步；unverified：做了但沒有資料可以確認 */
  ok: boolean | "unverified" | null | undefined;
  error?: string;
  code?: string;
  reason?: string;
  sampleCount?: number;
}
type StageName = "connect" | "tls" | "bind" | "search" | "attributes";

async function diagnoseDc(
  {
    config,
    classifyServiceError,
    extraLoginAttribute,
    openClient,
    serviceBindAndSearch,
    userFilters,
  }: DirectoryRuntime,
  dc: Controller,
  deadline: number,
) {
  const stages: Record<StageName, Stage> = {
    connect: { ok: undefined },
    tls: { ok: config.protocol === "ldap" ? null : undefined },
    bind: { ok: undefined },
    search: { ok: undefined },
    attributes: { ok: undefined },
  };
  let client: LdapClient | null = null;
  try {
    client = await openClient(dc, deadline, {
      onConnect: () => {
        stages.connect = { ok: true };
      },
      onTls: () => {
        stages.tls = { ok: true };
      },
    });

    const { searchEntries } = await serviceBindAndSearch(
      client,
      userFilters(),
      deadline,
      {
        sizeLimit: 1,
        allowSizeLimitExceeded: true,
        onBind: () => {
          stages.bind = { ok: true };
        },
      },
    );
    stages.search = { ok: true, sampleCount: searchEntries.length };

    if (searchEntries.length === 0) {
      stages.attributes = {
        ok: "unverified",
        reason:
          "No matching user entries returned under AD_BASE_DN to verify required attributes",
      };
    } else {
      try {
        validateDiagnosticAttributes(searchEntries[0], extraLoginAttribute);
      } catch (error) {
        throw isNonRetryable(error)
          ? error
          : new NonRetryableDirectoryError(
              `Service account cannot read required directory attributes: ${(error as Error).message}`,
              "AD_ATTRIBUTE_READ_FAILED",
            );
      }
      stages.attributes = { ok: true };
    }

    return {
      host: dc.host,
      port: dc.port,
      ok: true,
      stages,
      stopFailover: false,
    };
  } catch (error) {
    const classified = classifyServiceError(error);
    const safe = sanitizeDirectoryError(classified, [config.bindPassword]);
    const failed: Stage = {
      ok: false,
      error: safe.message,
      ...(safe.code ? { code: safe.code } : {}),
    };
    // 第一個沒有完成的步驟，就是壞掉的那一步
    if (stages.connect.ok !== true) stages.connect = failed;
    else if (config.protocol !== "ldap" && stages.tls.ok !== true)
      stages.tls = failed;
    else if (stages.bind.ok !== true) stages.bind = failed;
    else if (stages.search.ok !== true) stages.search = failed;
    else stages.attributes = failed;
    return {
      host: dc.host,
      port: dc.port,
      ok: false,
      stages,
      error: safe.message,
      code: safe.code || null,
      stopFailover: isNonRetryable(classified),
    };
  } finally {
    if (client) await closeClient(client);
  }
}

export async function diagnoseDirectory(
  env: DirectoryEnvironment,
  options: DirectoryOptions = {},
) {
  const runtime = await loadRuntime(env, options);
  if (!runtime) {
    return {
      enabled: false,
      ok: false,
      error:
        "Directory sign-in is disabled (set AD_ENABLED=true or AD_LDAPS_URL)",
    };
  }
  const { config, resolveCandidates, activeTargets, srvRecordName, now } =
    runtime;
  const adapter = directoryAdapter(runtime);
  const warnings: string[] = [];
  if (config.protocol === "ldap" && config.allowInsecure) {
    warnings.push(
      "Plaintext LDAP mode is enabled (AD_ALLOW_INSECURE=true). Service account and employee passwords may be transmitted in cleartext, and AD LDAP Signing policies may reject Simple Bind.",
    );
  }
  if (config.allowInsecureHttp) {
    warnings.push(
      "Insecure HTTP company sign-in is enabled (AD_ALLOW_INSECURE_HTTP=true). Browser credentials and rescue links may be transmitted in cleartext over HTTP; use only on a trusted isolated intranet.",
    );
  }

  if (config.admission === "auto" && !config.searchFilter) {
    warnings.push(
      "AD_ADMISSION=auto without AD_SEARCH_FILTER: every enabled user object under AD_BASE_DN, including service accounts, can create an account on first sign-in.",
    );
  }

  const deadline = now() + config.totalTimeoutMs;
  const summary = {
    mode: config.mode,
    protocol: config.protocol,
    discoveryMode: config.discoveryMode,
    domain: config.domain,
    dnsServers: config.dnsServers,
    srvRecord: srvRecordName,
    port: config.port,
    baseDN: config.baseDN,
    bindDN: config.bindDN,
    scope: config.scope,
    userAttribute: config.userAttribute,
    searchFilterConfigured: Boolean(config.searchFilter),
    admission: config.admission,
    caConfigured: Boolean(config.caPath),
    allowInsecureHttp: config.allowInsecureHttp,
    failoverEnabled: config.failoverEnabled,
    connectTimeoutMs: config.connectTimeoutMs,
    timeoutMs: config.timeoutMs,
    totalTimeoutMs: config.totalTimeoutMs,
  };

  let discovery;
  try {
    const resolved = await resolveCandidates(deadline, { forceRefresh: true });
    discovery = {
      ok: true,
      srvCount: resolved.srvRecords ? resolved.srvRecords.length : null,
      truncated: resolved.truncated,
      candidates: resolved.candidates,
    };
    if (resolved.truncated) {
      warnings.push(
        `DNS SRV returned ${resolved.totalUnique} unique DCs; candidate list was capped at ${resolved.candidates.length}.`,
      );
    }
  } catch (error) {
    const safe = sanitizeDirectoryError(error, [config.bindPassword]);
    return {
      enabled: true,
      ok: false,
      config: summary,
      warnings,
      discovery: {
        ok: false,
        error: safe.message,
        code: safe.code || null,
        candidates: [],
      },
      controllers: [],
      adapter,
    };
  }

  const controllers = [];
  for (const dc of activeTargets(discovery.candidates)) {
    const result = await diagnoseDc(runtime, dc, deadline);
    controllers.push(result);
    if (result.stopFailover) break;
  }

  const ok = controllers.some((controller) => controller.ok);
  if (
    ok &&
    controllers.some(
      (controller) =>
        controller.ok && controller.stages.attributes.ok === "unverified",
    )
  ) {
    warnings.push(
      "No sample user entry matched under AD_BASE_DN; readability of objectGUID, userAccountControl, and display/login attributes is UNVERIFIED.",
    );
  }
  return {
    enabled: true,
    ok,
    config: summary,
    warnings,
    discovery,
    controllers,
    adapter,
  };
}
