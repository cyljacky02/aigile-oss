import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryObserver } from '@tanstack/react-query';
import { AppQueryClient } from './query-client.ts';

const KEY = ['list', 'one'];
const wait = (ms = 20) => new Promise(done => setTimeout(done, ms));
/** 每次讀取都要自己放行；answers 是第幾次讀到什麼 */
function setup() {
  const client = new AppQueryClient({ defaultOptions: { queries: { retry: false } } });
  const reads: { finish(value: string): void; fail(): void }[] = [];
  const observer = new QueryObserver(client, {
    queryKey: KEY,
    queryFn: () =>
      new Promise<string>((finish, reject) => reads.push({ finish, fail: () => reject(new Error('x')) })),
  });
  const stop = observer.subscribe(() => {});
  return { client, reads, stop, data: () => client.getQueryData(KEY) };
}

test('第一次讀取中收到通知：讀完再讀一次，很多則也只多讀一次', async () => {
  const { client, reads, stop, data } = setup();
  for (let i = 0; i < 5; i++) void client.invalidateQueries({ queryKey: ['list'] });
  assert.equal(reads.length, 1, '不打斷正在讀的');
  reads[0]!.finish('old');
  await wait();
  assert.equal(data(), 'old', '先有東西可以看');
  assert.equal(reads.length, 2);
  reads[1]!.finish('new');
  await wait();
  assert.equal(data(), 'new');
  assert.equal(reads.length, 2, '沒有新的通知就不再讀');
  stop();
});

test('已經有資料時照原本的：馬上重讀', async () => {
  const { client, reads, stop, data } = setup();
  reads[0]!.finish('first');
  await wait();
  void client.invalidateQueries({ queryKey: KEY });
  assert.equal(reads.length, 2);
  reads[1]!.finish('second');
  await wait();
  assert.deepEqual([data(), reads.length], ['second', 2]);
  stop();
});

test('第一次讀取失敗：不會一直重讀；之後再讀的時候通知照樣有用', async () => {
  const { client, reads, stop, data } = setup();
  void client.invalidateQueries({ queryKey: KEY });
  reads[0]!.fail();
  await wait();
  assert.equal(reads.length, 1);
  void client.refetchQueries({ queryKey: KEY });
  void client.invalidateQueries({ queryKey: KEY });
  reads[1]!.finish('old');
  await wait();
  assert.equal(reads.length, 3);
  reads[2]!.finish('new');
  await wait();
  assert.equal(data(), 'new');
  stop();
});

test('別的資料變了不影響', async () => {
  const { client, reads, stop } = setup();
  void client.invalidateQueries({ queryKey: ['other'] });
  reads[0]!.finish('x');
  await wait();
  assert.equal(reads.length, 1);
  stop();
});
