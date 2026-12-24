// Scenario model, not a forecast. Unit: hours of agent work (this agent: 7.25 s per 1,000 output tokens) including tests and CI. Every input is listed.
import fs from 'node:fs';
const cm = JSON.parse(fs.readFileSync(new URL('results/codemod.json', import.meta.url))), scale = cm.sitesInSrc / cm.converted;
const tokens = chars => chars * scale / 3.5; // assumption: 3.5 characters per token
const S = { low: { rework: 3, prs: 10, prHours: 0.6, changes: 60, late: 0, lateHours: 0.3 }, base: { rework: 5, prs: 15, prHours: 0.9, changes: 150, late: 0, lateHours: 0.5 }, high: { rework: 8, prs: 25, prHours: 1.2, changes: 300, late: 12, lateHours: 0.75 } };
// rework: tokens written per token of final code (thinking, edits, tests). prHours: tests and CI per PR that are waited for (suite 4.5 min, browser 12 min, CI 35-40 min, partly overlapping).
// changes: schema changes per year (51 migrations in the first two months). late: value errors per year that only a test or a user finds (history.py finds none in the first two months, so 0 except in "high"; the break-even below does not need it).
const out = {}; for (const [name, s] of Object.entries(S)) {
  const write = chars => tokens(chars) * s.rework * 7.25 / 1000 / 3600, once = { 'A-min (checker, existing SQL stays)': 2 * s.prHours, 'A (all queries as typed native SQL modules)': write(cm.all.nativeChars) + s.prs * s.prHours + 2 * s.prHours, 'D (Drizzle, raw SQL where needed, our runner)': write(cm.all.drizzleChars) + s.prs * s.prHours + 2 * s.prHours };
  const step = 7 / 3600 + 0.01; // regenerate types and run the checker once more per schema change
  const yearly = { 'A-min (checker, existing SQL stays)': s.changes * step + 1.5 * s.prHours + s.late * s.lateHours, 'A (all queries as typed native SQL modules)': s.changes * step + 1.5 * s.prHours + s.late * s.lateHours, 'D (Drizzle, raw SQL where needed, our runner)': 4 * s.prHours };
  out[name] = Object.fromEntries(Object.keys(once).map(k => [k, { once: +once[k].toFixed(1), perYear: +yearly[k].toFixed(1), ...Object.fromEntries([1, 2, 3].map(y => [`year${y}`, +(once[k] + y * yearly[k]).toFixed(1)])) }]));
  const [min, , d] = Object.keys(once), fixed = once[d] - once[min] + 3 * (4 * s.prHours - s.changes * step - 1.5 * s.prHours); out[name].breakEven = `D is cheaper than A-min after 3 years when it prevents ${Math.ceil(fixed / 3 / s.lateHours)} late errors per year at ${s.lateHours} h each`; console.log(name); console.table(Object.fromEntries(Object.entries(out[name]).filter(([, v]) => typeof v === 'object'))); console.log(out[name].breakEven);
}
fs.writeFileSync(new URL('results/tco.json', import.meta.url), JSON.stringify({ scenarios: S, out }, null, 1));
