// 起一個站（2.1.1 或這一版），用網址跟它說話。伺服器是另一個程序，跟真的部署一樣。
import { execFileSync, fork } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stopChild } from '../test-process.js';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLOCK = pathToFileURL(path.join(ROOT, 'scripts/release-site/clock.mjs')).href;

/** 從 git 標籤拿出發佈時的整個程式。套件版本跟現在的一樣，直接共用；網頁不在這裡檢查，放一個空的就能啟動 */
export function releasedCode(tag, dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xf', '-', '-C', dir], { input: execFileSync('git', ['archive', tag], { cwd: ROOT, maxBuffer: 1e9 }) });
  const wanted = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).optionalDependencies;
  const differs = Object.entries(wanted).some(([name, version]) => {
    const file = path.join(ROOT, 'node_modules', name, 'package.json');
    return !fs.existsSync(file) || JSON.parse(fs.readFileSync(file, 'utf8')).version !== version;
  });
  if (differs) execFileSync('npm', ['ci', '--omit=dev'], { cwd: dir, stdio: 'ignore', shell: process.platform === 'win32' });
  else fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist', 'index.html'), '<!doctype html><title>2.1.1</title>');
  return dir;
}

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

/** 這一版的程式，版本號換成指定的；匯入備份看版本，要分開試 */
export function codeAs(from, version, dir) {
  for (const name of ['src', 'scripts', 'public', 'docs', 'migrations', 'packages', 'package.json', 'server.js', 'server-main.js']) fs.cpSync(path.join(from, name), path.join(dir, name), { recursive: true });
  for (const name of ['node_modules', 'dist']) fs.symlinkSync(fs.realpathSync(path.join(from, name)), path.join(dir, name), 'junction');
  const edit = (name, change) => { const file = path.join(dir, name), text = fs.readFileSync(file, 'utf8'), changed = change(text); if (!changed.includes(`"${version}"`)) throw new Error(`${name} 的版本號換不掉`); fs.writeFileSync(file, changed); };
  edit('package.json', text => JSON.stringify({ ...JSON.parse(text), version }, null, 2));
  edit('src/version.ts', text => text.replace(/APP_VERSION = "[^"]+"/, `APP_VERSION = "${version}"`));
  return dir;
}

/** 執行中的伺服器，結束時全部關掉 */
const running = new Set();
export const stopAll = () => Promise.all([...running].map(stopChild));

/**
 * 啟動並等到可以用。env：這個站的設定；clock：{ now, frozen }；port 固定才能讓連結在重開後一樣。
 * 回傳的 call 不管成功失敗都給 { status, body, bytes, headers }
 */
export async function startSite({ dir, env, clock, port }) {
  port ??= await freePort();
  const output = [], { PATH, HOME, SystemRoot, TEMP, TMP, TMPDIR } = process.env;
  const child = fork(path.join(dir, 'server.js'), [], {
    cwd: dir, silent: true, execArgv: ['--import', CLOCK],
    env: { PATH, HOME, SystemRoot, TEMP, TMP, TMPDIR, PORT: String(port), HOST: '127.0.0.1', SITE_CLOCK: String(clock.now), SITE_FROZEN: clock.frozen ? '1' : '0', ...env },
  });
  running.add(child);
  child.once('close', () => running.delete(child));
  for (const stream of [child.stdout, child.stderr]) stream.on('data', text => output.push(String(text)));
  const waiting = new Map();
  let sent = 0;
  child.on('message', ({ id }) => { waiting.get(id)?.(); waiting.delete(id); });
  const tell = message => new Promise(resolve => { waiting.set(++sent, resolve); child.send({ id: sent, ...message }); });

  const url = `http://127.0.0.1:${port}`, startedAt = performance.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`伺服器沒有起來：\n${output.join('')}`);
    if (await fetch(`${url}/api/health`).then(response => response.ok, () => false)) break;
    if (performance.now() - startedAt > 120_000) throw new Error(`伺服器兩分鐘還沒起來：\n${output.join('')}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  /** who：{ token, workspace }；body：物件送 JSON，位元組原樣送 */
  async function call(who, pathname, method = 'GET', body, headers = {}) {
    const isFile = body instanceof Uint8Array;
    const response = await fetch(url + encodeURI(pathname).replaceAll('%25', '%'), {
      method, redirect: 'manual',
      headers: { ...(who?.token ? { authorization: `Bearer ${who.token}` } : {}), ...(who?.workspace ? { 'x-aigile-workspace': who.workspace } : {}), ...(who?.headers ?? {}), ...(body !== undefined && !isFile ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body === undefined ? {} : { body: isFile ? body : JSON.stringify(body) }),
    });
    const bytes = Buffer.from(await response.arrayBuffer()), text = bytes.toString();
    let parsed = text;
    if (response.headers.get('content-type')?.includes('json')) parsed = JSON.parse(text);
    return { status: response.status, body: parsed, bytes, headers: response.headers };
  }
  /** 一定要成功，回內容 */
  async function ok(...args) {
    const { status, body } = await call(...args);
    if (status >= 300) throw new Error(`${args[0]?.name ?? '沒登入'} ${args[2] ?? 'GET'} ${args[1]} ${JSON.stringify(args[3])?.slice(0, 300) ?? ''}\n→ ${status} ${JSON.stringify(body).slice(0, 600)}`);
    return body;
  }
  return { url, port, child, output, call, ok, ms: performance.now() - startedAt, setClock: clock => tell(clock), tick: () => tell({ tick: true }), stop: () => stopChild(child) };
}

/** 外面的世界：模型、webhook 接收端。都在本機，記下收到什麼。站不准連到自己的主機名稱，所以這裡叫 localhost、站叫 127.0.0.1 */
export async function outside() {
  const requests = [], answers = []; // answers：接下來幾次模型怎麼回
  const world = { requests, answers, hookStatus: 200 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString(), isModel = req.url.startsWith('/v1');
    requests.push({ url: req.url, method: req.method, headers: req.headers, text });
    res.setHeader('content-type', 'application/json');
    if (!isModel && world.hookStatus === 'hang') return; // 一直不回答
    if (!isModel) { res.statusCode = world.hookStatus; return res.end('{"received":true}'); }
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'small-model' }, { id: 'large-model' }] }));
    const message = JSON.parse(text).max_tokens === 16 ? { content: 'OK' } : answers.shift() ?? { content: '好的。' };
    res.end(JSON.stringify({ choices: [{ message }], usage: { total_tokens: 120 } }));
  }).listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  return Object.assign(world, { url: `http://localhost:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } });
}
