// 版本號一致：React 回報介面取 package.json，後端版本也要與 package.json 一致。
// 用法：node scripts/version-test.js
import fs from 'node:fs';
import assert from 'node:assert';

const read = f => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
try {
  const pkg = JSON.parse(read('package.json')).version;
  assert.match(pkg, /^\d+\.\d+\.\d+(-rc\.\d+)?$/, 'package.json 的版本要是 x.y.z 或 x.y.z-rc.N');
  assert.match(read('web/src/features/help/components/issue-feedback-modal.tsx'), /import \{ version as appVersion \} from ['"]\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/package\.json['"]/, 'React 回報使用 package.json 版本');
  assert.ok(read('src/version.js').includes(`export const APP_VERSION = '${pkg}'`), `src/version.js 的 APP_VERSION 要等於 ${pkg}`);
  console.log('version-test：全部通過');
} catch (e) {
  console.error('version-test 失敗：', e.message);
  process.exitCode = 1;
}
