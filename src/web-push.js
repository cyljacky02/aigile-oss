// Web Push（RFC 8030／8291／8292），只用 WebCrypto，不加套件
const enc = new TextEncoder();
export const b64url = u8 => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64url = s => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const EC = { name: 'ECDH', namedCurve: 'P-256' };

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

// 推播服務只認這幾家：端點網址是瀏覽器交上來的，不限制的話伺服器會被拿去打任意網址
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/, /(^|\.)push\.services\.mozilla\.com$/];
export function allowedEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && PUSH_HOSTS.some(re => re.test(u.hostname));
  } catch { return false; }
}

// 訂閱的兩把金鑰：p256dh 是 65 bytes 的未壓縮公鑰、auth 是 16 bytes
export function validKeys(p256dh, auth) {
  try {
    const pub = unb64url(p256dh);
    return pub.length === 65 && pub[0] === 4 && unb64url(auth).length === 16;
  } catch { return false; }
}

/** 產生一組 VAPID 金鑰（base64url）：公鑰 65 bytes、私鑰 32 bytes */
export async function generateVapidKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { publicKey: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))), privateKey: jwk.d };
}

export async function importVapid(publicKey, privateKey) {
  const pub = unb64url(publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC_KEY 格式不對');
  return crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: privateKey, x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33)) },
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}

async function vapidHeader(endpoint, { publicKey, key, subject }) {
  const part = o => b64url(enc.encode(JSON.stringify(o)));
  const body = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(body));
  return `vapid t=${body}.${b64url(new Uint8Array(sig))}, k=${publicKey}`;
}

/** 用訂閱者的公鑰加密內容（aes128gcm，單一紀錄） */
export async function encryptPayload(text, p256dh, auth) {
  const uaPublic = unb64url(p256dh);
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, EC, false, []);
  const local = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  const localPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(unb64url(auth), shared, concat(enc.encode('WebPush: info\0'), uaPublic, localPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(enc.encode(text), Uint8Array.of(2))));
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = localPublic.length;
  return concat(header, localPublic, cipher);
}

/** 送一則推播。回傳推播服務的狀態碼；404／410＝這個訂閱已經失效 */
export async function sendPush(subscription, payload, vapid, fetchImpl = fetch) {
  const res = await fetchImpl(subscription.endpoint, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: await vapidHeader(subscription.endpoint, vapid),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400',
      Urgency: 'high',
    },
    body: await encryptPayload(JSON.stringify(payload), subscription.p256dh, subscription.auth),
    signal: AbortSignal.timeout(10_000),
  });
  res.body?.cancel();
  return res.status;
}
