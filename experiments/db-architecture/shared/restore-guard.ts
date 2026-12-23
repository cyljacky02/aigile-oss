// src/restore-write-guard.js on top of Exec. Every write takes the same path, so RETURNING is covered too.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Exec, Statement } from "./contract.ts";
import type { NativeExec } from "./exec.ts";

const GUARD = `INSERT INTO app_settings (key, value) SELECT 'restore_transaction_guard', NULL
  WHERE EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
    OR COALESCE((SELECT value FROM app_settings WHERE key = 'restore_generation'), '') <> `;

export function restoreGuard(exec: NativeExec) {
  const scope = new AsyncLocalStorage<{ generation: string }>();
  const setting = async (key: string) =>
    (await exec.all<{ value: string }>([`SELECT value FROM app_settings WHERE key = '${key}'`, []]))[0]?.value;
  const generation = async () => (await setting("restore_generation")) ?? "";
  // The placeholder is the only part that depends on who writes the SQL
  const assertion = (value: string): Statement => [GUARD + `'${value.replaceAll("'", "''")}'`, []];
  const guarded: Exec = {
    ...exec,
    async write(statements) {
      const active = scope.getStore();
      if (!active) return exec.write(statements);
      try {
        return (await exec.write([assertion(active.generation), ...statements], "shared")).slice(1);
      } catch (error) {
        if (await setting("restore_state")) throw Object.assign(new Error("restore in progress"), { code: "RESTORE_IN_PROGRESS" });
        if ((await generation()) !== active.generation) throw Object.assign(new Error("restored"), { code: "RESTORE_CHANGED" });
        throw error;
      }
    },
  };
  return { exec: guarded, snapshot: generation, run: <T>(value: string, work: () => Promise<T>) => scope.run({ generation: value }, work) };
}
