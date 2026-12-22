// 個人設定 › 公司帳號：本機帳號自行連結公司身分，之後兩種登入都能用
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { L } from '../../../shared/i18n';
import { toast } from '../../../shared/ui/toast';

interface DirectoryIdentity {
  enabled: boolean;
  linked: boolean;
  displayName?: string;
}

const KEY = ['my-directory-identity'] as const;

export function DirectoryLink() {
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: KEY,
    queryFn: () => api<DirectoryIdentity>('/api/me/directory-identity'),
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  if (!data?.enabled) return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setError('');
    setBusy(true);
    try {
      await api('/api/me/directory-identity', {
        method: 'POST',
        body: { username: String(fields.get('username')).trim(), password: fields.get('password') },
      });
      toast(L('已連結公司帳號', 'Company account linked'));
      await qc.invalidateQueries({ queryKey: KEY });
    } catch (e) {
      setError((e as Error).message);
      (form.elements.namedItem('password') as HTMLInputElement).value = '';
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="field" id="directory-link">
      <span className="field-label" id="directory-link-h">
        {L('公司帳號', 'Company account')}
      </span>
      {data.linked ? (
        <div className="ok-box">
          {L('已連結', 'Linked')} · <b>{data.displayName}</b>
        </div>
      ) : (
        <form className="stack" aria-labelledby="directory-link-h" onSubmit={e => void submit(e)}>
          <p className="muted small">
            {L(
              '連結後可以改用公司帳號登入，現有的專案和資料都不變。',
              'Once linked, you can sign in with your company account. Your projects and data stay the same.',
            )}
          </p>
          <label>
            {L('公司登入名稱', 'Company sign-in name')}
            <input name="username" required autoComplete="off" autoCapitalize="none" spellCheck={false} />
          </label>
          <label>
            {L('公司帳號密碼', 'Company password')}
            <input name="password" type="password" required autoComplete="off" />
          </label>
          <p className="error" role="alert">
            {error}
          </p>
          <div>
            <button className="btn primary small" type="submit" disabled={busy}>
              {L('連結公司帳號', 'Link company account')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
