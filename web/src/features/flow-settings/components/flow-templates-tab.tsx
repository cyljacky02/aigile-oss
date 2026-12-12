// 連線範本分頁
import { useState, type FormEvent } from 'react';
import { api } from '../../../shared/api/api';
import { L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { Modal } from '../../../shared/ui/modal';
import { Select } from '../../../shared/ui/select';
import { toast } from '../../../shared/ui/toast';
import { authText, DEF_FIELDS, FIELDS, hostOf, purposeText } from './automation/labels';
import type { ConnKind, FlowTemplate, PayloadBody } from './automation/types';
import './platform-template-table.css';

const scopeText = (scope: FlowTemplate['scope']) =>
  ({ builtin: L('內建', 'Built in'), platform: L('平台', 'Platform'), project: L('本專案', 'This project') })[
    scope
  ];
const URL_KEYED = ['slack', 'discord', 'teams'];

export type TemplateEditing = { template: FlowTemplate | null; isEdit: boolean };

interface Props {
  endpoint: string;
  /** 這一頁能改、能刪的範圍 */
  own: FlowTemplate['scope'];
  templates: FlowTemplate[];
  editing: TemplateEditing | null;
  onEditing: (next: TemplateEditing | null) => void;
  onSaved: () => Promise<unknown>;
}

export function FlowTemplatesTab({ endpoint, own, templates, editing, onEditing, onSaved }: Props) {
  async function remove(tpl: FlowTemplate) {
    const ok = await confirmDialog({
      title: L('刪除範本？', 'Delete template?'),
      message: tpl.name,
      confirmText: L('刪除範本', 'Delete template'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`${endpoint}/${encodeURIComponent(tpl.id)}`, { method: 'DELETE' });
      await onSaved();
    } catch (error) {
      toast((error as Error).message);
    }
  }
  const AUTH = authText();
  const platformAuth: Record<string, string> = {
    none: L('不用驗證', 'None'),
    bearer: L('用金鑰', 'Key'),
    basic: L('帳號＋密碼', 'User + password'),
    header: L('放在自訂標頭', 'In a custom header'),
    hmac: L('簽章驗證（HMAC）', 'Signature (HMAC)'),
  };
  const rows = [...templates].sort((a, b) => Number(a.scope === 'builtin') - Number(b.scope === 'builtin'));
  const platform = own === 'platform';
  const table = (items: FlowTemplate[]) => (
    <table>
      <caption className="sr-only">{L('外部觸發範本', 'External trigger templates')}</caption>
      <thead>
        <tr>
          <th scope="col">{L('範本', 'Template')}</th>
          <th scope="col">{L('驗證方式', 'Authentication')}</th>
          <th scope="col">{L('用在', 'Used by')}</th>
          <th scope="col" className="fa-acts">
            <span className={platform ? undefined : 'sr-only'}>{L('操作', 'Actions')}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {items.map(tpl => {
          const used = tpl.usedBy?.length ?? 0;
          const host = tpl.host || hostOf(tpl.url ?? '');
          const usedId = `fa-tpl-used-${tpl.id}`;
          return (
            <tr key={tpl.id}>
              <td>
                <div className="fa-main">
                  <span className="fa-ic" aria-hidden="true">
                    {tpl.name.slice(0, 1)}
                  </span>
                  <div>
                    <b data-nt="">{tpl.name}</b>{' '}
                    {!platform && (
                      <span className={`pill-tag ${tpl.scope === 'builtin' ? 'grey' : 'blue'}`}>
                        {scopeText(tpl.scope)}
                      </span>
                    )}
                    <div className="muted small">
                      {purposeText(tpl.kind)}
                      {host && ` · ${host}`}
                    </div>
                  </div>
                </div>
              </td>
              <td>
                {URL_KEYED.includes(tpl.id)
                  ? L('網址本身就是金鑰', 'The URL carries the key')
                  : platform
                    ? (platformAuth[tpl.auth] ?? L('建立連線時再選', 'Choose when creating a connection'))
                    : (AUTH[tpl.auth] ?? L('五種都能選', 'Any authentication'))}
              </td>
              <td>
                {used ? (
                  platform ? (
                    <>
                      <div>
                        {L(`${used} 條連線在用`, `${used} ${used === 1 ? 'connection' : 'connections'}`)}
                      </div>
                      <div className="muted small" data-nt="">
                        {tpl.usedBy
                          ?.slice(0, 3)
                          .map(c => c.name)
                          .join('、')}
                        {used > 3 && (
                          <details>
                            <summary>{L('查看全部連線', 'Show all connections')}</summary>
                            {tpl.usedBy?.map(c => (
                              <div key={c.id}>{c.name}</div>
                            ))}
                          </details>
                        )}
                      </div>
                    </>
                  ) : (
                    <details>
                      <summary>{L(`${used} 條連線`, `${used} connections`)}</summary>
                      {tpl.usedBy?.map(c => (
                        <div key={c.id} data-nt="">
                          {c.name}
                        </div>
                      ))}
                    </details>
                  )
                ) : platform ? (
                  L('沒有連線使用', 'No connection uses it')
                ) : (
                  '—'
                )}
              </td>
              <td className="fa-acts">
                {tpl.scope === own ? (
                  <>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => onEditing({ template: tpl, isEdit: true })}
                    >
                      {L('改', 'Edit')}
                    </button>{' '}
                    <button
                      type="button"
                      className="btn small danger-outline"
                      disabled={used > 0}
                      aria-describedby={used ? usedId : undefined}
                      onClick={() => void remove(tpl)}
                    >
                      {t('刪除')}
                    </button>
                    {used > 0 && (
                      <div className="muted small" id={usedId}>
                        {L(
                          `還有 ${used} 條連線在用，先改掉它們才能刪`,
                          `Still used by ${used} connection(s); change them first to delete`,
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => onEditing({ template: tpl, isEdit: false })}
                  >
                    {L('複製', 'Copy')}
                  </button>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
  return (
    <div
      className={`fa-template-table${platform ? ' platform-template-table' : ''}`}
      data-testid="flow-templates-tab"
    >
      {platform ? (
        <>
          <div className="platform-template-heading">
            <div>
              <strong>{L('平台自建', 'Platform templates')}</strong>{' '}
              <span className="muted">
                {L('你們自己建的，可以改、可以刪', 'Built by your team; you can edit and delete them')}
              </span>
            </div>
            <button
              type="button"
              className="btn small primary"
              onClick={() => onEditing({ template: null, isEdit: false })}
            >
              {L('＋ 新增全平台範本', '+ Add platform template')}
            </button>
          </div>
          {rows.some(tpl => tpl.scope !== 'builtin') ? (
            table(rows.filter(tpl => tpl.scope !== 'builtin'))
          ) : (
            <p className="platform-template-empty">
              {L(
                '還沒有自建的全平台範本。內建的可以先「複製」一份再改。',
                'No platform templates yet. You can copy a built-in one and change it.',
              )}
            </p>
          )}
          <div className="platform-template-heading">
            <div>
              <strong>{L('內建', 'Built-in')}</strong>{' '}
              <span className="muted">
                {L(
                  '平台附的，不能改、不能刪，只能複製成自己的',
                  'Shipped with the platform; cannot be edited or deleted, only copied',
                )}
              </span>
            </div>
          </div>
          {table(rows.filter(tpl => tpl.scope === 'builtin'))}
        </>
      ) : (
        table(rows)
      )}
      {editing && (
        <TemplateEditor
          endpoint={endpoint}
          {...editing}
          onClose={() => onEditing(null)}
          onSaved={async () => {
            onEditing(null);
            await onSaved();
          }}
        />
      )}
    </div>
  );
}

type EditorProps = TemplateEditing & {
  endpoint: string;
  onClose: () => void;
  onSaved: () => Promise<unknown>;
};

function TemplateEditor({ endpoint, template, isEdit, onClose, onSaved }: EditorProps) {
  const body: PayloadBody = template?.body ?? { mode: 'fields', fields: DEF_FIELDS };
  const [name, setName] = useState(
    template ? (isEdit ? template.name : template.name + L('（副本）', ' (copy)')) : '',
  );
  const [kind, setKind] = useState<ConnKind>(template?.kind ?? 'notify');
  const [url, setUrl] = useState(template?.url ?? '');
  const [auth, setAuth] = useState<string>(template?.auth ?? 'none');
  const [header, setHeader] = useState(template?.header ?? '');
  const [mode, setMode] = useState<PayloadBody['mode']>(body.mode);
  const [fields, setFields] = useState<string[]>(body.fields ?? DEF_FIELDS);
  const [content, setContent] = useState(body.text ?? '');
  const [allow, setAllow] = useState(!!template?.allowBodyEdit);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const used = template?.usedBy?.length ?? 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    const edit = isEdit ? template : null;
    try {
      await api(edit ? `${endpoint}/${encodeURIComponent(edit.id)}` : endpoint, {
        method: edit ? 'PUT' : 'POST',
        body: {
          name,
          kind,
          url,
          auth,
          header,
          allowBodyEdit: allow,
          body: mode === 'fields' ? { mode, fields } : { mode, text: content },
          ...(edit ? { revision: edit.revision } : {}),
        },
      });
      await onSaved();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  const select = (label: string, value: string, items: Record<string, string>, set: (v: string) => void) => (
    <label>
      {label}
      <Select
        label={label}
        value={value}
        options={Object.entries(items).map(([k, n]) => ({ value: k, label: n, keep: true }))}
        onChange={set}
      />
    </label>
  );
  const title = isEdit ? L('修改範本', 'Edit template') : L('新增範本', 'Add template');

  return (
    <Modal title={title} size="form" onClose={onClose}>
      <form className="stack fa-template-form" onSubmit={e => void submit(e)}>
        <label>
          {L('名稱', 'Name')}
          <input name="name" required maxLength={40} value={name} onChange={e => setName(e.target.value)} />
        </label>
        {select(
          L('用途', 'Purpose'),
          kind,
          { notify: purposeText('notify'), act: purposeText('act'), any: purposeText('any') },
          v => setKind(v as ConnKind),
        )}
        <label>
          {L('網址格式', 'URL pattern')}
          <input
            name="url"
            required
            maxLength={1000}
            spellCheck={false}
            placeholder="https://example.com/job/{name}"
            value={url}
            onChange={e => setUrl(e.target.value)}
          />
        </label>
        <p className="muted small">
          {L(
            '主機固定。用 {名稱} 標出建連線時要填的格子。金鑰或密碼一律在建連線時填。',
            'Use {name} for values entered when creating a connection. Keep the host fixed. Enter credentials only when making the connection.',
          )}
        </p>
        {select(L('驗證方式', 'Authentication'), auth, authText(), setAuth)}
        {auth === 'header' && (
          <label>
            {L('標頭名稱', 'Header name')}
            <input name="header" maxLength={64} value={header} onChange={e => setHeader(e.target.value)} />
          </label>
        )}
        {select(
          L('預設送出內容', 'Default content'),
          mode,
          { fields: L('勾欄位', 'Pick fields'), text: L('一行文字', 'One line of text'), json: 'JSON' },
          v => setMode(v as PayloadBody['mode']),
        )}
        {mode === 'fields' ? (
          <div className="fa-fields">
            {FIELDS.map(k => (
              <label key={k} className="chk">
                <input
                  type="checkbox"
                  checked={fields.includes(k)}
                  onChange={e =>
                    setFields(FIELDS.filter(x => (x === k ? e.target.checked : fields.includes(x))))
                  }
                />{' '}
                {`{{${k}}}`}
              </label>
            ))}
          </div>
        ) : (
          <label>
            {L('內容', 'Content')}
            <textarea
              name="content"
              rows={3}
              spellCheck={false}
              value={content}
              onChange={e => setContent(e.target.value)}
            />
          </label>
        )}
        <label className="chk">
          <input type="checkbox" checked={allow} onChange={e => setAllow(e.target.checked)} />{' '}
          {L('建連線的人可以改送出內容', 'Allow editing the outgoing content')}
        </label>
        {isEdit && used > 0 && (
          <p className="fa-warn">
            {L(
              `有 ${used} 條連線使用這個範本。現有連線會保留原設定，直到負責人測試並換版。`,
              'Existing connections keep their settings until their owner tests and upgrades.',
            )}
          </p>
        )}
        <p className="error" role="alert">
          {error}
        </p>
        <div className="row">
          <button type="button" className="btn" onClick={onClose}>
            {t('取消')}
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            {L('存範本', 'Save template')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
