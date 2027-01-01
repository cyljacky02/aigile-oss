// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// 用服務帳號在一台 DC 搜尋。設定錯誤、權限不足這類換一台也一樣的，標成不再重試
import type { LookupFunction } from "node:net";
import type { Filter } from "ldapts";
import type { DirectoryConfig } from "./directory-config.ts";
import {
  closeClient,
  createConnector,
  type Ldap,
  type LdapClient,
} from "./directory-connection.ts";
import {
  isNonRetryable,
  NonRetryableDirectoryError,
  runWithTimeout,
} from "./directory-errors.ts";
import { readIdentity } from "./directory-identity.ts";
import type { Controller } from "./directory-srv.ts";

type ErrorType = abstract new (...args: never[]) => Error;
interface SearchOptions {
  sizeLimit?: number;
  /** 只要看得到一筆就好，後面還有沒關係（診斷用） */
  allowSizeLimitExceeded?: boolean;
  onBind?: (() => void) | null;
}

export function createDirectorySearch({
  config,
  ca,
  ldap,
  searchAttributes,
  extraLoginAttribute,
  remainingMs,
  customLookup = null,
}: {
  config: DirectoryConfig;
  ca: string | null;
  ldap: Ldap;
  searchAttributes: string[];
  extraLoginAttribute: string | null;
  remainingMs(deadline: number): number;
  customLookup?: LookupFunction | null;
}) {
  const openClient = createConnector({
    config,
    ca,
    ldap,
    remainingMs,
    customLookup,
  });

  // 單一對照表將不可重試的服務帳號／目錄設定／截斷錯誤統一轉為 NonRetryableDirectoryError
  const nonRetryableServiceRules: [ErrorType[], string, string][] = [
    [
      [ldap.InvalidCredentialsError],
      "AD service account credentials rejected (InvalidCredentials)",
      "AD_SERVICE_AUTH_FAILED",
    ],
    [
      [ldap.StrongAuthRequiredError, ldap.ConfidentialityRequiredError],
      config.protocol === "ldap"
        ? "AD rejected plaintext bind (domain policy may require LDAP Signing or TLS)"
        : "AD rejected bind due to authentication strength or confidentiality policy",
      "AD_STRONG_AUTH_REQUIRED",
    ],
    [
      [ldap.InsufficientAccessError],
      "AD service account lacks required directory permissions",
      "AD_INSUFFICIENT_ACCESS",
    ],
    [
      [
        ldap.NoSuchObjectError,
        ldap.InvalidDNSyntaxError,
        ldap.InvalidSyntaxError,
      ],
      "AD search base DN or directory configuration is invalid",
      "AD_CONFIG_ERROR",
    ],
    [
      [ldap.SizeLimitExceededError],
      "AD search exceeded size limit; result set is incomplete",
      "AD_SIZE_LIMIT_EXCEEDED",
    ],
    [
      [
        ldap.InappropriateAuthError,
        ldap.AuthMethodNotSupportedError,
        ldap.UnwillingToPerformError,
        ldap.ConstraintViolationError,
      ],
      "AD rejected service account operation",
      "AD_SERVICE_REJECTED",
    ],
  ];

  function classifyServiceError(error: unknown) {
    if (isNonRetryable(error)) return error;
    for (const [types, message, code] of nonRetryableServiceRules) {
      if (types.some((Type) => error instanceof Type)) {
        return new NonRetryableDirectoryError(message, code);
      }
    }
    return error;
  }

  async function serviceBindAndSearch(
    client: LdapClient,
    filters: Filter[],
    deadline: number,
    {
      sizeLimit = 2,
      allowSizeLimitExceeded = false,
      onBind = null,
    }: SearchOptions = {},
  ) {
    const bindStepMs = Math.min(config.timeoutMs, remainingMs(deadline));
    await runWithTimeout(
      () => client.bind(config.bindDN, config.bindPassword),
      bindStepMs,
      () => closeClient(client),
      "AD service bind timed out",
    );
    onBind?.();
    client._lastSearchStatus = null;
    const searchStepMs = Math.min(config.timeoutMs, remainingMs(deadline));
    const result = await runWithTimeout(
      () =>
        client.search(config.baseDN, {
          scope: "sub",
          sizeLimit,
          timeLimit: Math.max(1, Math.ceil(searchStepMs / 1000)),
          attributes: searchAttributes,
          explicitBufferAttributes: ["objectGUID", "objectguid", "OBJECTGUID"],
          filter: new ldap.AndFilter({ filters }),
        }),
      searchStepMs,
      () => closeClient(client),
      "AD search timed out",
    );
    if (
      !allowSizeLimitExceeded &&
      client._lastSearchStatus === ldap.MessageResponseStatus.SizeLimitExceeded
    ) {
      throw new NonRetryableDirectoryError(
        "AD search exceeded size limit; result set is incomplete",
        "AD_SIZE_LIMIT_EXCEEDED",
      );
    }
    return result;
  }

  /** 沒有這個人是 null */
  async function searchOnDc(
    dc: Controller,
    filters: Filter[],
    deadline: number,
  ) {
    const client = await openClient(dc, deadline);
    try {
      const { searchEntries } = await serviceBindAndSearch(
        client,
        filters,
        deadline,
        { sizeLimit: 2 },
      );
      // AD 可能附上其他命名內容的轉介，只採用設定範圍內回傳的項目。多筆符合時拒絕，不任選一人。
      if (searchEntries.length > 1) {
        throw new NonRetryableDirectoryError(
          "AD search matched multiple identities",
          "AD_AMBIGUOUS_IDENTITY",
        );
      }
      if (searchEntries.length === 0) return null;
      try {
        return readIdentity(searchEntries[0], extraLoginAttribute);
      } catch (error) {
        throw new NonRetryableDirectoryError(
          (error as Error).message,
          "AD_MALFORMED_IDENTITY",
        );
      }
    } catch (error) {
      throw classifyServiceError(error);
    } finally {
      await closeClient(client);
    }
  }

  return { classifyServiceError, openClient, serviceBindAndSearch, searchOnDc };
}
