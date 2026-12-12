// 列上按鈕與「⋯」選單的動作。確認文字照舊版
import { useState } from 'react';
import { L, t } from '../../shared/i18n';
import { confirmDialog, type ConfirmOptions } from '../../shared/ui/confirm';
import { toast } from '../../shared/ui/toast';
import { api } from '../../shared/api/api';
import type { IssuedToken } from './components/token-dialog';
import { canRun, isConnected } from './ai-state';
import { copyDiagnostic } from './diagnostic';
import { copyFull, copyShort, copyStartLine, markCopied } from './onboarding';
import { useAiWrite } from './queries';
import type { Tools } from './use-tools';
import type { MyAiItem } from './types';

const CONFIRM: Record<string, (ai: MyAiItem) => ConfirmOptions> = {
  disable: ai => ({
    title: t('停用 AI？'),
    confirmText: t('停用這隻 AI'),
    danger: true,
    message: ai.external
      ? ai.name + ' · ' + t('外部代理')
      : t(`停用後 ${ai.name} 的 Token 會立即失效，它將無法再讀寫群組，之後可以重新啟用。`),
  }),
  delete: ai => ({
    title: t('永久刪除 AI？'),
    confirmText: t('永久刪除'),
    danger: true,
    expectText: ai.name,
    message: t(
      `${ai.name} 的 Token 會立即失效，從成員名單、@ 選單、團隊狀態消失，不可復原。它發過的訊息與卡片紀錄會保留並標「（已刪除）」；它負責且未完成的卡片會變成未指派。`,
    ),
  }),
  reissue: ai => ({
    title: t('重發 Token？'),
    confirmText: t('重發'),
    message: t(`重發後，${ai.name} 目前的 Token 會立即失效，需要把新 Token 換給它。`),
  }),
};

/** 開著的對話框；ai 用代號記，內容跟著清單更新 */
export interface Open {
  kind: 'stop' | 'force-stop' | 'resume' | 'how-stop' | 'how-update' | 'logs' | 'launch';
  id: string;
}
const DIALOGS = ['force-stop', 'resume', 'how-stop', 'how-update', 'logs'] as const;
const aiPath = (id: string, path: string) => `/api/my-ais/${encodeURIComponent(id)}/${path}`;

interface Deps {
  openTab: (id: string, tab: 'conn' | 'skills') => void;
  reload: () => Promise<unknown>;
  tools: Tools;
  owner: string;
  /** 打開接入分頁並看某一張接法 */
  showWay: (id: string, way: 'run' | 'line') => void;
}

export function useAiActions({ openTab, reload, tools, owner, showWay }: Deps) {
  const write = useAiWrite();
  const [issued, setIssued] = useState<IssuedToken | null>(null);
  const [dialog, setDialog] = useState<Open | null>(null);

  /** 寫入後重讀；失敗跳 toast 也重讀，畫面對回伺服器的狀態 */
  async function send(request: Promise<unknown>) {
    try {
      await request;
    } catch (e) {
      toast((e as Error).message);
    }
    await reload();
  }

  /** stop-wrap／stop-now／stop-wait／stop-cancel */
  async function stop(ai: MyAiItem, act: string) {
    const w = ai.launcher?.window;
    if (!w) return void (await reload());
    if (
      act === 'stop-now' &&
      !(await confirmDialog({
        title: t('立刻關掉視窗？'),
        confirmText: t('立刻關'),
        danger: true,
        message: t('不等 AI 收尾就關，正在做的可能沒存到。Token 不變，之後還能再啟動。'),
      }))
    )
      return;
    await send(
      api(aiPath(ai.participantId, 'stop'), {
        method: 'POST',
        body: { jobIds: w.jobIds, action: act.slice('stop-'.length) },
      }),
    );
  }

  async function askStop(ai: MyAiItem) {
    const w = ai.launcher?.window;
    if (!w) return void (await reload());
    if (w.online) return setDialog({ kind: 'stop', id: ai.participantId });
    const ok = await confirmDialog({
      title: L('連上就停止？', 'Stop once it connects?'),
      confirmText: L('連上就停止', 'Stop when connected'),
      message: L(
        `「${w.launcherName}」離線（可能沒開機、沒網路，或啟動器被關掉），停止會等它連上才送到。`,
        `"${w.launcherName}" is offline. The stop is sent once it connects.`,
      ),
    });
    if (ok) await stop(ai, 'stop-wrap');
  }

  /** 啟動器登記好又在線就直接開，不然開對話框選電腦 */
  async function launch(ai: MyAiItem, act: string) {
    if (act === 'local-change' || !ai.launcher?.registered || !ai.launcher.launcherOnline)
      return setDialog({ kind: 'launch', id: ai.participantId });
    await send(api(aiPath(ai.participantId, 'launch'), { method: 'POST', body: {} }));
  }

  async function removeComputer(ai: MyAiItem) {
    const ok = await confirmDialog({
      title: t('從這台電腦移除？'),
      confirmText: t('從這台電腦移除'),
      message: t(
        `移除後，網頁不能再從這台電腦啟動「${ai.name}」，還沒執行的啟動會取消。AI 和 Token 不受影響，之後可以再設定一次。`,
      ),
    });
    if (ok) await send(api(aiPath(ai.participantId, 'launcher'), { method: 'DELETE' }));
  }

  async function copy(ai: MyAiItem, act: 'short' | 'start' | 'copy', tool: string) {
    // 沒選過工具：不複製，打開接入分頁請他先選
    if (act === 'short' && !tool) return showWay(ai.participantId, 'line');
    if (act === 'start' && ai.expiresAt && Date.parse(ai.expiresAt) <= Date.now())
      return toast(t('Token 已過期，請先按「重發 Token」'));
    // 平台只存 Token 雜湊：完整版一律附一組新 Token（舊的失效）
    if (
      act === 'copy' &&
      ai.lastSeenAt &&
      !(await confirmDialog({
        title: t('換一組 Token 並複製接入設定？'),
        confirmText: t('換新並複製'),
        message: L(
          `平台不保存 Token 原文，所以完整接入設定會附一組新 Token：${ai.name} 現在用的會立刻失效，要把這份新設定貼給它。`,
          `The platform does not keep the token itself, so the full setup comes with a new one: the current token of ${ai.name} stops working at once, and you need to paste the new setup to it.`,
        ),
      }))
    )
      return;
    try {
      if (act === 'copy') toast(await copyFull(ai, tool));
      else {
        toast(await (act === 'short' ? copyShort(ai, owner, tool) : copyStartLine(ai, tool)));
        markCopied(ai.participantId);
      }
    } catch (e) {
      toast((e as Error).message);
    }
    await reload();
  }

  async function run(ai: MyAiItem, act: string) {
    const id = ai.participantId;
    const tool = tools.of(ai);
    if (act === 'conn') return showWay(id, canRun(ai, tool) && !isConnected(ai) ? 'run' : 'line');
    if (act === 'conn-line') return showWay(id, 'line');
    if (act === 'skills') return openTab(id, act);
    if (act === 'short' || act === 'start' || act === 'copy') return copy(ai, act, tool);
    const kind = DIALOGS.find(k => k === act);
    if (kind) return setDialog({ kind, id });
    if (act === 'copy-diagnostic')
      return void toast(
        await copyDiagnostic({ status: ai.launchErrorStatus, error: ai.launchError, at: ai.launchErrorAt }),
      );
    if (act === 'reload') return void (await reload());
    if (act === 'cloud-run') {
      try {
        const r = await api<{ started?: boolean }>(aiPath(id, 'cloud/run'), { method: 'POST' });
        toast(r.started ? t('已叫醒，再跑一輪') : t('它正在跑，這輪結束會接著處理'));
      } catch (e) {
        toast((e as Error).message);
      }
      return void (await reload());
    }
    if (act === 'stop') return askStop(ai);
    if (act.startsWith('stop-')) return stop(ai, act);
    if (act === 'local-change' || act === 'local-launch') return launch(ai, act);
    if (act === 'local-remove') return removeComputer(ai);
    const name = act === 'token' ? 'reissue' : act;
    const confirm = CONFIRM[name];
    if (confirm && !(await confirmDialog(confirm(ai)))) return;
    try {
      if (name === 'enable' || name === 'disable') await write.mutateAsync({ id, path: name });
      else if (name === 'delete') {
        const r = (await write.mutateAsync({ id, path: 'delete', body: { confirmName: ai.name } })) as {
          unassignedCards: string[];
        };
        toast(
          r.unassignedCards.length ? t(`已刪除；${r.unassignedCards.join('、')} 變成未指派`) : t('已刪除'),
        );
      } else if (name === 'reissue') {
        const r = (await write.mutateAsync({ id, path: 'reissue' })) as { token: string; expiresAt?: string };
        setIssued({ id, name: ai.name, token: r.token, expiresAt: r.expiresAt });
      } else toast(t('這一頁還沒轉成 React'));
    } catch {
      // 失敗訊息已由 useAiWrite 跳出
    }
  }
  return {
    run,
    stop,
    issued,
    showToken: setIssued,
    closeToken: () => setIssued(null),
    dialog,
    closeDialog: () => setDialog(null),
  };
}
