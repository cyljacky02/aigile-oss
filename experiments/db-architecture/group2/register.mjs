// node --import ./group2/register.mjs …: src/core.js gets the Kysely versions of the four group 2 modules
import { registerHooks } from 'node:module';
const MODULES = new Set(['join', 'human-intros', 'force-stop', 'recovery'].filter(name => !process.env.GROUP2_ONLY || process.env.GROUP2_ONLY.split(',').includes(name)).map(name => `./${name}.ts`));
registerHooks({ resolve(specifier, context, next) {
  return MODULES.has(specifier) && context.parentURL?.endsWith('/src/core.js') ? { url: new URL(specifier, import.meta.url).href, shortCircuit: true } : next(specifier, context);
} });
