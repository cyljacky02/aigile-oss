import { AsyncLocalStorage } from 'node:async_hooks';

// Where the data in one external reply came from. While a reply for one connection
// is being built, every read that releases a project's data for that secretary
// records the project. Before the reply leaves, each recorded project must still be
// visible to the connection; otherwise the whole reply is withheld. Checks that only
// decide what may be released run untraced: they release nothing themselves.
const store = new AsyncLocalStorage();

// Run fn for one connection (agentId, ownerId); returns { value, sources }.
export async function traced(who, fn) {
  const sources = new Set();
  const value = await store.run({ who, sources, on: true }, fn);
  return { value, sources };
}

// The projects recorded so far in the current trace.
export function tracedSources() {
  return new Set(store.getStore()?.sources ?? []);
}

// Record that data of project was released for this secretary.
export function recordSource(who, ...projects) {
  const s = store.getStore();
  if (!s?.on || !who || who.agentId !== s.who.agentId || who.ownerId !== s.who.ownerId) return;
  for (const p of projects) if (typeof p === 'string' && p) s.sources.add(p);
}

// Run fn without recording, for checks that decide release.
export function untraced(fn) {
  const s = store.getStore();
  return s ? store.run({ ...s, on: false }, fn) : fn();
}
