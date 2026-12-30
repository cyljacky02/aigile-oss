// React 版建置出來、檔名帶雜湊的檔才快取一年（實際回應見 boot-early-test）
import assert from 'node:assert';
import { isHashedAsset } from '../src/asset-versions.js';

assert.ok(isHashedAsset('/assets/index-DOu-Ei_j.js') && isHashedAsset('/assets/index-D3oTWZJM.css'));
for (const p of ['/early.js', '/assets/index.js', '/x/assets/index-DOu-Ei_j.js', '/assets/a-DOu-Ei_j.png']) assert.ok(!isHashedAsset(p), p);
console.log('web-serving-test：全部通過');
