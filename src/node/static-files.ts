// 靜態檔傳輸：gzip（瀏覽器有送 Accept-Encoding: gzip 才壓）、ETag／If-None-Match 回 304、Cache-Control。
// 沒帶版本號的網址（例如 /style.css），js、css 一律 no-cache：每次都問一下伺服器，沒變就回 304（不傳內容），
// 改版後內容雜湊變了，ETag 跟著變，瀏覽器一定拿到新檔。網頁裡帶 ?v=內容版本的那幾個檔由伺服器改成快取一年。圖片很少變，快取 1 小時。
import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import path from "node:path";
import zlib from "node:zlib";

/** 文字類才壓（圖片本身已壓縮，再壓只花 CPU） */
const COMPRESSIBLE = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".svg",
  ".md",
  ".txt",
]);
const IMAGE = new Set([
  ".png",
  ".webp",
  ".ico",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
]);
/** 太小的檔壓了也省不到幾個位元組 */
const MIN_GZIP_BYTES = 1024;

/** 一份內容和它的壓縮版 */
interface Entry {
  body: Buffer;
  etag: string;
  /** 沒有壓縮版（圖片、太小、壓了更大）是 null */
  gz: Buffer | null;
  gzEtag: string;
}
interface CachedEntry extends Entry {
  mtimeMs: number;
  size: number;
}

export function cacheControlFor(extension: string) {
  if (extension === ".html") return "no-cache";
  if (IMAGE.has(extension)) return "public, max-age=3600";
  return "no-cache"; // js、mjs、css、json…：每次重新驗證（有 ETag，沒變只回 304）
}

/** Accept-Encoding 有 gzip 而且不是 q=0 */
export function acceptsGzip(header: string | string[] | undefined) {
  // 明寫的 gzip 優先於 *（「gzip;q=0, *;q=1」表示不要 gzip）
  let star = false;
  for (const part of String(header || "")
    .toLowerCase()
    .split(",")) {
    const [name, ...params] = part
      .trim()
      .split(";")
      .map((text) => text.trim());
    if (name !== "gzip" && name !== "*") continue;
    const weight = params.find((param) => param.startsWith("q="));
    const isAccepted = !weight || Number(weight.slice(2)) > 0;
    if (name === "gzip") return isAccepted;
    star = isAccepted;
  }
  return star;
}

/** If-None-Match 可能是 *、多個值、或帶 W/（弱比較） */
export function etagMatches(ifNoneMatch: string | undefined, etag: string) {
  if (!ifNoneMatch) return false;
  const bare = (tag: string) => tag.trim().replace(/^W\//, "");
  return ifNoneMatch
    .split(",")
    .some((tag) => tag.trim() === "*" || bare(tag) === bare(etag));
}

const hashEtag = (content: Buffer) =>
  '"' +
  crypto.createHash("sha1").update(content).digest("base64url").slice(0, 22) +
  '"';
/** 壓縮版是不同的表示法，ETag 要不一樣 */
const gzEtag = (etag: string) => etag.slice(0, -1) + '-gz"';

/** 讀檔＋雜湊＋壓縮結果依 mtime／size 快取在記憶體；檔案換了（改版、重新部署）就重算 */
export function createStaticCache() {
  const cache = new Map<string, CachedEntry>();
  return function load(file: string) {
    const { mtimeMs, size } = fs.statSync(file);
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit;
    const body = fs.readFileSync(file);
    const extension = path.extname(file).toLowerCase();
    const etag = hashEtag(body);
    const gz =
      COMPRESSIBLE.has(extension) && body.length >= MIN_GZIP_BYTES
        ? zlib.gzipSync(body, { level: 9 })
        : null;
    const entry: CachedEntry = {
      mtimeMs,
      size,
      body,
      etag,
      gz: gz && gz.length < body.length ? gz : null,
      gzEtag: gzEtag(etag),
    };
    cache.set(file, entry);
    return entry;
  };
}

/** 回傳要送的 status、headers、body（HEAD 不送 body）。同一個函式給一般檔與已經換好內容的 HTML 用。 */
export function staticResponse({
  ext,
  contentType,
  entry,
  reqHeaders = {},
  method = "GET",
  extraHeaders = {},
}: {
  ext: string;
  contentType: string;
  entry: Entry;
  reqHeaders?: IncomingHttpHeaders;
  method?: string;
  extraHeaders?: Record<string, string>;
}) {
  const gzip = acceptsGzip(reqHeaders["accept-encoding"]) ? entry.gz : null;
  const etag = gzip ? entry.gzEtag : entry.etag;
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": cacheControlFor(ext),
    ETag: etag,
    ...extraHeaders,
  };
  if (entry.gz) headers.Vary = "Accept-Encoding";
  if (etagMatches(reqHeaders["if-none-match"], etag))
    return { status: 304, headers, body: null };
  const body = gzip ?? entry.body;
  if (gzip) headers["Content-Encoding"] = "gzip";
  headers["Content-Length"] = String(body.length);
  return { status: 200, headers, body: method === "HEAD" ? null : body };
}

/** 動態內容（index.html 換上群組名之後）也走同一套：依內容算 ETag、壓縮 */
export function bufferEntry(body: Buffer): Entry {
  const etag = hashEtag(body);
  const gz = body.length >= MIN_GZIP_BYTES ? zlib.gzipSync(body) : null;
  return {
    body,
    etag,
    gz: gz && gz.length < body.length ? gz : null,
    gzEtag: gzEtag(etag),
  };
}
