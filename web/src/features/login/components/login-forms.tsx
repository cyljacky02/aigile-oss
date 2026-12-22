import { useRef, useState, type FormEvent } from 'react';
import { setToken } from '../../../shared/auth/session';
import { L, t } from '../../../shared/i18n';
import { PasswordInput } from './password-input';

export type Login = (method: string, body: Record<string, unknown>, remember?: string) => Promise<void>;

/** 送出中停用按鈕、錯誤顯示在表單下 */
function useSubmit(initial = '') {
  const [error, setError] = useState(initial);
  const [busy, setBusy] = useState(false);
  async function run(action: () => Promise<void>) {
    setError('');
    setBusy(true);
    try {
      await action();
      return true;
    } catch (e) {
      setToken(null);
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { error, setError, busy, run };
}
const field = (form: HTMLFormElement, name: string) => String(new FormData(form).get(name) ?? '');

export function DirectoryForm({ login, autoJoin = false }: { login: Login; autoJoin?: boolean }) {
  const form = useSubmit();
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const el = e.currentTarget;
    const body = { username: field(el, 'username').trim(), password: field(el, 'password') };
    await form.run(() => login('directory', body));
    (el.elements.namedItem('password') as HTMLInputElement).value = '';
  }
  return (
    <details id="directory-signin" open={autoJoin}>
      <summary>{t('公司帳號登入')}</summary>
      <form id="directory-form" className="stack" onSubmit={submit}>
        {autoJoin && (
          <p className="muted small">
            {L(
              '第一次登入會自動建立你的平台帳號，不用邀請連結。',
              'Your account is created automatically the first time you sign in. No invite needed.',
            )}
          </p>
        )}
        <label>
          {t('公司帳號')}
          <input name="username" autoComplete="username" required />
        </label>
        <label>
          {t('公司帳號密碼')}
          <input type="password" name="password" autoComplete="current-password" required />
        </label>
        <p className="error" role="alert">
          {form.error}
        </p>
        <button className="btn primary" type="submit" disabled={form.busy}>
          {t('使用公司帳號登入')}
        </button>
      </form>
    </details>
  );
}

export function PasswordForm({ login, hidden }: { login: Login; hidden: boolean }) {
  const form = useSubmit();
  const password = useRef<HTMLInputElement>(null);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const el = e.currentTarget;
    const body = { username: field(el, 'username').trim(), password: field(el, 'password') };
    if (!(await form.run(() => login('password', body, 'pwd')))) password.current?.select();
  }
  return (
    <form
      id="pwd-form"
      className="join-pane pwd-pane"
      role="tabpanel"
      aria-labelledby="lt-pwd"
      hidden={hidden}
      data-testid="login-password-form"
      onSubmit={submit}
    >
      <label>
        {t('帳號')}
        <input
          name="username"
          required
          maxLength={30}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          data-testid="login-username"
        />
      </label>
      <label>
        {t('密碼')}
        <PasswordInput
          inputRef={password}
          name="password"
          required
          maxLength={128}
          autoComplete="current-password"
          data-testid="login-password"
        />
      </label>
      <p id="pwd-error" className="error" role="alert" data-testid="login-password-error">
        {form.error}
      </p>
      <button className="btn primary" type="submit" disabled={form.busy} data-testid="login-password-submit">
        {t('登入')}
      </button>
    </form>
  );
}

export function PairForm({ login, hidden }: { login: Login; hidden: boolean }) {
  const form = useSubmit();
  const [code, setCode] = useState('');
  function send(value: string) {
    if (value.length !== 8) return form.setError(t('請輸入 8 位數字'));
    form.run(() => login('pair', { code: value }, 'pair'));
  }
  function change(raw: string) {
    const value = raw.replace(/\D/g, '').slice(0, 8);
    setCode(value);
    if (value.length === 8 && value !== code) send(value); // 打到 8 碼自動送出
  }
  return (
    <form
      id="pair-form"
      className="join-pane pair-pane"
      role="tabpanel"
      aria-labelledby="lt-pair"
      hidden={hidden}
      onSubmit={e => {
        e.preventDefault();
        send(code);
      }}
    >
      <p className="muted small">
        {t('在已登入的裝置點右上頭像 ▸「我的裝置」▸「＋配對新裝置」，把 8 位數字輸入這裡。')}
      </p>
      <label>
        {t('8 位數字')}
        <input
          name="code"
          className="pair-input"
          required
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={9}
          placeholder="00000000"
          spellCheck={false}
          value={code}
          disabled={form.busy}
          data-testid="login-pair-code"
          onChange={e => change(e.target.value)}
        />
      </label>
      <div role="status" aria-live="polite" className="muted small">
        {form.busy ? (
          <>
            <progress aria-label={t('正在驗證配對碼')} /> <span>{t('正在驗證配對碼…')}</span>
          </>
        ) : null}
      </div>
      <p id="pair-error" className="error" role="alert">
        {form.error}
      </p>
      <button className="btn primary" type="submit" disabled={form.busy}>
        {form.busy ? t('正在驗證配對碼…') : t('配對並登入')}
      </button>
    </form>
  );
}

interface CodeProps {
  login: Login;
  hidden: boolean;
  initial: string;
  initialError: string;
}
export function CodeForm({ login, hidden, initial, initialError }: CodeProps) {
  const form = useSubmit(initialError);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const code = field(e.currentTarget, 'token').trim();
    await form.run(() => login('code', { code }, 'code'));
  }
  return (
    <form
      id="token-form"
      className="join-pane"
      role="tabpanel"
      aria-labelledby="lt-code"
      hidden={hidden}
      onSubmit={submit}
    >
      <label>
        {t('登入碼')}
        <input
          name="token"
          required
          autoComplete="off"
          spellCheck={false}
          defaultValue={initial}
          placeholder={t('貼上登入碼')}
          data-testid="login-code"
        />
      </label>
      <p id="token-error" className="error" role="alert" data-testid="login-code-error">
        {form.error}
      </p>
      <button className="btn primary" type="submit" disabled={form.busy} data-testid="login-code-submit">
        {t('登入')}
      </button>
      <p className="muted small">
        {t('在已登入的裝置：頭像 ▸ API 資訊與登入碼 ▸ 複製。登入碼像密碼一樣，不要給別人。')}
      </p>
    </form>
  );
}
