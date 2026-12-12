export function tunnelSettings(env, port) {
  const id = env.CHATGPT_TUNNEL_ID;
  if (!id) return null;
  if (!/^tunnel_[a-f0-9]{32}$/.test(id)) throw new Error('Invalid CHATGPT_TUNNEL_ID');
  const health = env.CHATGPT_TUNNEL_HEALTH_PORT || '18442';
  if (!/^\d{1,5}$/.test(health) || !Number(health) || Number(health) > 65535 || Number(health) === port) {
    throw new Error('Invalid CHATGPT_TUNNEL_HEALTH_PORT');
  }
  const url = URL.parse(env.APP_URL);
  if (url?.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Tunnel requires an HTTPS origin in APP_URL');
  }
  const callback = env.CHATGPT_DIAGNOSTIC_CALLBACK;
  if (callback) {
    const dest = URL.parse(callback);
    if (dest?.protocol !== 'https:' || dest.username || dest.password || dest.hash) {
      throw new Error('Invalid CHATGPT_DIAGNOSTIC_CALLBACK');
    }
  }
  return { id, issuer: url.origin, local: `http://127.0.0.1:${port}`, health: `127.0.0.1:${Number(health)}`, callback };
}

// Only deployment settings select the destinations. Never forward end-user headers,
// follow redirects, or expose response bodies or transport errors to the caller.
async function probe(url, init, expected = 200) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(4000), redirect: 'error' });
  if (response.status !== expected) {
    await response.body?.cancel();
    return null;
  }
  return response.json();
}

async function polling({ health }) {
  const snapshot = await probe(`http://${health}/health?details=true`);
  const plane = snapshot?.components?.['control-plane'];
  const age = Date.now() - Date.parse(plane?.details?.last_success);
  return snapshot?.schema_version === 1 && snapshot.ready === true && plane?.status === 'ok' && age >= 0 && age < 90_000;
}

async function discovery({ issuer }) {
  // A proxy can publish discovery but block token requests. An empty request
  // must reach our issuer and fail before any grant is touched.
  const [as, token] = await Promise.all([
    probe(issuer + '/.well-known/oauth-authorization-server'),
    probe(issuer + '/api/chatgpt/token', { method: 'POST', body: new URLSearchParams() }, 400),
  ]);
  return token?.error === 'invalid_client' && as?.issuer === issuer && as.authorization_endpoint === issuer + '/chatgpt/authorize' &&
    as.token_endpoint === issuer + '/api/chatgpt/token' && as.code_challenge_methods_supported?.includes('S256');
}

async function verify({ callback }) {
  if (!callback) return 'not_configured';
  const challenge = crypto.randomUUID();
  const reply = await probe(callback, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Aigile-Tunnel-Diagnostic/1' },
    body: JSON.stringify({ type: 'verification', challenge }),
  });
  return reply?.challenge === challenge ? 'verified' : 'refused';
}

export async function checkTunnel(settings) {
  const [poll, oauth, callback] = await Promise.all([
    polling(settings).catch(() => false), discovery(settings).catch(() => false), verify(settings).catch(() => 'unreachable'),
  ]);
  return { checkedAt: new Date().toISOString(), tunnel: poll ? 'polling' : 'not_ready',
    oauth: oauth ? 'reachable' : 'unreachable', callback, eventTracking: callback === 'verified' ? 'unverified' : 'not_ready' };
}
