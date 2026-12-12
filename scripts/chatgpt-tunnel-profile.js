import { parseServerArgs } from '../src/server-args.js';
import { tunnelSettings } from '../src/chatgpt-tunnel.js';

try {
  const { port } = parseServerArgs(process.argv.slice(2), process.env);
  const { id, issuer, local, health } = tunnelSettings(process.env, port);
  console.log(JSON.stringify({
    config_version: 1,
    control_plane: { base_url: 'https://api.openai.com', tunnel_id: id, api_key: 'env:CONTROL_PLANE_API_KEY' },
    mcp: { server_urls: [{ channel: 'main', url: local + '/api/chatgpt/mcp' }], oauth_trusted_origins: [issuer] },
    health: { listen_addr: health }, admin_ui: { open_browser: false }, log: { level: 'info', format: 'json' },
  }, null, 2));
} catch {
  console.error('Check APP_URL, CHATGPT_TUNNEL_ID, PORT and CHATGPT_TUNNEL_HEALTH_PORT.');
  process.exitCode = 1;
}
