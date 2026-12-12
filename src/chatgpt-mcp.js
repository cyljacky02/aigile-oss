const securitySchemes = [{ type: 'oauth2', scopes: ['cards.read'] }];
const testCard = {
  name: 'aigile_test_card',
  description: 'Read the number of the single Aigile test card authorized by the owner.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  securitySchemes, _meta: { securitySchemes },
};

// Never fall back to the local agent's tools, including batch and mixed read/write tools.
export async function chatGPTMcp(msg, { readCard, modern, events, grant, approvals }) {
  const info = { capabilities: events ? { tools: {}, events: {} } : { tools: {} }, serverInfo: { name: 'aigile', version: '1' } };
  const reply = result => ({ jsonrpc: '2.0', id: msg.id, result: modern ? { resultType: 'complete', ...result } : result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code, message } });
  if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid Request');
  if (msg.id == null) return null;
  switch (msg.method) {
    case 'server/discover':
      return reply({ resultType: 'complete', supportedVersions: ['2026-07-28', '2025-11-25'], ...info });
    case 'initialize':
      return reply({ protocolVersion: '2025-11-25', ...info });
    case 'ping': return reply({});
    case 'events/list': return reply({ events: [events.event], nextCursor: null });
    case 'events/subscribe':
    case 'events/unsubscribe': {
      const { result, error } = await events.subscription(grant, msg.method, msg.params);
      return error ? { jsonrpc: '2.0', id: msg.id, error } : reply(result);
    }
    case 'tools/list': return reply({ tools: [testCard, ...(events ? [events.pending] : []), ...(approvals ? approvals.tools : [])] });
    case 'tools/call': {
      const args = msg.params?.arguments ?? {};
      if (events && msg.params?.name === events.pending.name) {
        const item = await events.read(grant, args);
        return item ? reply({ content: [{ type: 'text', text: item }] }) : fail(-32001, 'No authorized test item');
      }
      if (approvals?.tools.some(tool => tool.name === msg.params?.name)) {
        const data = await approvals.call(msg.params.name, args);
        if (!data) return fail(-32602, 'Invalid tool or arguments');
        return reply({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }], isError: !!data.error });
      }
      if (msg.params?.name !== testCard.name || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) {
        return fail(-32602, 'Invalid tool or arguments');
      }
      const number = await readCard();
      return number ? reply({ content: [{ type: 'text', text: number }] }) : fail(-32001, 'Access denied');
    }
    default: return fail(-32601, 'Method not found');
  }
}
