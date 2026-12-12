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
  return { id, issuer: url.origin, local: `http://127.0.0.1:${port}`, health: `127.0.0.1:${Number(health)}` };
}
