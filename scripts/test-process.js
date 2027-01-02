import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';

/** 伺服器印的實際網址；還沒印是 undefined。用 PORT=0 啟動，埠號由系統給，就不會先找好空的又被別人拿走 */
export const listeningAt = text => /已啟動：(http:\/\/[^\s（]+)/.exec(text)?.[1];

/** 等程序印出這一行。它常常先寫檔、送出，才印日誌：看到結果就馬上查日誌會太早 */
export async function logged(read, pattern, label = '') {
  for (const end = Date.now() + 8000; !pattern.test(read());) {
    if (Date.now() > end) throw new Error(`日誌沒有 ${pattern}${label && `（${label}）`}：\n${read().slice(-800)}`);
    await delay(20);
  }
}

export function killTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    if (result.status === 0) return;
  }
  child.kill('SIGKILL');
}

export async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.once('close', resolve));
  killTree(child);
  await closed;
}

export async function stopServer(server) {
  if (!server?.listening) return;
  const closed = new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  server.closeAllConnections?.();
  await closed;
}

// Register before startup so an exit between Browser.close and teardown is observable.
const closedChildren = new WeakMap();

export function trackChild(kids, child) {
  closedChildren.set(child, new Promise(resolve => child.once('close', resolve)));
  kids.push(child);
}

export async function stopBrowsers(ws, kids) {
  const [server, ...browsers] = kids;
  // Chrome helpers can hold the output pipes for about 15 seconds after Chrome itself exits, which delays 'close'.
  // Windows still waits for them, because the profile folder stays locked until they are gone.
  if (process.platform !== 'win32') for (const child of browsers) {
    const release = () => { child.stdout?.destroy(); child.stderr?.destroy(); };
    if (child.exitCode !== null || child.signalCode !== null) release(); else child.once('exit', release);
  }
  const browsersClosed = Promise.all(browsers.map(child => closedChildren.get(child)));
  try {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
      // The socket disconnects before Chrome finishes flushing its profile on Windows.
      await Promise.race([browsersClosed, delay(5000, undefined, { ref: false })]);
    }
  } finally {
    ws?.close();
    for (const child of browsers) killTree(child);
    killTree(server);
    await Promise.all(kids.map(child => closedChildren.get(child)));
  }
}

// Windows 上剛停掉的程序還會佔住資料夾一下。Node 22 的 rmSync 第一次遇到 EBUSY 就直接丟錯，不會照 maxRetries 重試，所以整個重來
export async function removeFixture(dir) {
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      return;
    } catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(err.code) || Date.now() >= deadline) throw err;
      await delay(250);
    }
  }
}
