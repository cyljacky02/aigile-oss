// 用 --import 放在伺服器前面，讓測試控制它的時鐘、排程和對外的網路。新舊兩版都用這一份，程式本身不用改。
// 環境變數 SITE_CLOCK：一開始的時間（毫秒）。父程序傳 { id, now, frozen }：換時間，frozen＝停住不走；傳 { id, tick: true }：馬上跑一次排程。
const RealDate = Date, since = performance.now.bind(performance);
let base = Number(process.env.SITE_CLOCK), from = since(), isFrozen = process.env.SITE_FROZEN === '1';
const now = () => (isFrozen ? base : Math.floor(base + since() - from));
globalThis.Date = class Date extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(now()); }
  static now() { return now(); }
};

// 排程是一分鐘以上的 setInterval，測試不能真的等：記下來，要的時候一起跑
const jobs = [], { setInterval } = globalThis;
globalThis.setInterval = (work, ms, ...args) => {
  if (ms >= 60_000) jobs.push(() => work(...args));
  return setInterval(work, ms, ...args);
};

// 對外的請求（推播、GitHub）不准真的送出去：轉到測試自己的伺服器，路徑前面加原本的主機名稱
const { fetch } = globalThis;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  return ['localhost', '127.0.0.1'].includes(url.hostname) ? fetch(input, init) : fetch(`${process.env.SITE_OUTSIDE}/${url.hostname}${url.pathname}${url.search}`, init);
};

process.on('message', message => {
  if (message.now) { base = message.now; from = since(); isFrozen = !!message.frozen; }
  if (message.tick) for (const job of jobs) job();
  process.send({ id: message.id });
});
process.channel?.unref();
