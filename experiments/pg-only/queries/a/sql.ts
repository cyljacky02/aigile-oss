// Everything option A adds to write SQL that is put together from parts: numbers $1, $2, … in the order the parts are written.
export type Bind = (value: unknown) => string;
export function params() {
  const values: unknown[] = [];
  const $: Bind = (value) => `$${values.push(value)}`;
  return { $, values };
}
