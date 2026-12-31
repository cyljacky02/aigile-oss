// 哪些網址可以呼叫：https 都可以；http 只准本機和內網；雲端主機的 metadata 位址一律不准（拿得到主機的權限）
const METADATA_HOSTS = [
  "metadata.google.internal",
  "metadata",
  "metadata.azure.internal",
  "instance-data",
  "fd00:ec2::254",
];
const PRIVATE_ENDINGS = [".localhost", ".local", ".internal", ".lan"];

function readIpv4(host: string) {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  const numbers = parts?.slice(1).map(Number);
  return numbers?.every((number) => number <= 255) ? numbers : null;
}
/** 包著 IPv4 的 IPv6，照裡面的 IPv4 判斷。URL 會把後半換成十六進位 */
function unwrapIpv4(host: string) {
  const hex =
    /^(?:::|::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host) ??
    /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/.exec(host);
  if (hex)
    return hex
      .slice(1)
      .map((part) => parseInt(part, 16))
      .flatMap((pair) => [pair >> 8, pair & 255])
      .join(".");
  return (
    /^(?:::|::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(host)?.[1] ?? host
  );
}
const isMetadataIp = ([a, b, c, d]: number[]) =>
  (a === 169 && b === 254) ||
  a === 0 ||
  (a === 100 && b === 100 && c === 100 && d === 200);
const isPrivateIp = ([a, b, c]: number[]) =>
  a === 127 ||
  a === 10 ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168) ||
  (a === 100 && b >= 64 && b <= 127) ||
  // 測試網段、保留、群播
  (a === 198 && (b === 18 || b === 19)) ||
  (a === 192 && b === 0 && c === 0) ||
  a >= 224;
const isPrivateIpv6 = (host: string) =>
  host === "::1" ||
  host === "::" ||
  /^f[cd][0-9a-f]{0,2}:/.test(host) ||
  /^fe[89ab][0-9a-f]?:/.test(host) ||
  // 群播、會轉成 IPv4 的位址
  /^(ff[0-9a-f]{2}|64:ff9b|2002):/.test(host);

/** 主機名稱或 IP 是哪一類。meta：雲端 metadata；privateNet：本機、內網 */
export function classifyHost(hostname: unknown) {
  const given = String(hostname || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  const host = unwrapIpv4(given);
  const ipv4 = readIpv4(host);
  const isPlainName = !host.includes(".") && !host.includes(":");
  return {
    host,
    meta: METADATA_HOSTS.includes(host) || (!!ipv4 && isMetadataIp(ipv4)),
    privateNet:
      isPlainName ||
      PRIVATE_ENDINGS.some((ending) => host.endsWith(ending)) ||
      isPrivateIpv6(given) ||
      (!!ipv4 && isPrivateIp(ipv4)),
    ip: !!ipv4 || host.includes(":"),
  };
}

interface Refused {
  ok: false;
  code: string;
  error: string;
  insecure?: undefined;
}
interface Allowed {
  ok: true;
  url: string;
  host: string;
  /** 沒有加密 */
  insecure: boolean;
  privateNet: boolean;
}
const refuse = (code: string, error: string): Refused => ({
  ok: false,
  code,
  error,
});
export function checkModelUrl(value: unknown): Allowed | Refused {
  const text = String(value || "").trim();
  const url = URL.canParse(text) ? new URL(text) : null;
  if (!url || !["http:", "https:"].includes(url.protocol))
    return refuse("BAD_URL", "網址格式不對，要用 https:// 開頭");
  if (url.username || url.password)
    return refuse("BAD_URL", "網址不能帶帳號密碼");
  const { host, meta, privateNet } = classifyHost(url.hostname);
  const insecure = url.protocol === "http:";
  if (meta) return refuse("BLOCKED", "這個位址不能用");
  if (insecure && !privateNet)
    return refuse("NEED_HTTPS", "公網網址必須用 https");
  return { ok: true, url: url.toString(), host, insecure, privateNet };
}

/**
 * 真的要連線時，再看一次 DNS 查到的 IP：擋「網址看起來沒問題，其實指到 metadata」。
 * hosted：內網也不准。可以連是 null，不行是原因
 */
export function addrRestricted(address: string, { hosted = false } = {}) {
  const { meta, privateNet } = classifyHost(address);
  if (meta) return "這個網址指向不能用的位址（雲端 metadata）";
  return hosted && privateNet
    ? "這個網址指向內網位址；管理員在啟動設定關掉了內網連線"
    : null;
}
