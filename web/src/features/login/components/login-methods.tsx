import { useState, type KeyboardEvent } from 'react';
import { ApiError } from '../../../shared/api/api';
import type { Health } from '../../../shared/api/types';
import { authLogin } from '../../../shared/auth/session';
import { store } from '../../../shared/auth/store';
import { L, t } from '../../../shared/i18n';
import { useTurnstile } from '../../../shared/auth/use-turnstile';
import { CodeForm, DirectoryForm, PairForm, PasswordForm, type Login } from './login-forms';

const LOGIN_TAB_KEY = 'aigile-switch-login-tab';
const TABS = [
  { key: 'pwd', label: '帳號密碼', id: 'lt-pwd', panel: 'pwd-form' },
  { key: 'pair', label: '配對裝置', id: 'lt-pair', panel: 'pair-form' },
  { key: 'code', label: '登入碼', id: 'lt-code', panel: 'token-form' },
] as const;

const initialTab = () => TABS.find(x => x.key === store.get(LOGIN_TAB_KEY))?.key ?? 'pwd';

interface Props {
  health: Health;
  tokenError: string;
  code: string;
  onRegister: () => void;
}

export function LoginMethods({ health, tokenError, code, onRegister }: Props) {
  // 登入碼出錯或網址帶登入碼：停在登入碼分頁
  const [tab, setTab] = useState(() => (tokenError || code ? 'code' : initialTab()));
  const [more, setMore] = useState(() => tab !== 'pwd');
  const { shown, failed, box, token, mount, reset } = useTurnstile(health.turnstileSiteKey);

  /** 送出一種登入；成功記住分頁，失敗丟回給表單顯示 */
  const login: Login = async (method, body, remember) => {
    const turnstileToken = token.current;
    try {
      await authLogin(method, turnstileToken ? { ...body, turnstileToken } : body);
      if (remember) store.set(LOGIN_TAB_KEY, remember);
    } catch (e) {
      if (turnstileToken) reset();
      if ((e as ApiError).captchaRequired) mount();
      throw e;
    }
  };

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    const current = TABS.findIndex(x => x.id === (e.target as HTMLElement).id);
    if (current < 0) return;
    const n = TABS.length;
    const next = { ArrowRight: (current + 1) % n, ArrowLeft: (current + n - 1) % n, Home: 0, End: n - 1 }[
      e.key
    ];
    if (next === undefined) return;
    e.preventDefault();
    setTab(TABS[next].key);
    document.getElementById(TABS[next].id)?.focus();
  }

  return (
    <div id="login-main" className="login-main">
      {health.directorySignIn && <DirectoryForm login={login} autoJoin={health.directoryAutoJoin} />}
      <div className="login-tabs" role="tablist" aria-label={t('登入方式')} hidden={!more} onKeyDown={onKey}>
        {TABS.map(x => (
          <button
            key={x.key}
            type="button"
            role="tab"
            id={x.id}
            aria-controls={x.panel}
            aria-selected={tab === x.key}
            tabIndex={tab === x.key ? 0 : -1}
            data-testid={`login-tab-${x.key}`}
            onClick={() => setTab(x.key)}
          >
            {t(x.label)}
          </button>
        ))}
      </div>
      <div id="login-ts" className="ts-box" hidden={!shown}>
        <p className="small muted">{t('登入失敗太多次，請先完成下面的人機驗證，再按登入。')}</p>
        <div className="ts-widget" ref={box}>
          {failed}
        </div>
      </div>
      <PasswordForm login={login} hidden={tab !== 'pwd'} />
      {!more && (
        <button
          type="button"
          className="link small login-more"
          id="login-more"
          aria-expanded="false"
          onClick={() => {
            setMore(true);
            requestAnimationFrame(() => document.getElementById(TABS.find(x => x.key === tab)!.id)?.focus());
          }}
        >
          {t('其他登入方式（配對裝置、登入碼）')}
        </button>
      )}
      <PairForm login={login} hidden={tab !== 'pair'} />
      <CodeForm login={login} hidden={tab !== 'code'} initial={code} initialError={tokenError} />
      <p className="lang-switch">
        <button type="button" className="link small" data-lang="zh" lang="zh-Hant">
          中文
        </button>
        <span aria-hidden="true"> · </span>
        <button type="button" className="link small" data-lang="en" lang="en">
          English
        </button>
      </p>
      <p className="join-first">
        {t('第一次使用？')}
        {health.defaultCredentials && (
          <span id="first-admin">
            {t('預設管理員帳號是 admin。密碼請看安裝說明（README）或主機設定的 ADMIN_PASSWORD。其他人：')}
          </span>
        )}
        {health.directoryAutoJoin &&
          L(
            '有公司帳號就用上面的「公司帳號登入」，不用註冊。沒有公司帳號：',
            'With a company account, use “Company sign-in” above; no registration needed. Without one: ',
          )}
        {health.openJoin && (
          <span id="self-join-wrap">
            <button type="button" className="link" id="self-join" onClick={onRegister}>
              {t('自己註冊')}
            </button>
            {t('，或')}
          </span>
        )}
        {t('請管理員傳邀請連結給你。')}
      </p>
    </div>
  );
}
