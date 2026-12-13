import { useMutation, useQuery } from '@tanstack/react-query';
import { keys } from '../../../shared/api/keys';
import type { SharingPreview } from './external-sharing';
import { useState } from 'react';
import { api } from '../../../shared/api/api';
import { useProjects } from '../../../shared/api/queries';
import { t } from '../../../shared/i18n';
import { projectDisplayName } from '../../../shared/permissions/projects';
import { useMyAis } from '../queries';
import { Workspace } from './external-agent';

export function ChatGPTConsent({ owner }: { owner: string }) {
  const { items, loaded, error } = useMyAis();
  const projects = useProjects();
  const agents = items.filter(a => a.external && a.status !== 'disabled');
  const [agent, setAgent] = useState('');
  const ai = agents.find(a => a.participantId === agent) ?? agents[0];
  const sharing = useQuery({
    queryKey: [...keys.myAis(), 'consent', ai?.participantId],
    queryFn: () =>
      api<SharingPreview>(`/api/my-ais/${encodeURIComponent(ai!.participantId)}/external-sharing`),
    enabled: !!ai,
    gcTime: 0,
    staleTime: 0,
  });
  // The connection serves every delegated project whose data may be shared; the choice is only its default.
  const choices = sharing.error
    ? []
    : (projects.data?.items.filter(p => !p.archived && sharing.data?.effective[p.id]?.length) ?? []);
  const [selection, setSelection] = useState('');
  const project = choices.find(p => p.id === selection)?.id ?? choices[0]?.id;
  const propose = new URLSearchParams(location.search).get('scope')?.split(' ').includes('cards.write');
  const consent = useMutation({
    mutationFn: (decision: 'allow' | 'deny') =>
      api<{ redirect: string }>('/api/chatgpt/consent', {
        method: 'POST',
        body: { decision, query: location.search, aiId: ai?.participantId, project },
      }),
    onSuccess: result => location.replace(result.redirect),
  });
  return (
    <main className="stack chatgpt-consent">
      <h1>{t('連接 ChatGPT')}</h1>
      <div>
        {t('所屬人類')}：{owner} · <Workspace id={ai?.workspaceId} />
      </div>
      <p>
        {t(
          '這個連接會服務下列祕書委託且允許分享的專案：ChatGPT 可讀取其中可分享的卡片、成員、流程與群組訊息，並依各專案的委託與你的權限操作。',
        )}
      </p>
      <p>
        {t(
          '之後加入委託且允許分享的專案也會由這個連接服務。移出委託、封存，或你或祕書已離開的專案會停止服務，須重新授權才會恢復。跨專案總覽只給你看；轉發到群組或卡片前會重查每位收件人的權限。',
        )}
      </p>
      <p>
        {t(
          '授權有效 30 天，可自動更新存取憑證。重新授權會取代舊連接。解除連接後，不保證收回外部服務已留存的資料。',
        )}
      </p>
      {propose && (
        <p>
          {t('祕書也能保存你確認過的長期管理規則。規則不授予權限，可在「我的 AI」查看、修改、暫停或刪除。')}
        </p>
      )}
      <p>
        {t('寫入：未驗證')} · {t('背景追蹤：未驗證')}
      </p>
      {propose && (
        <p>
          {t(
            '祕書可在權限內建卡、修改自己的卡及發表專案群組留言。留言不是私訊；改別人的卡須經你在 Aigile 核准。',
          )}
        </p>
      )}
      {propose && (
        <p>
          {t(
            '祕書可提議派工給專案成員：有派工權時須經你在 Aigile 核准，否則由成員在 Aigile 採用建議，並會回傳對方是否已接單。',
          )}
        </p>
      )}
      {propose && (
        <p>
          {t(
            '只有符合你在「我的 AI」確認的持續授權（專案、工作及對象）的新工作，祕書才可不逐次請示即派工或排定派工。撤銷或失效的授權會停止尚未執行的派工，恢復權限後也不會重啟。',
          )}
        </p>
      )}
      {propose && (
        <p>
          {t(
            '另允許 ChatGPT 依祕書權限提出專案變更。需要本人核准的變更，只有你在 Aigile 確認後才會執行，並回傳專案識別、變更內容、核准結果，以及新卡號或新 AI 成員的識別。',
          )}
        </p>
      )}
      {loaded && !ai && <a href="/my-ai">{t('請先在「我的 AI」建立或啟用外部代理。')}</a>}
      {ai && (
        <>
          <label>
            {t('外部代理')}
            <select
              value={ai.participantId}
              onChange={e => {
                setAgent(e.target.value);
                setSelection('');
              }}
            >
              {agents.map(a => (
                <option key={a.participantId} value={a.participantId}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          {choices.length > 0 && (
            <div data-testid="consent-projects">
              {t('服務的專案')}：
              <ul>
                {choices.map(p => (
                  <li key={p.id}>{projectDisplayName(p.id, p.name)}</li>
                ))}
              </ul>
            </div>
          )}
          <label>
            {t('未指定專案時使用')}
            <select value={project ?? ''} onChange={e => setSelection(e.target.value)}>
              {choices.map(p => (
                <option key={p.id} value={p.id}>
                  {projectDisplayName(p.id, p.name)}
                </option>
              ))}
            </select>
          </label>
          {sharing.data && projects.data && !project && <p role="status">{t('沒有可服務的專案')}</p>}
        </>
      )}
      {(error || projects.error || sharing.error || consent.error) && (
        <p role="alert">{t('無法授權，請確認代理、專案和連接設定。')}</p>
      )}
      <div className="row">
        <button className="btn" disabled={consent.isPending} onClick={() => consent.mutate('deny')}>
          {t('取消')}
        </button>
        <button
          className="btn primary"
          disabled={consent.isPending || sharing.isFetching || !!projects.error || !!error || !project}
          onClick={() => consent.mutate('allow')}
        >
          {t('同意並連接')}
        </button>
      </div>
    </main>
  );
}
