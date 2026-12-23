// node --import ./swap/register.mjs … with EVAL_ALTERNATIVE=D|B|B2|C|A
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { rewrite } from './rewrite.mjs';

const ROOT = new URL('../../../', import.meta.url).href, alternative = process.env.EVAL_ALTERNATIVE, report = process.env.EVAL_USED_FILE;
if (!alternative) throw new Error('EVAL_ALTERNATIVE is not set');
registerHooks({
  resolve: (specifier, context, next) => (specifier === './chosen.mjs' && context.parentURL?.endsWith('/swap/bridge.mjs') ? next(`./chosen-${alternative}.mjs`, context) : next(specifier, context)),
  load(url, context, next) {
    const file = url.startsWith(ROOT) ? url.slice(ROOT.length).replace(/\?.*/, '') : '';
    const source = /^src\//.test(file) ? rewrite(file, fs.readFileSync(fileURLToPath(url), 'utf8'), new URL('./bridge.mjs', import.meta.url).href) : null;
    return source === null ? next(url, context) : { format: file.endsWith('.ts') ? 'module-typescript' : 'module', source, shortCircuit: true };
  },
});
// Prove that the alternative really ran, otherwise a green suite would mean nothing
if (report) process.on('exit', () => { const n = globalThis[Symbol.for('aigile.evalUsed')]?.calls; if (n) fs.appendFileSync(report, `${n}\n`); });
