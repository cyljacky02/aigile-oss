// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// 找 DC：用 DNS SRV 查，結果快取一段時間；AD_DNS_SERVERS 指定了就只問那幾台
import type { LookupAddress, LookupOptions, SrvRecord } from "node:dns";
import { Resolver } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import type { DirectoryConfig } from "./directory-config.ts";
import {
  codeOf,
  runWithTimeout,
  sanitizeDirectoryError,
  withCode,
} from "./directory-errors.ts";
import { selectSrvCandidateSet, type Controller } from "./directory-srv.ts";

type Done = Parameters<LookupFunction>[2];
export type ResolveSrv = (name: string) => Promise<SrvRecord[]>;

/** 查 IPv4、IPv6，或兩種都查；有一種查到就算成功 */
async function addressesOf(
  resolver: Resolver,
  hostname: string,
  family: 0 | 4 | 6,
) {
  const results: LookupAddress[] = [];
  let firstError: unknown = null;
  if (family === 4) {
    try {
      for (const address of await resolver.resolve4(hostname))
        results.push({ address, family: 4 });
    } catch (error) {
      firstError = error;
    }
  } else if (family === 6) {
    try {
      for (const address of await resolver.resolve6(hostname))
        results.push({ address, family: 6 });
    } catch (error) {
      firstError = error;
    }
  } else {
    const [v4, v6] = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    if (v4.status === "fulfilled") {
      for (const address of v4.value) results.push({ address, family: 4 });
    } else {
      firstError = v4.reason;
    }
    if (v6.status === "fulfilled") {
      for (const address of v6.value) results.push({ address, family: 6 });
    } else if (!firstError) {
      firstError = v6.reason;
    }
  }
  return { results, firstError };
}

/** 給 net.connect 的 lookup：不經過系統的 DNS 設定 */
function createCustomDnsLookup(resolver: Resolver): LookupFunction {
  return (
    hostname: string,
    given: LookupOptions | number | Done,
    maybeDone?: Done,
  ) => {
    // dns.lookup 的三種寫法都收：(名稱, done)、(名稱, 4, done)、(名稱, 選項, done)
    const done = (typeof given === "function" ? given : maybeDone) as Done;
    const options: LookupOptions =
      typeof given === "number"
        ? { family: given }
        : typeof given === "object" && given !== null
          ? given
          : {};
    const family =
      options.family === 4 || options.family === 6 ? options.family : 0;
    const all = Boolean(options.all);

    const ipVersion = isIP(hostname);
    if (ipVersion) {
      queueMicrotask(() => {
        if (all) done(null, [{ address: hostname, family: ipVersion }]);
        else done(null, hostname, ipVersion);
      });
      return;
    }

    (async () => {
      const { results, firstError } = await addressesOf(
        resolver,
        hostname,
        family,
      );
      if (results.length === 0) {
        const code = String(codeOf(firstError) || "ENOTFOUND");
        done(withCode(`getaddrinfo ENOTFOUND ${hostname}`, code), "");
        return;
      }
      if (all) done(null, results);
      else done(null, results[0].address, results[0].family);
    })().catch((error) => done(error, ""));
  };
}

/** 沒有指定 DNS 伺服器是 null，照系統的設定 */
export function createIsolatedDnsResolver(
  dnsServers: string[] | null,
  timeoutMs: number,
) {
  if (!dnsServers?.length) return null;
  const resolver = new Resolver({
    timeout: Math.min(timeoutMs, 5000),
    tries: 1,
  });
  resolver.setServers(dnsServers);
  return {
    resolveSrv: (name: string) => resolver.resolveSrv(name),
    lookup: createCustomDnsLookup(resolver),
  };
}

export interface Resolution {
  candidates: Controller[];
  fromCache: boolean;
  /** 太多台，只拿了前面幾台 */
  truncated: boolean;
  totalUnique: number;
  /** 直接指定主機時沒有 */
  srvRecords: SrvRecord[] | null;
}

export function createSrvDiscovery({
  config,
  resolveSrv,
  now,
  random,
  srvCacheTtlMs,
  maxSrvCandidates,
  remainingMs,
}: {
  config: DirectoryConfig;
  resolveSrv: ResolveSrv;
  now(): number;
  random(): number;
  srvCacheTtlMs: number;
  maxSrvCandidates: number;
  remainingMs(deadline: number): number;
}) {
  const srvRecordName = config.domain
    ? `_ldap._tcp.dc._msdcs.${config.domain}`
    : null;
  let srvCache: { records: SrvRecord[]; expiresAt: number } | null = null;
  const select = (records: SrvRecord[]) =>
    selectSrvCandidateSet(records, {
      port: config.port,
      random,
      maxCandidates: maxSrvCandidates,
    });

  async function resolveCandidates(
    deadline: number,
    { forceRefresh = false } = {},
  ): Promise<Resolution> {
    // 自動模式一定有網域（directory-config.ts），所以一定有 srvRecordName
    if (config.discoveryMode === "manual" || !srvRecordName) {
      const candidates = config.hosts.map((host) => ({
        host,
        port: config.port,
      }));
      return {
        candidates,
        fromCache: false,
        truncated: false,
        totalUnique: candidates.length,
        srvRecords: null,
      };
    }

    if (!forceRefresh && srvCache && now() < srvCache.expiresAt) {
      const selected = select(srvCache.records);
      if (selected.candidates.length > 0) {
        return { ...selected, fromCache: true, srvRecords: srvCache.records };
      }
    }

    const stepMs = Math.min(config.connectTimeoutMs, remainingMs(deadline));
    let records;
    try {
      records = await runWithTimeout(
        () => resolveSrv(srvRecordName),
        stepMs,
        null,
        "AD DNS SRV lookup timed out",
      );
    } catch (error) {
      throw sanitizeDirectoryError(error, [config.bindPassword]);
    }

    const selected = select(records);
    if (selected.candidates.length === 0) {
      srvCache = null;
      throw withCode(
        "AD DNS SRV lookup returned no usable domain controllers",
        "AD_NO_DC",
      );
    }
    srvCache = { records, expiresAt: now() + srvCacheTtlMs };
    return { ...selected, fromCache: false, srvRecords: records };
  }

  return { srvRecordName, resolveCandidates };
}
