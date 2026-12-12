const MCP = '/api/chatgpt/mcp';
const PRM = '/.well-known/oauth-protected-resource';
const AUTH_SERVER = '/.well-known/oauth-authorization-server';
const permissions = ['cards.read', 'events.subscribe'];
const scopes = [...permissions, 'offline_access'];

// A deployment's issuer is configuration, never a caller-supplied Host header.
export function registerChatGPT({ route, appUrl, json }) {
  let issuer;
  try {
    const url = new URL(appUrl);
    if (url.protocol === 'https:') issuer = url.origin;
  } catch { /* Local and unconfigured servers do not advertise OAuth. */ }
  const resource = issuer && issuer + MCP;
  const open = { open: true };
  const unavailable = () => json(503, { error: 'temporarily_unavailable' });
  const metadata = () => issuer ? json(200, {
    resource, authorization_servers: [issuer], scopes_supported: permissions, bearer_methods_supported: ['header'],
  }) : unavailable();
  route('GET', PRM, metadata, open);
  route('GET', PRM + MCP, metadata, open);
  route('GET', AUTH_SERVER, () => issuer ? json(200, {
    issuer, authorization_endpoint: issuer + '/chatgpt/authorize', token_endpoint: issuer + '/api/chatgpt/token',
    revocation_endpoint: issuer + '/api/chatgpt/revoke', response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
    token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'], scopes_supported: scopes,
  }) : unavailable(), open);
  const challenge = () => json(401, { error: 'invalid_token' }, {
    'WWW-Authenticate': 'Bearer resource_metadata="' + issuer + PRM + MCP + '", scope="cards.read", error="invalid_token"',
  });
  route('GET', MCP, () => new Response(null, { status: 405, headers: { Allow: 'POST' } }), open);
  route('POST', MCP, () => issuer ? challenge() : unavailable(), open);
}
