// Node 太舊就說清楚再停。server.js 和 npm start（ensure-web.mjs）第一個 import 它。
// 只用舊版也看得懂的寫法；需要的版本寫在 package.json 的 engines
import { readFileSync } from 'node:fs';

const { engines } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const numbers = text => text.match(/\d+/g).map(Number);
const [major, minor] = numbers(engines.node), [nowMajor, nowMinor] = numbers(process.versions.node);
if (nowMajor < major || (nowMajor === major && nowMinor < minor)) {
  console.error(`需要 Node.js ${major}.${minor} 以上（建議 26），目前是 ${process.versions.node}，請更新 Node.js 再啟動。`);
  process.exit(1);
}
