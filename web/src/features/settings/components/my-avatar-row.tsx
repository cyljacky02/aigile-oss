// 個人設定 › 個人資料的頭像列（舊版 openSettings 的 me 分頁＋changeMyAvatar）
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../../shared/api/api';
import { useAvatarImage } from '../../../shared/api/avatar-image';
import { keys } from '../../../shared/api/keys';
import { useParticipants } from '../../../shared/api/queries';
import type { Me, Participant } from '../../../shared/api/types';
import { getToken } from '../../../shared/auth/session';
import { workspaceHeaders } from '../../../shared/auth/store';
import { L, t } from '../../../shared/i18n';
import { Avatar, firstChar } from '../../../shared/ui/avatar';
import { AvatarDialog, type AvatarResult } from '../../../shared/ui/avatar-dialog';
import { ttlLabel } from '../../../shared/ui/file-ttl';
import { toast } from '../../../shared/ui/toast';

type Person = Participant & {
  avatarImg?: number | string | null;
  ownerParticipantId?: string;
  status?: string;
};
const auth = () => ({ ...workspaceHeaders(), Authorization: `Bearer ${getToken()}` });

/** onAsk：「請我的 AI 幫我做」；呼叫端要負責打開私訊 */
export function MyAvatarRow({ me, onAsk }: { me: Me; onAsk?: () => void }) {
  const qc = useQueryClient();
  const people = (useParticipants().data ?? []) as Person[];
  const person: Person = people.find(p => p.participantId === me.participantId) ?? me;
  const url = useAvatarImage(me.participantId, person.avatarImg);
  const [changing, setChanging] = useState(false);
  const human = me.memberType === 'human';
  const canAsk =
    human &&
    !!onAsk &&
    people.some(
      p => p.memberType === 'ai' && p.ownerParticipantId === me.participantId && p.status !== 'disabled',
    );

  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: keys.participants() }),
      qc.invalidateQueries({ queryKey: keys.anyMe() }),
    ]);

  async function revert() {
    try {
      await api('/api/me/avatar/revert', { method: 'POST' });
      await refresh();
      toast(t('已換回上一張頭像'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function apply(result: AvatarResult | null) {
    setChanging(false);
    if (!result || result.kind === 'keep') return;
    if (result.kind === 'ask') return onAsk?.();
    if (result.kind === 'revert') return revert();
    try {
      if (result.kind === 'img') {
        const res = await fetch('/api/me/avatar', {
          method: 'PUT',
          headers: { ...auth(), 'Content-Type': result.blob.type },
          body: result.blob,
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
          throw new ApiError(body.error?.message || t('頭像上傳失敗'));
        }
      } else {
        if (person.avatarImg) await api('/api/me/avatar', { method: 'DELETE' });
        await api('/api/me', { method: 'PATCH', body: { avatar: result.text } });
      }
      await refresh();
      toast(t('頭像已更新'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  return (
    <>
      <div className="avatar-row">
        <span className="av-56" id="set-avatar">
          <Avatar of={person} />
        </span>
        <div>
          <b>{L('我的頭像', 'My avatar')}</b>
          <span className="muted small">
            {L(
              '可上傳圖片，或用文字、表情符號。所有成員都會看到。',
              'Upload an image, or use text or an emoji. Everyone can see it.',
            )}
          </span>
        </div>
      </div>
      <div className="row set-av-acts">
        <button
          type="button"
          className="btn small primary"
          data-change-avatar
          onClick={() => setChanging(true)}
        >
          {L('更換', 'Change')}
        </button>
        {canAsk && (
          <button type="button" className="btn small" data-set-av="ask" onClick={onAsk}>
            {t('請我的 AI 幫我做')}
          </button>
        )}
        <button type="button" className="btn small" data-set-av="revert" onClick={() => void revert()}>
          {t('↩ 換回上一張')}
        </button>
      </div>
      {changing && (
        <AvatarDialog
          title={L('更換頭像', 'Change avatar')}
          isAi={!human}
          fallback={firstChar(me.name, L('人', 'H'))}
          current={{ text: person.avatar ?? '', imgUrl: url }}
          ai={
            human
              ? { askLabel: canAsk ? t('請我的 AI 幫我做') : '', prevPath: '/api/me/avatar/prev' }
              : undefined
          }
          fileTtl={ttlLabel(me.fileTtlHours)}
          onDone={result => void apply(result)}
        />
      )}
    </>
  );
}
