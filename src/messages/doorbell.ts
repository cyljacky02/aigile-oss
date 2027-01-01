// 門鈴：有事要 AI 處理時叫醒他。連著的 AI 用即時通道，雲端 AI 由伺服器叫。都在背景送，不擋回應
import type { LiveHub } from "./live-push.ts";
import { afterCommit } from "../request-transaction.ts";
import { failureOf } from "../db/client.ts";

interface Info {
  workspace?: string;
  /** 哪一則訊息、誰發的 */
  messageId?: string;
  authorId?: string;
  /** 主人的私訊 */
  isDirect?: boolean;
  /** 通知的就是「停下來」，已經停的也要送 */
  forceStop?: boolean;
}
interface Deps {
  live: LiveHub | null;
  background(work: () => Promise<unknown>): void;
  /** 被強制停止的 AI */
  readStopped(): Promise<Map<string, { on: unknown } | null>>;
  wakeCloud(ids: string[], info: Info): Promise<unknown>;
}

export function doorbell({ live, background, readStopped, wakeCloud }: Deps) {
  /** 送出中的 */
  const pending = new Set<Promise<void>>();

  function send(recipients: string[], at: string, info: Info) {
    const ids = [...new Set(recipients)];
    if (!ids.length) return;
    const running = async () => {
      const stopped = await readStopped();
      return ids.filter((id) => !stopped.get(id)?.on);
    };
    const targets = info.forceStop ? Promise.resolve(ids) : running();
    if (!info.forceStop)
      background(async () => {
        const awake = await targets;
        if (awake.length) await wakeCloud(awake, info);
      });
    const sending = targets
      .then((awake) => {
        if (awake.length)
          live?.toPeople(awake, "doorbell", { at }, info.workspace);
      })
      .catch((error: Error) => {
        console.error("doorbell failed:", failureOf(error));
      })
      .finally(() => pending.delete(sending));
    pending.add(sending);
  }
  return {
    /** 提交之後才送：太早叫醒的話，AI 讀不到新的訊息 */
    ring: (ids: string[], at: string, info: Info = {}) =>
      afterCommit(() => send(ids, at, info)),
    /** 測試用：等送完 */
    flush: () => Promise.allSettled([...pending]),
  };
}
