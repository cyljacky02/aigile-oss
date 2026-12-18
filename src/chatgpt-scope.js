// Whether a ChatGPT connection granted one OAuth scope (cards.read, cards.write or events.subscribe).
export const hasScope = (grant, scope) => typeof grant?.scope === 'string' && grant.scope.split(' ').includes(scope);

// The origin of requests Aigile makes to itself in-process (a secretary acting through
// the board's own routes) when no public URL is configured. It is never contacted.
export const INTERNAL_ORIGIN = 'http://aigile.local';
