// Scheduled work on Cloudflare Workers, which has no timers of its own. Standing
// rules get their own minute cron, as on Node; the ten-minute cron runs everything.
export const RULES_CRON = '* * * * *';

export function scheduledJobs(app, cron) {
  if (cron === RULES_CRON) return app.runRules().then(() => app.flushBells());
  return app.runScheduled().then(() => app.runRules()).then(() => app.flushBells());
}

// An outbound fetch that lets guard(url) refuse a host before it is contacted.
export const guardedFetch = (guard, fetchImpl = (...a) => fetch(...a)) => async (url, init) => {
  await guard(url);
  return fetchImpl(url, init);
};
