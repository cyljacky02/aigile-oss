// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// 一條到 DC 的連線：LDAPS、StartTLS 或明文。加密失敗就失敗，不自動降級；升級過的連線斷了也不准重連成明文
import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import net, { isIP, type LookupFunction } from "node:net";
import tls, { createSecureContext } from "node:tls";
import type { Client } from "ldapts";
import type { DirectoryConfig } from "./directory-config.ts";
import { runWithTimeout, timedOut, withCode } from "./directory-errors.ts";
import type { Controller } from "./directory-srv.ts";

const PEM_CERT_BLOCK =
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

export type Ldap = typeof import("ldapts");
/** ldapts 的連線，加上它沒有公開、但要看著的部分（見 makeClient） */
export interface LdapClient extends Pick<
  Client,
  "bind" | "search" | "startTLS" | "unbind" | "isConnected"
> {
  _connect(): Promise<void>;
  _send?(message: unknown): Promise<{ status?: number } | undefined>;
  startTLSUpgraded: boolean;
  socket?: net.Socket & { encrypted?: boolean };
  /** 這裡加的：StartTLS 升級完成，之後只准走加密的連線 */
  _requireEncryptedSend: boolean;
  /** 這裡加的：上次搜尋的 LDAP 狀態碼 */
  _lastSearchStatus: number | null;
}
/** 診斷用：做到哪一步 */
interface StageHooks {
  onConnect(): void;
  onTls(): void;
}

function ldapUrlFor(protocol: string, { host, port }: Controller) {
  const scheme = protocol === "ldaps" ? "ldaps" : "ldap";
  const formattedHost = isIP(host) === 6 ? `[${host}]` : host;
  return `${scheme}://${formattedHost}:${port}`;
}

const tlsOptionsFor = (
  host: string,
  ca: string | null,
): tls.ConnectionOptions => ({
  ca: ca ?? undefined,
  rejectUnauthorized: true,
  minVersion: "TLSv1.2",
  host,
  ...(isIP(host) ? {} : { servername: host }),
});

/** 驗證 CA PEM 內每一張 X.509 憑證結構皆合法（避免 createSecureContext 靜默放行損毀 PEM） */
export async function loadTrustedCa(caPath: string) {
  try {
    const ca = await readFile(caPath, "utf8");
    const blocks = ca.match(PEM_CERT_BLOCK) ?? [];
    const beginCount = (ca.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;
    const endCount = (ca.match(/-----END CERTIFICATE-----/g) ?? []).length;
    if (
      blocks.length === 0 ||
      beginCount !== blocks.length ||
      endCount !== blocks.length
    ) {
      throw new Error("Invalid PEM certificate markers");
    }
    for (const block of blocks) {
      new X509Certificate(block);
    }
    createSecureContext({ ca });
    return ca;
  } catch {
    throw new Error(
      "AD_TLS_CA_PATH / AD_CA_FILE must point to a readable PEM CA bundle",
    );
  }
}

export async function closeClient(client: LdapClient) {
  try {
    await client.unbind();
  } catch {
    // 已經斷了
  }
  if (client.socket && !client.socket.destroyed) {
    try {
      client.socket.destroy();
    } catch {
      // 已經關了
    }
  }
}

/** AD_DNS_SERVERS 有設定時，連線用自己的 DNS 查詢 */
const socketFactories = (lookup: LookupFunction) => ({
  createConnection: ((port: number, host: string) =>
    net.connect({ port, host, lookup })) as typeof net.connect,
  createSecureConnection: ((
    ...args:
      | [upgrade: tls.ConnectionOptions]
      | [port: number, host: string, options?: tls.ConnectionOptions]
  ) => {
    // StartTLS 升級既有 socket 時 ldapts 只傳單一 options 物件；LDAPS 建新連線時傳 (port, host, tlsOptions)
    if (args.length === 1) return tls.connect(args[0]);
    const [port, host, options] = args;
    return tls.connect({ port, host, ...options, lookup });
  }) as typeof tls.connect,
});

export function createConnector({
  config,
  ca,
  ldap: { Client, SearchRequest },
  remainingMs,
  customLookup,
}: {
  config: DirectoryConfig;
  ca: string | null;
  ldap: Ldap;
  remainingMs(deadline: number): number;
  customLookup: LookupFunction | null;
}) {
  function makeClient(dc: Controller, deadline: number) {
    const remaining = remainingMs(deadline);
    if (remaining <= 0) throw timedOut("AD operation exceeded total timeout");
    const connectTimeout = Math.max(
      1,
      Math.min(config.connectTimeoutMs, remaining),
    );
    const timeout = Math.max(1, Math.min(config.timeoutMs, remaining));
    const client = new Client({
      url: ldapUrlFor(config.protocol, dc),
      connectTimeout,
      timeout,
      autoRebind: false,
      ...(customLookup ? socketFactories(customLookup) : {}),
      ...(config.protocol === "ldaps"
        ? { tlsOptions: tlsOptionsFor(dc.host, ca) }
        : {}),
    }) as unknown as LdapClient;

    // 追蹤每次搜尋的 LDAP 狀態碼（防止 ldapts 在設定 sizeLimit 時靜默吞掉 SizeLimitExceeded）
    // 並確保 StartTLS 升級後的 client 絕不會在未加密 socket 上送出任何 LDAP 訊息
    client._requireEncryptedSend = false;
    client._lastSearchStatus = null;
    if (typeof client._send === "function") {
      const send = client._send.bind(client);
      client._send = async (message) => {
        if (
          client._requireEncryptedSend &&
          (!client.startTLSUpgraded ||
            !client.isConnected ||
            client.socket?.encrypted !== true)
        )
          throw withCode(
            "StartTLS connection lost before LDAP operation; refusing plaintext fallback",
            "AD_STARTTLS_DOWNGRADE_BLOCKED",
          );
        const response = await send(message);
        if (message instanceof SearchRequest) {
          client._lastSearchStatus = response?.status ?? null;
        }
        return response;
      };
    }
    return client;
  }

  /** 連上並加密好才回傳 */
  return async function openClient(
    dc: Controller,
    deadline: number,
    stageHooks: StageHooks | null = null,
  ) {
    const client = makeClient(dc, deadline);
    try {
      const connectStep = Math.min(
        config.connectTimeoutMs,
        remainingMs(deadline),
      );
      await runWithTimeout(
        () => client._connect(),
        connectStep,
        () => closeClient(client),
        config.protocol === "ldaps"
          ? "AD LDAPS connect/TLS timed out"
          : "AD TCP connect timed out",
      );
      // 禁止 StartTLS client 在連線中斷後由 ldapts 內部（_sendBind / _ensureConnected）隱式重連明文 TCP
      if (config.protocol === "starttls") {
        client._connect = async () => {
          throw withCode(
            "StartTLS client must not reconnect on plaintext socket",
            "AD_STARTTLS_RECONNECT_BLOCKED",
          );
        };
      }
      stageHooks?.onConnect();
      if (config.protocol === "ldaps") {
        stageHooks?.onTls();
      } else if (config.protocol === "starttls") {
        const tlsStep = Math.min(config.timeoutMs, remainingMs(deadline));
        await runWithTimeout(
          () => client.startTLS(tlsOptionsFor(dc.host, ca)),
          tlsStep,
          () => closeClient(client),
          "AD StartTLS upgrade timed out",
        );
        if (!client.startTLSUpgraded || client.socket?.encrypted !== true) {
          throw new Error("AD StartTLS upgrade did not complete");
        }
        client._requireEncryptedSend = true;
        stageHooks?.onTls();
      }
      return client;
    } catch (error) {
      await closeClient(client);
      throw error;
    }
  };
}
