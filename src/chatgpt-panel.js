import { panelHtml } from './chatgpt-panel-view.js';

// The interactive project panel is a view over the secretary's existing tools.
// It never reads, writes or approves anything on its own: the panel tool returns
// the same project summary as the text tool, and every action in the panel calls
// the same card and approval tools that a text conversation uses. A click in the
// panel is a request, not the owner's verified approval.
export const PANEL_MIME = 'text/html;profile=mcp-app';
const html = panelHtml();
// A new view gets a new URI so hosts that cache templates load the new one.
const digest = [...html].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261).toString(16).padStart(8, '0');
export const PANEL_URI = `ui://aigile/project-panel-${digest}.html`;
export const PANEL_TOOL = 'aigile_project_panel';
// Tools the panel may call through the host bridge; everything else stays model-only.
export const PANEL_CALLS = ['aigile_project_panel', 'aigile_project_summary', 'aigile_card_context', 'aigile_card_create',
  'aigile_card_update', 'aigile_card_comment', 'aigile_resume_approval', 'aigile_workflow_read'];

const scopes = [{ type: 'oauth2', scopes: ['cards.read'] }];
const ui = { resourceUri: PANEL_URI, visibility: ['model', 'app'] };
export const panelTool = {
  name: PANEL_TOOL,
  title: 'Aigile project panel',
  description: 'Show the connected Aigile project as an interactive panel: progress overview with coverage, lastUpdatedAt, blockers and data gaps; member status; the card list and card details with their source messages; and forms to create, update or comment on cards. It reads the same data as aigile_project_summary and changes nothing by itself. Actions in the panel use the same card and approval tools with the same rules: a change to another member\'s card still needs the owner\'s approval in Aigile, and a click in the panel is never that approval. Pass cardId to open one card, or an approval id and version to show that plan. Every workflow can also be completed in text with the other tools.',
  inputSchema: { type: 'object', properties: {
    cardId: { type: 'string', minLength: 1, maxLength: 40, description: 'Open this exact card number, for example MAIN-12.' },
    approval: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 64 }, version: { type: 'integer', minimum: 1 } },
      required: ['id', 'version'], additionalProperties: false, description: 'A plan returned by a preview tool, to show and check in the panel.' },
  }, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  securitySchemes: scopes,
  _meta: { securitySchemes: scopes, ui, 'openai/outputTemplate': PANEL_URI, 'openai/widgetAccessible': true,
    'openai/toolInvocation/invoking': 'Opening the Aigile panel', 'openai/toolInvocation/invoked': 'Aigile panel ready' },
};

// Mark the tools the panel calls; the model keeps seeing them as before.
export const panelAccess = tool => (PANEL_CALLS.includes(tool.name) && tool.name !== PANEL_TOOL
  ? { ...tool, _meta: { ...tool._meta, ui: { ...tool._meta?.ui, visibility: ['model', 'app'] }, 'openai/widgetAccessible': true } }
  : tool);

// The view is self-contained: no network access and no remote scripts, styles or images.
// Links leave only through the host and only to this Aigile deployment.
// Chats keep the template URI they were rendered with; an older URI gets the current view.
export const isPanelUri = uri => typeof uri === 'string' && /^ui:\/\/aigile\/project-panel-[0-9a-f]{8}\.html$/.test(uri);
export function panelResource(issuer, uri = PANEL_URI) {
  const meta = {
    ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] }, prefersBorder: true, ...(issuer ? { domain: issuer } : {}) },
    'openai/widgetCSP': { connect_domains: [], resource_domains: [], frame_domains: [], redirect_domains: issuer ? [issuer] : [] },
    'openai/widgetPrefersBorder': true,
    'openai/widgetDescription': 'Interactive view of the connected Aigile project. It shows the same facts as aigile_project_summary; ask Aigile in text for the same actions.',
  };
  return {
    listing: { uri: PANEL_URI, name: 'aigile-project-panel', title: 'Aigile project panel', mimeType: PANEL_MIME, _meta: meta },
    contents: [{ uri, mimeType: PANEL_MIME, text: html, _meta: meta }],
  };
}

const exact = (value, keys) => !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k));
export function validPanelArgs(args) {
  if (!exact(args, ['cardId', 'approval'])) return false;
  if (args.cardId !== undefined && (typeof args.cardId !== 'string' || !args.cardId.trim() || args.cardId.length > 40)) return false;
  const a = args.approval;
  return a === undefined || (exact(a, ['id', 'version']) && typeof a.id === 'string' && !!a.id && a.id.length <= 64 && Number.isSafeInteger(a.version) && a.version >= 1);
}

/**
 * Build the panel's data from the same sources as the text tools.
 * readSummary(cursor) → { data } | null is the project summary tool's own reader;
 * context() → the card context tool's result, or null when writes are not connected.
 * tools() → the names this connection lists right now, so the panel offers only those actions.
 * projectName() → the project's display name; called only after the summary was released,
 * which already required the projects category, so the title survives withheld cards.
 */
export async function projectPanel({ issuer, args, readSummary, context, tools, projectName }) {
  const out = await readSummary(undefined);
  if (!out?.data) return { error: 'ACCESS_DENIED', next: 'Nothing can be shown here. The owner has not shared this project with ChatGPT.' };
  const summary = out.data;
  const ctx = context ? await context() : null;
  const name = projectName ? await projectName() : null;
  const names = new Set(await tools());
  const ready = !!ctx && !ctx.error;
  const can = { create: ready && names.has('aigile_card_create'), update: ready && names.has('aigile_card_update'),
    comment: ready && names.has('aigile_card_comment'), resume: names.has('aigile_resume_approval'), workflows: names.has('aigile_workflow_read') };
  const project = encodeURIComponent(summary.project);
  const site = issuer || '';
  return {
    view: 'aigile.project-panel',
    summary,
    ...(name ? { projectName: name } : {}),
    context: ready ? ctx : null,
    can,
    links: { app: site, board: `${site}/p/${project}/work`, card: `${site}/p/${project}/work#card/{cardId}`,
      message: `${site}/p/${project}/messages#msg-{messageId}` },
    focus: { ...(args.cardId ? { cardId: args.cardId.trim() } : {}), ...(args.approval ? { approval: args.approval } : {}) },
    note: 'The panel shows the same summary as aigile_project_summary. Report its coverage, lastUpdatedAt and gaps; when complete is false, say the data is incomplete.',
  };
}
