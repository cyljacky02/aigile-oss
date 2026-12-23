// Runs a contract test with one module's text replaced. MUTANT_URL = file URL of the module, MUTANT_FILE = the changed text
import fs from 'node:fs'; import { registerHooks } from 'node:module';
registerHooks({ load(url, context, next) { return url === process.env.MUTANT_URL ? { format: 'module-typescript', source: fs.readFileSync(process.env.MUTANT_FILE, 'utf8'), shortCircuit: true } : next(url, context); } });
