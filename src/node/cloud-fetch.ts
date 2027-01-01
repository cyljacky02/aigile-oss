// 雲端 AI 呼叫模型用的 fetch（伺服器用）：在「真的要連線」那一層檢查位址。
// 用 http(s).request 的 lookup：DNS 查到的每個 IP 都要過 addrRestricted，有一個是雲端 metadata（或 hosted 時的內網，FLOW_NET=cloud／strict 用）就不連；
// 連線用的就是檢查過的那個 IP，不會被「檢查時是公網、連線時換成內網」（DNS rebinding）繞過。網址直接寫 IP 時 Node 不查 DNS，先自己檢查。
import dns, { type LookupAddress, type LookupOptions } from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { addrRestricted, classifyHost } from "../cloud/model-addresses.ts";
import { ModelError } from "../cloud/model-client.ts";

const BLOCKED = "EBLOCKED_ADDRESS";
type Resolve = (
  host: string,
  options: LookupOptions,
  done: (
    error: NodeJS.ErrnoException | null,
    found: string | LookupAddress[],
  ) => void,
) => void;
interface Options {
  /** 也不准連內網 */
  hosted?: boolean;
  /** 測試換成假的 DNS */
  resolve?: Resolve;
  /** 一段一段讀，不先整份收完 */
  stream?: boolean;
}
interface Init {
  method?: string;
  headers?: http.OutgoingHttpHeaders;
  body?: string | Uint8Array | null;
  signal?: AbortSignal;
}

export function nodeModelFetch({
  hosted = false,
  resolve = dns.lookup,
  stream = false,
}: Options = {}) {
  const lookup: LookupFunction = (host, options, done) => {
    resolve(host, { ...options, all: true }, (error, found) => {
      if (error) return done(error, "");
      const all = Array.isArray(found)
        ? found
        : [{ address: found, family: Number(options.family) || 4 }];
      const refused = all
        .map(({ address }) => addrRestricted(address, { hosted }))
        .find(Boolean);
      if (refused)
        return done(Object.assign(new Error(refused), { code: BLOCKED }), "");
      if (options.all) return done(null, all);
      done(null, all[0].address, all[0].family);
    });
  };
  return (address: string | URL, init: Init = {}) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(address);
      const { ip, host } = classifyHost(url.hostname);
      if (ip) {
        const why = addrRestricted(host, { hosted });
        if (why) return reject(new ModelError("blocked", 0, why));
      }
      const { request } = url.protocol === "https:" ? https : http;
      // agent: false：不共用連線池，每次都重新查 DNS、重新檢查（共用的話會沿用別次檢查過的連線）
      const outgoing = request(
        url,
        {
          method: init.method || "GET",
          headers: init.headers || {},
          lookup,
          agent: false,
          signal: init.signal,
        },
        (incoming) => {
          const status = incoming.statusCode as number; // 收到的回應一定有
          const hasNoBody = [101, 204, 205, 304].includes(status);
          const headers = Object.entries(incoming.headers).filter(
            (header): header is [string, string] =>
              typeof header[1] === "string",
          );
          if (stream) {
            if (hasNoBody) incoming.resume();
            const body = hasNoBody
              ? null
              : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);
            resolve(new Response(body, { status, headers }));
            return;
          }
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
          incoming.on("error", reject);
          incoming.on("end", () => {
            resolve(
              new Response(hasNoBody ? null : Buffer.concat(chunks), {
                status,
                headers,
              }),
            );
          });
        },
      );
      outgoing.on("error", (error: NodeJS.ErrnoException) =>
        reject(
          error.code === BLOCKED
            ? new ModelError("blocked", 0, error.message)
            : error,
        ),
      );
      outgoing.end(init.body ?? undefined);
    });
}
