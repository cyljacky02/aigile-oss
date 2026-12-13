// Cloudflare Workers parity for the external secretary: standing rules run every
// minute as on Node (their own cron), the ten-minute cron still runs everything,
// and event callbacks have an outbound fetch that checks the host first.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { RULES_CRON, guardedFetch, scheduledJobs } from '../src/worker-jobs.js';

const calls = [];
const app = { runScheduled: async () => calls.push('scheduled'), runRules: async () => calls.push('rules'), flushBells: async () => calls.push('bells') };

await scheduledJobs(app, RULES_CRON);
assert.deepEqual(calls.splice(0), ['rules', 'bells'], 'the minute cron runs only the rules');
await scheduledJobs(app, '*/10 * * * *');
assert.deepEqual(calls.splice(0), ['scheduled', 'rules', 'bells'], 'the ten-minute cron runs everything');
const toml = fs.readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
const crons = JSON.parse(/^crons = (\[.*\])$/m.exec(toml)[1]);
assert.deepEqual(crons.sort(), ['*/10 * * * *', RULES_CRON].sort());
console.log('Workers run standing rules every minute and everything else every ten minutes');

const seen = [];
const fetchImpl = async (url, init) => { seen.push([url, init.method]); return new Response('{}'); };
const allow = guardedFetch(async () => {}, fetchImpl);
assert.equal((await allow('https://connectors.api.openai.com/hooks/x', { method: 'POST' })).status, 200);
const refuse = guardedFetch(async () => { throw new Error('private address'); }, fetchImpl);
await assert.rejects(refuse('https://connectors.api.openai.com/hooks/y', { method: 'POST' }), /private address/);
assert.deepEqual(seen, [['https://connectors.api.openai.com/hooks/x', 'POST']], 'a refused host is never contacted');
const worker = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
assert.match(worker, /eventFetch: guardedFetch\(/, 'the Worker passes an event fetch to the app');
assert.match(worker, /scheduledJobs\(app\(env\), event\.cron\)/, 'the Worker schedules by cron');
console.log('Workers deliver event callbacks through a host-checked fetch');
