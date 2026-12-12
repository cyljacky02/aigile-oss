// 「我的電腦」：配對過的電腦和登記的資料夾（舊版 devicesBar）
import { useEffect, useRef, useState } from 'react';
import { api } from '../../../shared/api/api';
import { L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { usePrompt } from '../../../shared/ui/prompt-modal';
import { toast } from '../../../shared/ui/toast';
import { folderName, oldComputers, platformName, seenText } from '../computers';
import { folderTime } from '../when';
import type { Computer } from '../types';
import { RemoveOldDialog } from './remove-old-dialog';
import { UnregisterDialog } from './unregister-dialog';

interface FolderProps {
  device: Computer;
  folder: string;
  onUnregister: () => void;
  onWithdraw: (removalId: string) => void;
}

function FolderRow({ device, folder, onUnregister, onWithdraw }: FolderProps) {
  const users = (device.ais ?? []).filter(a => a.folder === folder);
  const usage = device.folderUsage?.find(row => row.folder === folder);
  const last = usage?.lastUsedAt;
  const removal = usage?.removalId;
  const code = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState<'' | 'ok' | 'fail'>('');
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(''), 5000);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copyPath() {
    try {
      await navigator.clipboard.writeText(folder);
      setCopied('ok');
    } catch {
      // 瀏覽器不讓寫剪貼簿：把畫面上的路徑選起來，讓人直接按複製
      setCopied('fail');
      const range = document.createRange();
      if (code.current) range.selectNodeContents(code.current);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  }
  return (
    <div className="ma-folder-row">
      <div>
        <b>{folderName(folder)}</b>
        <code ref={code}>{folder}</code>
        {users.length
          ? users.map(a => (
              <span key={a.aiId} className={`pill-tag ${a.running ? 'green' : 'blue'}`}>
                {a.name}
              </span>
            ))
          : t('沒有 AI 在用')}
        {removal && <strong>{t('正在取消登記，等候視窗關閉')}</strong>}
        <small>
          {t('上次使用')} <time>{last ? folderTime(last) : '—'}</time>
        </small>
      </div>
      <details>
        <summary aria-label={t('資料夾選單')}>⋯</summary>
        <button type="button" className="btn small" onClick={() => void copyPath()}>
          {t('複製路徑')}
        </button>
        <button
          type="button"
          className="btn small danger-outline"
          onClick={() => (removal ? onWithdraw(removal) : onUnregister())}
        >
          {t(removal ? '撤回取消登記' : '取消登記…')}
        </button>
        <span className={`ma-copy-note${copied === 'fail' ? ' bad' : ''}`} role="status">
          {copied === 'ok' && L('✓ 已複製路徑', '✓ Path copied')}
          {copied === 'fail' &&
            L(
              '⚠ 沒能複製。路徑已選取，請按 Ctrl／⌘＋C 手動複製。',
              '⚠ Could not copy. The path is selected: press Ctrl/⌘+C to copy it.',
            )}
        </span>
      </details>
    </div>
  );
}

interface Props {
  launchers: Computer[];
  reload: () => Promise<unknown>;
}

export function ComputersSection({ launchers, reload }: Props) {
  const [managing, setManaging] = useState(false);
  const [ask, promptNode] = usePrompt();
  const [unregister, setUnregister] = useState<{ device: Computer; folder: string } | null>(null);
  const [removingOld, setRemovingOld] = useState(false);
  if (!launchers.length) return null;
  const old = oldComputers(launchers);
  const route = (c: Computer) => '/api/launchers/' + encodeURIComponent(c.id);

  async function run(work: () => Promise<unknown>) {
    try {
      await work();
      await reload();
    } catch (e) {
      toast((e as Error).message);
    }
  }
  async function rename(c: Computer) {
    const name = await ask({ title: t('電腦改名'), label: t('電腦名稱'), value: c.name, max: 80 });
    if (!name || name === c.name) return;
    await run(() => api(route(c), { method: 'PATCH', body: { name } }));
  }
  async function remove(c: Computer) {
    const ok = await confirmDialog({
      title: t('移除這台電腦？'),
      confirmText: t('移除這台電腦'),
      danger: true,
      message: L(
        `移除「${c.name}」後，網頁不能再從這台電腦啟動 AI，在這台的 AI 設定會清掉，還沒執行的啟動會取消。AI 和 Token 不受影響。不能復原，要再用就重新接上這台電腦。`,
        `After removing ${c.name}, the web can't start AIs on it, AI settings on it are cleared and pending starts are cancelled. AIs and tokens are unaffected. This can't be undone; connect the computer again to use it.`,
      ),
    });
    if (ok) await run(() => api(route(c) + '/disable', { method: 'POST' }));
  }
  /** 取消登記前再讀一次，資料夾已經不在就只重畫 */
  async function openUnregister(c: Computer, folder: string) {
    try {
      const latest = await api<{ launchers: Computer[] }>('/api/launcher');
      const current = latest.launchers.find(d => d.id === c.id);
      if (!current?.folders?.includes(folder)) return void (await reload());
      setUnregister({ device: current, folder });
    } catch (e) {
      toast((e as Error).message);
    }
  }

  const computer = (c: Computer) => (
    <section className="ma-computer" key={c.id}>
      <header>
        <div>
          <b>{c.name}</b>
          <small>
            {platformName(c.platform)} · <span>{seenText(c)}</span>
          </small>
        </div>
        <div className="ma-computer-actions">
          <button type="button" className="btn small" onClick={() => void rename(c)}>
            {t('改名')}
          </button>
          <button type="button" className="btn small" onClick={() => void remove(c)}>
            {t('移除電腦')}
          </button>
        </div>
      </header>
      {c.folders?.length ? (
        c.folders.map(f => (
          <FolderRow
            key={f}
            device={c}
            folder={f}
            onUnregister={() => void openUnregister(c, f)}
            onWithdraw={id =>
              void run(() =>
                api(`${route(c)}/folder-removals/${encodeURIComponent(id)}/withdraw`, { method: 'POST' }),
              )
            }
          />
        ))
      ) : (
        <p>{t('這台電腦沒有登記的資料夾。在要用的資料夾執行 npx aigile-cli 就會登記。')}</p>
      )}
    </section>
  );

  return (
    <div className="ma-devices">
      {promptNode}
      <div className="ma-computers-head">
        <strong>{t('我的電腦')}</strong>
        <button
          type="button"
          className="btn small"
          aria-expanded={managing}
          onClick={() => setManaging(!managing)}
        >
          {t('管理')}
        </button>
      </div>
      {managing && (
        <div>
          <p>{t('配對過的電腦和登記的資料夾。取消登記只移除登記，不會刪電腦上的檔案。')}</p>
          {launchers.filter(c => !old.has(c.id)).map(computer)}
          {!!old.size && (
            <details className="ui-fold ma-old">
              <summary>{L(`舊的電腦（${old.size}）`, `Older entries (${old.size})`)}</summary>
              <p>
                {L(
                  '跟上面的電腦同名、現在不在線，多半是同一台重新配對留下的。確定不用了可以移除，電腦上的檔案不會動。',
                  'Same name as a computer above and offline, usually left over from pairing again. Remove the ones you no longer use; files on the computer are untouched.',
                )}
              </p>
              <button type="button" className="btn small" onClick={() => setRemovingOld(true)}>
                {L('移除舊的電腦…', 'Remove older entries…')}
              </button>
              {launchers.filter(c => old.has(c.id)).map(computer)}
            </details>
          )}
        </div>
      )}
      {unregister && (
        <UnregisterDialog
          {...unregister}
          onClose={() => {
            setUnregister(null);
            void reload();
          }}
        />
      )}
      {removingOld && (
        <RemoveOldDialog
          onClose={() => {
            setRemovingOld(false);
            void reload();
          }}
        />
      )}
    </div>
  );
}
