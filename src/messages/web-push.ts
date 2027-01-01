// Web Push（RFC 8030／8291／8292），只用 WebCrypto，不加套件
type Bytes = Uint8Array<ArrayBuffer>;
/** 伺服器的 VAPID 身分 */
interface Vapid {
  publicKey: string;
  key: CryptoKey;
  /** mailto: 或網址，推播服務有問題時聯絡用 */
  subject: string;
}
interface Subscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

const encoder = new TextEncoder();
export const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
export const unb64url = (s: unknown) =>
  Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );
const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const EC = { name: "ECDH", namedCurve: "P-256" };

async function hkdf(salt: Bytes, secret: Bytes, info: Bytes, length: number) {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info },
      key,
      length * 8,
    ),
  );
}

// 推播服務只認這幾家：端點網址是瀏覽器交上來的，不限制的話伺服器會被拿去打任意網址
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /(^|\.)push\.apple\.com$/,
  /(^|\.)notify\.windows\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
];
export function allowedEndpoint(endpoint: string) {
  try {
    const url = new URL(endpoint);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      PUSH_HOSTS.some((host) => host.test(url.hostname))
    );
  } catch {
    return false;
  }
}

// 訂閱的兩把金鑰：p256dh 是 65 bytes 的未壓縮公鑰、auth 是 16 bytes
export function validKeys(p256dh: unknown, auth: unknown) {
  try {
    const raw = unb64url(p256dh);
    return raw.length === 65 && raw[0] === 4 && unb64url(auth).length === 16;
  } catch {
    return false;
  }
}

/** 產生一組 VAPID 金鑰（base64url）：公鑰 65 bytes、私鑰 32 bytes */
export async function generateVapidKeys() {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const exported = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    publicKey: b64url(
      new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    ),
    privateKey: exported.d,
  };
}

export async function importVapid(publicKey: string, privateKey: string) {
  const raw = unb64url(publicKey);
  if (raw.length !== 65 || raw[0] !== 4)
    throw new Error("VAPID_PUBLIC_KEY 格式不對");
  return crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      d: privateKey,
      x: b64url(raw.slice(1, 33)),
      y: b64url(raw.slice(33)),
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
}

async function vapidHeader(
  endpoint: string,
  { publicKey, key, subject }: Vapid,
) {
  const part = (o: object) => b64url(encoder.encode(JSON.stringify(o)));
  const body = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(body),
  );
  return `vapid t=${body}.${b64url(new Uint8Array(signature))}, k=${publicKey}`;
}

/** 用訂閱者的公鑰加密內容（aes128gcm，單一紀錄） */
export async function encryptPayload(
  text: string,
  p256dh: string,
  auth: string,
) {
  const theirPublic = unb64url(p256dh);
  const theirKey = await crypto.subtle.importKey(
    "raw",
    theirPublic,
    EC,
    false,
    [],
  );
  const local = await crypto.subtle.generateKey(EC, true, ["deriveBits"]);
  const localPublic = new Uint8Array(
    await crypto.subtle.exportKey("raw", local.publicKey),
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: theirKey },
      local.privateKey,
      256,
    ),
  );
  const secret = await hkdf(
    unb64url(auth),
    shared,
    join(encoder.encode("WebPush: info\0"), theirPublic, localPublic),
    32,
  );
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const contentKey = await hkdf(
    salt,
    secret,
    encoder.encode("Content-Encoding: aes128gcm\0"),
    16,
  );
  const nonce = await hkdf(
    salt,
    secret,
    encoder.encode("Content-Encoding: nonce\0"),
    12,
  );
  const cipherKey = await crypto.subtle.importKey(
    "raw",
    contentKey,
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      cipherKey,
      join(encoder.encode(text), Uint8Array.of(2)),
    ),
  );
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = localPublic.length;
  return join(header, localPublic, cipher);
}

/** 送一則推播。回傳推播服務的狀態碼；404／410＝這個訂閱已經失效 */
export async function sendPush(
  subscription: Subscription,
  payload: unknown,
  vapid: Vapid,
  fetchImpl: typeof fetch = fetch,
) {
  const response = await fetchImpl(subscription.endpoint, {
    method: "POST",
    redirect: "manual",
    headers: {
      Authorization: await vapidHeader(subscription.endpoint, vapid),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: "high",
    },
    body: await encryptPayload(
      JSON.stringify(payload),
      subscription.p256dh,
      subscription.auth,
    ),
    signal: AbortSignal.timeout(10_000),
  });
  void response.body?.cancel();
  return response.status;
}
