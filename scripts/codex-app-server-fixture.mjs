// Zero-dependency loopback RFC-6455 WebSocket fixture speaking the Codex App Server JSON-RPC protocol.
// Used by baseline benchmarks and reliability regression tests so real watcher.mjs + aigile-codex.mjs +
// aigile-codex-ui.mjs processes talk over real TCP/WebSocket loopback without monkey-patching globalThis.WebSocket.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stopServer } from './test-process.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function createWsReader(socket, onMessage, onClose) {
  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const raw = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      buf = buf.subarray(off + maskLen + len);
      if (mask) {
        for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i & 3];
      }
      if (opcode === 0x8) {
        try { socket.write(encodeFrame(0x8, Buffer.alloc(0))); } catch {}
        socket.end();
        onClose();
        return;
      }
      if (opcode === 0x9) {
        try { socket.write(encodeFrame(0xA, raw)); } catch {}
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        onMessage(raw.toString('utf8'));
      }
    }
  });
  socket.on('close', onClose);
  socket.on('error', () => {});
}

export async function startCodexAppServerFixture({
  agentDir,
  marker = `[Aigile ${crypto.randomUUID()}]`,
  threadId = `thr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
  otherThreads = [],
  onTurnStart = null,
} = {}) {
  const key = crypto.randomBytes(32).toString('hex');
  const state = {
    marker,
    threadId,
    threadLoaded: true,
    busy: false,
    refuseConnect: false,
    failBeforeTurnStart: false,
    dropOnTurnStart: false,       // accepts turn internally, drops socket BEFORE replying to turn/start
    dropDuringTurnPoll: false,    // replies to turn/start, drops socket on first thread/turns/list
    failTurnsList: false,         // rejects thread/turns/list with experimentalApi error
    nextTurnStatus: 'completed',  // 'completed' | 'failed' | 'interrupted'
    turnDelayMs: 30,
    deliveries: [],
    turns: [],
    connections: 0,
    rpcCalls: [],
  };

  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(426, { 'Content-Type': 'text/plain' });
    res.end('Upgrade Required');
  });

  server.on('upgrade', (req, socket) => {
    state.connections++;
    if (state.refuseConnect) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    if (req.headers.authorization !== `Bearer ${key}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const wsKey = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    const send = obj => {
      if (socket.destroyed) return;
      try { socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'))); } catch {}
    };
    const seenPolls = new Set();
    createWsReader(socket, async raw => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg.id) return;
      state.rpcCalls.push({ at: Date.now(), method: msg.method });
      const { id, method, params } = msg;
      if (method === 'initialize') {
        return send({ id, result: { userAgent: 'codex-fixture/0.173.0', codexHome: '/tmp/fixture' } });
      }
      if (method === 'thread/loaded/list') {
        if (state.failBeforeTurnStart) {
          return send({ id, error: { code: -32000, message: 'Injected bridge failure before turn/start' } });
        }
        const data = [...otherThreads.map(t => t.id), ...(state.threadLoaded ? [state.threadId] : [])];
        return send({ id, result: { data, nextCursor: null } });
      }
      if (method === 'thread/read') {
        const extra = otherThreads.find(t => t.id === params.threadId);
        if (extra) {
          return send({ id, result: { thread: { id: extra.id, preview: extra.preview || 'other thread', status: { type: 'idle' } } } });
        }
        if (params.threadId === state.threadId && state.threadLoaded) {
          return send({
            id,
            result: {
              thread: {
                id: state.threadId,
                preview: `${state.marker} managed foreground session`,
                status: { type: state.busy ? 'active' : 'idle' },
              },
            },
          });
        }
        return send({ id, error: { code: -32004, message: 'Thread not found' } });
      }
      if (method === 'turn/start') {
        if (state.failBeforeTurnStart) {
          return send({ id, error: { code: -32000, message: 'Injected turn/start rejection' } });
        }
        const turnId = `turn_${state.turns.length + 1}_${crypto.randomUUID().slice(0, 6)}`;
        const text = params?.input?.[0]?.text || '';
        const rec = {
          turnId,
          threadId: params.threadId,
          text,
          acceptedAt: Date.now(),
          status: 'in_progress',
        };
        state.deliveries.push(rec);
        state.turns.unshift(rec);
        state.busy = true;
        const finishTurn = async () => {
          try {
            if (onTurnStart) await onTurnStart(rec, state);
          } catch {}
          setTimeout(() => {
            rec.status = state.nextTurnStatus;
            rec.completedAt = Date.now();
            state.busy = false;
          }, state.turnDelayMs);
        };
        if (state.dropOnTurnStart) {
          finishTurn();
          socket.destroy();
          return;
        }
        send({ id, result: { turn: { id: turnId, status: 'in_progress' } } });
        finishTurn();
        return;
      }
      if (method === 'thread/turns/list') {
        if (state.failTurnsList) {
          return send({ id, error: { code: -32600, message: 'thread/turns/list requires experimentalApi capability' } });
        }
        if (state.dropDuringTurnPoll && !seenPolls.has(socket)) {
          seenPolls.add(socket);
          state.dropDuringTurnPoll = false;
          socket.destroy();
          return;
        }
        return send({
          id,
          result: {
            data: state.turns.slice(0, params?.limit || 8).map(t => ({ id: t.turnId, status: t.status })),
          },
        });
      }
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
    }, () => {
      sockets.delete(socket);
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `ws://127.0.0.1:${port}`;
  const uiPath = agentDir ? path.join(agentDir, 'foreground-ui.json') : null;
  const lockPath = agentDir ? path.join(agentDir, 'foreground.lock') : null;

  function publishForeground(pid = process.pid) {
    if (!agentDir) return;
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(lockPath, String(pid));
    fs.writeFileSync(uiPath, JSON.stringify({
      pid,
      marker: state.marker,
      key,
      url,
      threadId: state.threadId,
      createdAt: Date.now(),
    }));
  }

  function unpublishForeground() {
    if (!agentDir) return;
    try { fs.unlinkSync(uiPath); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }

  async function close() {
    unpublishForeground();
    for (const s of sockets) try { s.destroy(); } catch {}
    sockets.clear();
    await stopServer(server); // 剛連進來、還沒換成 WebSocket 的也要斷，不然會一直等
  }

  return { url, key, state, publishForeground, unpublishForeground, close };
}
