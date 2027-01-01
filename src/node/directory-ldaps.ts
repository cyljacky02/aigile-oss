// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// Node 的可配置式 LDAP／Active Directory 介接。支援 LDAPS、StartTLS、opt-in 明文 LDAP、DNS SRV 與 DC Failover。
// 帳密只交給一次 simple bind，不追蹤轉介、不自動重新 bind、不自動降級加密。
import type { Identity } from "../login/directory.ts";
import { closeClient } from "./directory-connection.ts";
import type { Resolution } from "./directory-dns.ts";
import {
  codeOf,
  isNonRetryable,
  NonRetryableDirectoryError,
  runWithTimeout,
  sanitizeDirectoryError,
  timedOut,
} from "./directory-errors.ts";
import { GUID } from "./directory-identity.ts";
import {
  loadRuntime,
  type DirectoryEnvironment,
  type DirectoryOptions,
  type DirectoryRuntime,
} from "./directory-runtime.ts";
import type { Controller } from "./directory-srv.ts";

/** 每一台都問過，還是不能確定 */
interface Unconfirmed {
  status: "unconfirmed";
  /** 幾台說沒有這個人 */
  absentCount: number;
  truncated: boolean;
  lastError: unknown;
  totalCandidates: number;
}
type LookupOutcome =
  | { status: "found"; entry: Identity }
  | { status: "confirmed_absent" }
  | Unconfirmed;
type Attempt<Result> =
  { ok: true; result: Result } | { ok: false; lastError: unknown };

const nameOf = ({ host, port }: Controller) => `${host}:${port}`;
/** 空的、含 NUL 的帳號或密碼不送出去：空密碼在 LDAP 是匿名登入，會「成功」 */
const isUsable = (value: unknown): value is string =>
  typeof value === "string" && !!value && !value.includes("\0");

export function directoryAdapter({
  config,
  activeTargets,
  idFilters,
  isWrongPassword,
  loginFilters,
  now,
  onDiagnostic,
  openClient,
  remainingMs,
  resolveCandidates,
  searchOnDc,
}: DirectoryRuntime) {
  /** 一台一台試，直到有一台做完。遇到不用重試的錯誤就停 */
  async function runWithFailover<Result>(
    deadline: number,
    tryDc: (dc: Controller) => Promise<Result>,
    secrets = [config.bindPassword],
  ) {
    const first = await resolveCandidates(deadline);
    async function attemptList(
      candidates: Controller[],
    ): Promise<Attempt<Result>> {
      let lastError: unknown = null;
      for (const dc of activeTargets(candidates)) {
        if (remainingMs(deadline) <= 0) {
          lastError =
            lastError ?? timedOut("AD operation exceeded total timeout");
          break;
        }
        try {
          return { ok: true, result: await tryDc(dc) };
        } catch (error) {
          if (isNonRetryable(error))
            throw sanitizeDirectoryError(error, secrets);
          lastError = error;
          onDiagnostic?.({
            event: "dc_failover",
            host: dc.host,
            port: dc.port,
            code: codeOf(error),
          });
        }
      }
      return { ok: false, lastError };
    }

    const tried = new Set(activeTargets(first.candidates).map(nameOf));
    const outcome = await attemptList(first.candidates);
    if (outcome.ok) return outcome.result;

    // 僅在啟用 failover 且快取的 SRV 候選全數在可重試階段失敗時，於剩餘總逾時預算內刷新一次 DNS SRV
    if (
      config.failoverEnabled &&
      config.discoveryMode === "auto" &&
      first.fromCache &&
      remainingMs(deadline) > 0
    ) {
      try {
        const refreshed = await resolveCandidates(deadline, {
          forceRefresh: true,
        });
        const freshCandidates = refreshed.candidates.filter(
          (dc) => !tried.has(nameOf(dc)),
        );
        const retryTargets =
          freshCandidates.length > 0 ? freshCandidates : refreshed.candidates;
        const secondOutcome = await attemptList(retryTargets);
        if (secondOutcome.ok) return secondOutcome.result;
        throw sanitizeDirectoryError(
          secondOutcome.lastError ?? outcome.lastError,
          secrets,
        );
      } catch (error) {
        throw sanitizeDirectoryError(error, secrets);
      }
    }

    throw sanitizeDirectoryError(
      outcome.lastError ?? new Error("AD directory unavailable"),
      secrets,
    );
  }

  /** 每一台都說沒有，才能確認這個人不在；有一台沒問到就不能確定 */
  async function lookupByIdAgainst(
    resolution: Resolution,
    id: string,
    deadline: number,
    { allowConfirmedAbsent = true } = {},
  ): Promise<LookupOutcome> {
    const filters = idFilters(id);
    let absentCount = 0;
    let hadFailure = false;
    let lastError: unknown = null;

    for (const dc of activeTargets(resolution.candidates)) {
      if (remainingMs(deadline) <= 0) {
        hadFailure = true;
        lastError =
          lastError ?? timedOut("AD lookupById exceeded total timeout");
        break;
      }
      try {
        const entry = await searchOnDc(dc, filters, deadline);
        if (entry) {
          if (entry.id.toLowerCase() !== id.toLowerCase()) {
            throw new NonRetryableDirectoryError(
              "AD lookupById returned mismatched objectGUID",
              "AD_MALFORMED_IDENTITY",
            );
          }
          return { status: "found", entry };
        }
        absentCount++;
      } catch (error) {
        if (isNonRetryable(error))
          throw sanitizeDirectoryError(error, [config.bindPassword]);
        hadFailure = true;
        lastError = error;
        onDiagnostic?.({
          event: "lookupById_dc_error",
          host: dc.host,
          port: dc.port,
          code: codeOf(error),
        });
      }
    }

    if (
      allowConfirmedAbsent &&
      !resolution.truncated &&
      !hadFailure &&
      absentCount === resolution.candidates.length &&
      resolution.candidates.length > 0
    ) {
      return { status: "confirmed_absent" };
    }
    return {
      status: "unconfirmed",
      absentCount,
      truncated: resolution.truncated,
      lastError,
      totalCandidates: resolution.totalUnique,
    };
  }

  function unconfirmed(id: string, outcome: Unconfirmed) {
    onDiagnostic?.({
      event: "lookupById_unconfirmed",
      id,
      absentCount: outcome.absentCount,
      totalCandidates: outcome.totalCandidates,
      truncated: outcome.truncated,
      failoverEnabled: config.failoverEnabled,
    });
    return sanitizeDirectoryError(
      outcome.lastError ??
        new Error("AD directory status unconfirmed across all candidate DCs"),
      [config.bindPassword],
    );
  }

  return {
    scope: config.scope,
    protocol: config.protocol,
    allowInsecureHttp: config.allowInsecureHttp,
    admission: config.admission,

    async lookupByLogin(login: unknown) {
      if (!isUsable(login)) return null;
      const deadline = now() + config.totalTimeoutMs;
      return runWithFailover(deadline, (dc) =>
        searchOnDc(dc, loginFilters(login), deadline),
      );
    },

    /** 帳號密碼對、而且沒有停用才回傳；不對是 null */
    async verify({ login, password }: { login: unknown; password: unknown }) {
      if (!isUsable(login) || !isUsable(password)) return null;
      const deadline = now() + config.totalTimeoutMs;
      const filters = loginFilters(login);
      const secrets = [config.bindPassword, password];

      // 搜尋與員工 bind 在同一 DC 完成；僅在員工密碼尚未送出前的連線／TLS／服務故障才允許備援至下一台 DC
      return runWithFailover(
        deadline,
        async (dc) => {
          const identity = await searchOnDc(dc, filters, deadline);
          if (!identity?.enabled) return null;

          // 建立員工 bind 連線（此時尚未送出員工密碼；若連線或 StartTLS 失敗仍可安全備援至下一台 DC 重新搜尋並 bind）
          const client = await openClient(dc, deadline);
          let passwordSent = false;
          try {
            const bindStepMs = Math.min(
              config.timeoutMs,
              remainingMs(deadline),
            );
            if (bindStepMs <= 0)
              throw timedOut("AD operation exceeded total timeout");
            // AD 接受加上大括號的 objectGUID。即使名稱或 DN 在查詢後被改掉，仍綁定同一個人。
            await runWithTimeout(
              () => {
                passwordSent = true;
                return client.bind(`{${identity.id}}`, password);
              },
              bindStepMs,
              () => closeClient(client),
              "AD employee bind timed out",
            );
            return {
              id: identity.id,
              displayName: identity.displayName,
              login: identity.login,
            };
          } catch (error) {
            if (isWrongPassword(error)) return null;
            if (passwordSent) {
              // 員工密碼已送出但結果不明（逾時／斷線／其他錯誤）：嚴禁跨 DC 重送！
              const safe = sanitizeDirectoryError(error, secrets);
              safe.nonRetryable = true;
              throw safe;
            }
            throw error;
          } finally {
            await closeClient(client);
          }
        },
        secrets,
      );
    },

    /** 確定沒有這個人才回 null；不能確定就丟錯，不然會誤停用還在職的人 */
    async lookupById(id: unknown) {
      if (typeof id !== "string" || !GUID.test(id)) return null;
      const deadline = now() + config.totalTimeoutMs;
      const first = await resolveCandidates(deadline);
      const outcome = await lookupByIdAgainst(first, id, deadline);
      if (outcome.status === "found") return outcome.entry;
      if (outcome.status === "confirmed_absent") return null;

      // 僅在啟用 failover 且快取 DC 全數故障（無任何成功查詢）時刷新一次 DNS SRV；
      // 因本次操作已有未能完成查詢的 DC，刷新後僅能確認 found（啟用／停用），絕不以查無確認不存在
      if (
        config.failoverEnabled &&
        config.discoveryMode === "auto" &&
        first.fromCache &&
        outcome.absentCount === 0 &&
        remainingMs(deadline) > 0
      ) {
        const refreshed = await resolveCandidates(deadline, {
          forceRefresh: true,
        });
        const second = await lookupByIdAgainst(refreshed, id, deadline, {
          allowConfirmedAbsent: false,
        });
        if (second.status === "found") return second.entry;
        if (second.status === "unconfirmed") throw unconfirmed(id, second);
      }

      throw unconfirmed(id, outcome);
    },
  };
}

/** 沒有開公司登入是 null */
export async function createLdapsDirectory(
  env: DirectoryEnvironment,
  options: DirectoryOptions = {},
) {
  const runtime = await loadRuntime(env, options);
  return runtime ? directoryAdapter(runtime) : null;
}
