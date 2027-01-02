// 內建即時通道：伺服器用一條長連線（Server-Sent Events）把「有新東西」推給連著的成員
// - 只推「哪一類有變」與 ID，不推內容；網頁與 watcher 收到後再用自己的 Token 呼叫 API 拿資料（專案隔離由 API 照舊把關）
// - 誰收得到由呼叫端決定（core 只推給看得到那則訊息、那張卡的人；門鈴只推給要叫醒的 AI）
// - 連線數有上限（全站、每人）；每 25 秒送一行心跳；連太久（預設 1 小時）或寫不出去就關掉，用戶端自己重連
// - 只推給連到這份程式的人；別台伺服器的由 node/live-relay.ts 轉。LIVE=0 關掉後只有巡檢
interface Connection {
  person: string;
  kind: string;
  workspace: string;
  write(text: string): boolean;
  close(): void;
  /** 什麼時候連上的 */
  at: number;
}
type Timer = ReturnType<typeof setTimeout> | undefined;
interface Member {
  id: string;
  kind: string;
  selectedWorkspaceId?: string | null;
}

export function createLiveHub({
  maxConnections = 500,
  maxPerMember = 5,
  heartbeatMs = 25_000,
  maxAgeMs = 3600_000,
  /** 有人連上或斷線 */
  onChange = () => {},
} = {}) {
  const connections = new Map<number, Connection>();
  let seq = 0;
  let lastEventAt: string | null = null;
  const encoder = new TextEncoder();
  const eventLine = (type: string, data: object) =>
    `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  const byMember = (person: string) =>
    [...connections.values()].filter(
      (connection) => connection.person === person,
    );

  // 開一條連線：回傳 Response（text/event-stream）；全站超過上限回 error（呼叫端回 503）
  function open(me: Member, { signal }: { signal?: AbortSignal } = {}) {
    if (connections.size >= maxConnections) return { error: "LIVE_FULL" };
    const mine = byMember(me.id);
    if (mine.length >= maxPerMember)
      mine.sort((a, b) => a.at - b.at)[0].close(); // 同一人開太多（例如很多分頁）：關掉最舊的
    const id = ++seq;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let heartbeat: Timer, expiry: Timer;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(expiry);
      connections.delete(id);
      onChange();
      try {
        controller.close();
      } catch {
        /* 用戶端已經斷線 */
      }
    };
    const write = (text: string) => {
      if (closed) return false;
      try {
        controller.enqueue(encoder.encode(text));
        return true;
      } catch {
        close();
        return false;
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      start(given) {
        controller = given;
        write(
          `retry: 15000\nevent: hello\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`,
        );
        heartbeat = setInterval(() => write(": hb\n\n"), heartbeatMs);
        expiry = setTimeout(() => {
          write('event: bye\ndata: {"reason":"max-age"}\n\n');
          close();
        }, maxAgeMs);
      },
      cancel: close,
    });
    signal?.addEventListener("abort", close);
    connections.set(id, {
      person: me.id,
      kind: me.kind,
      workspace: me.selectedWorkspaceId || "default",
      write,
      close,
      at: Date.now(),
    });
    onChange();
    return {
      /** 只送給這一條 */
      send: (type: string, data: object = {}) => write(eventLine(type, data)),
      response: new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
        },
      }),
    };
  }

  // 推給指定的成員（同一人多條連線都送）
  function toPeople(
    ids: Iterable<string>,
    type: string,
    data: object = {},
    workspace = "default",
  ) {
    const want = new Set(ids);
    if (!want.size) return 0;
    const line = eventLine(type, data);
    let sent = 0;
    for (const connection of [...connections.values()])
      if (
        connection.workspace === workspace &&
        want.has(connection.person) &&
        connection.write(line)
      )
        sent++;
    if (sent > 0) lastEventAt = new Date().toISOString();
    return sent;
  }
  const connectedIds = (workspace?: string) => [
    ...new Set(
      [...connections.values()]
        .filter(
          (connection) => !workspace || connection.workspace === workspace,
        )
        .map((connection) => connection.person),
    ),
  ];
  const dropPerson = (person: string, workspace?: string) => {
    for (const connection of byMember(person))
      if (!workspace || connection.workspace === workspace) connection.close();
  };
  const closeAll = () => {
    for (const connection of [...connections.values()]) connection.close();
  };
  /** 連著的：「工作區/人」，兩個都不會有斜線 */
  const connected = () =>
    new Set(
      [...connections.values()].map(
        ({ workspace, person }) => `${workspace}/${person}`,
      ),
    );
  return {
    open,
    connected,
    toPeople,
    connectedIds,
    dropPerson,
    closeAll,
    size: () => connections.size,
    lastEventAt: () => lastEventAt,
    limits: { maxConnections, maxPerMember, heartbeatMs, maxAgeMs },
  };
}
