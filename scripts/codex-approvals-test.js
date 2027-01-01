import assert from 'node:assert/strict';
import { approvedAigileTools, missingToolApprovals } from '../public/aigile-codex-ui.mjs';
import { mcpDispatch } from '../src/mcp/mcp.ts';

const { result: { tools } } = await mcpDispatch(
  { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  { me: { role_key: 'PG' }, flowV2: true },
);
const manualApprovalTools = ['aigile_review_diff']; // 上傳程式差異，須人工核准。
// aigile_use 是本機轉接工具，不會出現在伺服器清單。
assert.deepEqual(
  [...approvedAigileTools, ...manualApprovalTools].sort(),
  [...tools.map(tool => tool.name), 'aigile_use'].sort(),
  '每個 MCP 工具都要在自動或人工核准清單中出現一次',
);

const original = [
  '[mcp_servers.other.tools.aigile_me]',
  'approval_mode = "prompt"',
  '[mcp_servers.aigile.tools.aigile_me] # user policy',
  'approval_mode = "prompt"',
  '[mcp_servers.aigile.tools.aigile_post]',
  'enabled = false',
].join('\r\n');
const update = missingToolApprovals(original);
assert.equal(update.missing.length, approvedAigileTools.length - 1);
assert.ok(update.config.includes(original.replace('enabled = false', 'approval_mode = "approve"\r\nenabled = false')));
for (const name of approvedAigileTools) {
  assert.ok(update.config.includes('[mcp_servers.aigile.tools.' + name + ']'));
}
for (const name of manualApprovalTools) {
  assert.ok(!update.config.includes('[mcp_servers.aigile.tools.' + name + ']'));
}
assert.deepEqual(missingToolApprovals(update.config), { config: update.config, missing: [] });
console.log('Codex approvals: missing entries, explicit policies, CRLF and repeat setup passed');
