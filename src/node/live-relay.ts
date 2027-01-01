// 好幾台伺服器時，把即時通知轉給連在別台的人（PostgreSQL 的 LISTEN／NOTIFY）。
// - 每台說出誰連著自己；要推給誰由 live-push.ts 照權限算，這裡只負責送到那個人在的伺服器
// - 只送「哪一類有變」和 ID，跟 live.ts 一樣不含內容
// - 只有一台的時候什麼都不送。漏掉也沒關係：網頁和 watcher 本來就會定期巡檢
// - 提交之後才送，而且一次送一批：NOTIFY 放在請求的交易裡會拖慢全站的寫入
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { Live } from "../core/core-base.ts";
import type { createLiveHub } from "../messages/live.ts";

const RETRY_MS = 1_000;
/** 變動和通知先等一下，湊成一批 */
const GATHER_MS = 5;
/** 還有別台時，多久說一次自己還在；三次多都沒聽到就當作關了 */
const BEAT_MS = 20_000;
const ANSWER_MS = 5_000;
/** NOTIFY 一則最多 8,000 位元組 */
const MAX_BYTES = 7_900;
const MAX_IDS = 200;
/** 連線斷掉時先留著的 */
const MAX_WAITING = 1_000;

type Client = InstanceType<typeof pg.Client>;
type Hub = ReturnType<typeof createLiveHub>;
/** people：「工作區/人」 */
type Message =
  | { kind: "hello" }
  | { kind: "here"; people: string[]; isFirst: boolean }
  | { kind: "joined" | "left"; people: string[] }
  | {
      kind: "show";
      ids: string[];
      type: string;
      data: object;
      workspace: string;
    }
  | { kind: "drop"; person: string; workspace?: string };
type Received = Message & { from: string };

const chunks = <Item>(items: Item[]) =>
  Array.from({ length: Math.ceil(items.length / MAX_IDS) }, (_, i) =>
    items.slice(i * MAX_IDS, (i + 1) * MAX_IDS),
  );

export function liveRelay({
  connect,
  schema = "public",
  beatMs = BEAT_MS,
}: {
  connect(): Promise<Client>;
  schema?: string;
  /** 測試用 */
  beatMs?: number;
}) {
  const me = randomUUID();
  // 同一個資料庫可能有好幾個站，各用自己的 schema
  const channel = `aigile_live_${createHash("sha256").update(schema).digest("hex").slice(0, 16)}`;
  /** 別台伺服器 → 誰連著它 */
  const others = new Map<string, { people: Set<string>; heardAt: number }>();
  let hub: Hub;
  let client: Client | null = null;
  let isClosed = false;
  let waiting: string[] = [];
  let count = 0;
  let isSending = false;
  let announced = new Set<string>();
  let isGathering = false;

  /** 一條連線一次問一句 */
  let asking: Promise<unknown> = Promise.resolve();
  function ask(on: Client, text: string, values?: unknown[]) {
    const answer = asking.then(() => on.query(text, values));
    asking = answer.catch(() => {});
    return answer;
  }
  async function flush() {
    if (isSending || !client) return;
    isSending = true;
    while (client && waiting.length) {
      const batch = waiting;
      waiting = [];
      await ask(
        client,
        "SELECT pg_notify($1, one) FROM unnest($2::text[]) AS one",
        [channel, batch],
      ).catch((error: Error) =>
        console.error("即時通知轉送失敗：", error.message),
      );
    }
    isSending = false;
  }
  function send(message: Message) {
    // n：內容一樣的兩則，PostgreSQL 在同一個交易裡只送一則
    const text = JSON.stringify({ ...message, from: me, n: ++count });
    if (Buffer.byteLength(text) > MAX_BYTES) {
      console.error(`即時通知太長，沒有轉送：${message.kind}`);
      return;
    }
    waiting.push(text);
    if (waiting.length > MAX_WAITING) waiting.shift();
    setTimeout(() => void flush(), GATHER_MS).unref();
  }

  // ---------- 誰連著哪一台 ----------
  function announceAll() {
    announced = hub.connected();
    const parts = chunks([...announced]);
    for (const [i, people] of (parts.length ? parts : [[]]).entries())
      send({ kind: "here", people, isFirst: i === 0 });
  }
  /** 有人連上或斷線：只說跟上次不同的 */
  function changed() {
    if (isGathering) return;
    isGathering = true;
    setTimeout(() => {
      isGathering = false;
      if (!others.size) return; // 別台出現時會問，那時再全部說
      const now = hub.connected();
      const joined = [...now].filter((one) => !announced.has(one));
      const left = [...announced].filter((one) => !now.has(one));
      announced = now;
      for (const people of chunks(joined)) send({ kind: "joined", people });
      for (const people of chunks(left)) send({ kind: "left", people });
    }, GATHER_MS).unref();
  }
  function serverOf(from: string) {
    let server = others.get(from);
    if (!server) others.set(from, (server = { people: new Set(), heardAt: 0 }));
    server.heardAt = Date.now();
    return server;
  }

  function receive(text: string) {
    const message = JSON.parse(text) as Received;
    const { from, kind } = message;
    if (from === me) return;
    const isNew = !others.has(from);
    const server = serverOf(from);
    // 以為它關了、其實還在：那段期間沒有告訴它誰連上，要重說
    if (kind === "hello" || isNew) announceAll();
    if (kind === "here") {
      if (message.isFirst) server.people = new Set();
      for (const one of message.people) server.people.add(one);
    } else if (kind === "joined")
      for (const one of message.people) server.people.add(one);
    else if (kind === "left")
      for (const one of message.people) server.people.delete(one);
    else if (kind === "show")
      hub.toPeople(message.ids, message.type, message.data, message.workspace);
    else if (kind === "drop") hub.dropPerson(message.person, message.workspace);
  }

  // ---------- 連線 ----------
  async function listen() {
    const next = await connect();
    const gone = () => {
      if (client !== next) return;
      client = null;
      next.connection.stream.destroy();
      if (!isClosed) void retry();
    };
    next.on("error", gone);
    next.on("end", gone);
    next.on("notification", ({ payload }) => {
      try {
        receive(payload ?? "");
      } catch (error) {
        console.error("看不懂別台伺服器的即時通知：", (error as Error).message);
      }
    });
    await ask(next, `LISTEN ${channel}`);
    client = next;
    send({ kind: "hello" });
    announceAll();
  }
  let isRetrying = false;
  async function retry() {
    if (isRetrying) return;
    isRetrying = true;
    let told = "";
    while (!client && !isClosed) {
      await listen().catch((error: Error) => {
        // 同樣的原因只說一次
        if (error.message !== told)
          console.error(
            `即時通知還沒接上別台伺服器：${(told = error.message)}`,
          );
      });
      if (!client) await new Promise((done) => setTimeout(done, RETRY_MS));
    }
    isRetrying = false;
  }
  const beat = setInterval(() => {
    for (const [id, { heardAt }] of others)
      if (Date.now() - heardAt > beatMs * 3.25) others.delete(id);
    if (others.size) announceAll();
    const asked = client;
    if (!asked) return;
    // 連線沒有斷、只是不再回應，要自己發現
    const limit = setTimeout(
      () => asked.connection.stream.destroy(),
      ANSWER_MS,
    );
    void ask(asked, "SELECT 1")
      .catch(() => {})
      .finally(() => clearTimeout(limit));
  }, beatMs);
  beat.unref();

  return {
    /** 給 createLiveHub 的 onChange */
    changed,
    /** 接上別台伺服器。回傳的用起來跟原本的一樣，只是也包含連在別台的人 */
    async join(local: Hub): Promise<Live> {
      hub = local;
      await retry();
      const isElsewhere = (one: string) =>
        [...others.values()].some(({ people }) => people.has(one));
      return {
        ...local,
        connectedIds(workspace) {
          const ids = new Set(local.connectedIds(workspace));
          for (const { people } of others.values())
            for (const one of people) {
              const at = one.indexOf("/");
              if (!workspace || one.slice(0, at) === workspace)
                ids.add(one.slice(at + 1));
            }
          return [...ids];
        },
        toPeople(ids, type, data = {}, workspace = "default") {
          const away = [...new Set(ids)].filter((id) =>
            isElsewhere(`${workspace}/${id}`),
          );
          for (const part of chunks(away))
            send({ kind: "show", ids: part, type, data, workspace });
          return local.toPeople(ids, type, data, workspace);
        },
        dropPerson(person, workspace) {
          // 收回登入：不管知不知道他連在哪，都請別台關掉
          if (others.size) send({ kind: "drop", person, workspace });
          local.dropPerson(person, workspace);
        },
      };
    },
    async close() {
      isClosed = true;
      clearInterval(beat);
      await client?.end().catch(() => {});
    },
  };
}
