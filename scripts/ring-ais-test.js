// 門鈴：同一隻 AI 只叫一次；「停下來」的通知要送到，但不能反過來叫醒雲端 AI；讀不到名單、叫醒失敗都不影響別的事。
// 用法：node scripts/ring-ais-test.js
import assert from 'node:assert/strict';
import { doorbell } from '../src/messages/doorbell.ts';

const rung = [], woken = [], jobs = []; let stopped = async () => new Map([['b', { on: 1 }], ['c', { on: 0 }]]);
const bell = doorbell({ live: { toPeople: (ids, type, data, workspace) => rung.push([ids, type, data, workspace]) }, background: work => { jobs.push(work().catch(() => {})); }, readStopped: () => stopped(), wakeCloud: async (ids, info) => { woken.push([ids, info]); } });
const settle = async () => { await bell.flush(); await Promise.all(jobs.splice(0)); return { rung: rung.splice(0), woken: woken.splice(0) }; };
bell.ring(['a', 'a', 'b', 'c'], 'now', { workspace: 'w' }); assert.deepEqual(await settle(), { rung: [[['a', 'c'], 'doorbell', { at: 'now' }, 'w']], woken: [[['a', 'c'], { workspace: 'w' }]] });
bell.ring(['b'], 'now'); bell.ring([], 'now'); assert.deepEqual(await settle(), { rung: [], woken: [] });
bell.ring(['b'], 'now', { forceStop: true }); assert.deepEqual(await settle(), { rung: [[['b'], 'doorbell', { at: 'now' }, undefined]], woken: [] });
const { error } = console; let logged = 0; console.error = () => { logged++; }; stopped = async () => { throw new Error('no database'); }; bell.ring(['a'], 'now'); assert.deepEqual(await settle(), { rung: [], woken: [] }); console.error = error; assert.equal(logged, 1);
console.log('ring-ais-test：全部通過');
