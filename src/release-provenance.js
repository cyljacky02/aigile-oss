import { AsyncLocalStorage } from 'node:async_hooks';

// Where the data in one external reply came from. While a reply for one connection
// is being built, every read that releases data for that secretary records the
// release decision it relied on: the project, the action and the sharing categories
// the data needed. Before the reply leaves, each recorded decision is made again
// against the current rights and sharing settings; if any fails, the whole reply is
// withheld. Checks that only decide what may be released run untraced.
const store = new AsyncLocalStorage();

// Run fn for one connection ({ agentId, ownerId, workspaceId }); returns { value, sources }.
export async function traced(who, fn) {
  const sources = new Map();
  const value = await store.run({ who, sources, on: true }, fn);
  return { value, sources: [...sources.values()] };
}

// The release decisions recorded so far in the current trace: [{ identity, categories }].
export function tracedSources() {
  return [...(store.getStore()?.sources.values() ?? [])].map(s => ({ identity: s.identity, categories: [...s.categories] }));
}

// Record that data of a project was released for this secretary under action, needing categories.
export function recordSource(who, project, categories = ['projects'], action = 'read', workId) {
  const s = store.getStore();
  if (!s?.on || !who || who.agentId !== s.who.agentId || who.ownerId !== s.who.ownerId) return;
  if (typeof project !== 'string' || !project) return;
  const identity = { agentId: s.who.agentId, ownerId: s.who.ownerId, workspaceId: s.who.workspaceId, project, service: 'chatgpt',
    action, ...(workId ? { workId } : {}) };
  const key = JSON.stringify([project, action, workId ?? null]);
  const entry = s.sources.get(key) ?? { identity, categories: new Set(['projects']) };
  for (const c of categories) entry.categories.add(c);
  s.sources.set(key, entry);
}
export function recordSources(who, projects) {
  for (const p of projects) recordSource(who, p);
}

// Run fn without recording, for checks that decide release.
export function untraced(fn) {
  const s = store.getStore();
  return s ? store.run({ ...s, on: false }, fn) : fn();
}
