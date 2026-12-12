// 「程式變更」視窗的檔案區：左側檔案清單、全部展開／收起、單欄／左右對照、多程式庫分頁、紅綠底色與行號
import { useRef, useState } from 'react';
import { L } from '../../../shared/i18n';
import { counts, defaultOpen, meterGreen, patchRows, type Cell, type LineKind } from '../change-patch';
import type { ChangeManifest, ChangeManifestFile } from '../types';
import './change-viewer.css';

const nameOf = (f: ChangeManifestFile) => f.name || f.path || '';
const keyOf = (f: ChangeManifestFile, i: number) => `${f.origin || ''}:${nameOf(f) || i}`;

function Counts({ files }: { files: ChangeManifestFile[] }) {
  const c = counts(files);
  return (
    <>
      <b className="cc-plus">+{c.added}</b>
      {c.showRemoved && (
        <>
          {' '}
          <b className="cc-minus">−{c.removed}</b>
        </>
      )}
    </>
  );
}

function Status({ status }: { status?: string }) {
  return (
    <b className="cc-status" data-status={status}>
      {status}
    </b>
  );
}

function Patch({ file, split }: { file: ChangeManifestFile; split: boolean }) {
  const rows = patchRows(file.lines ?? [], split);
  const cell = (c: (Cell & { type: LineKind }) | null) =>
    c ? (
      <>
        <td className={`change-${c.type} cc-line-number`}>
          {c.number}
          {c.type !== 'context' && (
            <>
              <span className="cc-line-mark" aria-hidden="true">
                {c.type === 'add' ? '+' : '−'}
              </span>
              <span className="sr-only">{c.type === 'add' ? L('新增', 'Added') : L('刪除', 'Removed')}</span>
            </>
          )}
        </td>
        <td className={`change-${c.type}`}>
          <pre data-nt="">{c.text}</pre>
        </td>
      </>
    ) : (
      <>
        <td />
        <td />
      </>
    );
  return (
    <table
      className="change-patch"
      data-split={String(split)}
      tabIndex={0}
      aria-label={split ? L('左右對照', 'Side-by-side diff') : L('單欄差異', 'Unified diff')}
    >
      <caption className="sr-only">
        {split ? L('左右對照', 'Side-by-side diff') : L('單欄差異', 'Unified diff')}
      </caption>
      <colgroup>
        <col className="cc-number" />
        {split ? (
          <>
            <col />
            <col className="cc-number" />
            <col />
          </>
        ) : (
          <>
            <col className="cc-number" />
            <col className="cc-sign" />
            <col />
          </>
        )}
      </colgroup>
      <thead>
        {split ? (
          <tr>
            <th scope="col">{L('行號', 'Line')}</th>
            <th scope="col">{L('修改前', 'Before')}</th>
            <th scope="col">{L('行號', 'Line')}</th>
            <th scope="col">{L('修改後', 'After')}</th>
          </tr>
        ) : (
          <tr>
            <th scope="col">{L('舊行號', 'Old')}</th>
            <th scope="col">{L('新行號', 'New')}</th>
            <th scope="col">
              <span className="sr-only">{L('增刪', 'Change')}</span>
            </th>
            <th scope="col">{L('內容', 'Code')}</th>
          </tr>
        )}
      </thead>
      <tbody>
        {rows.map((r, i) =>
          r.kind === 'hunk' ? (
            <tr key={i}>
              <td colSpan={4}>
                <code data-nt="">{r.text}</code>
              </td>
            </tr>
          ) : r.kind === 'unified' ? (
            <tr key={i} className={`change-${r.type}`}>
              <td>{r.oldNo ?? ''}</td>
              <td>{r.newNo ?? ''}</td>
              <td>{r.sign}</td>
              <td>
                <pre data-nt="">{r.text}</pre>
              </td>
            </tr>
          ) : (
            <tr key={i}>
              {cell(r.left)}
              {cell(r.right)}
            </tr>
          ),
        )}
      </tbody>
    </table>
  );
}

export function ChangeViewer({ manifest }: { manifest: ChangeManifest }) {
  const sources = manifest.repositories ?? [];
  const [active, setActive] = useState(sources[0]?.origin);
  const [query, setQuery] = useState('');
  const [split, setSplit] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const boxes = useRef(new Map<string, HTMLDetailsElement>());
  const all = manifest.files ?? [];
  const metadataOnly = !!manifest.contentExpired || manifest.contentAllowed === false;
  const shown = all
    .map((f, i) => ({ f, key: keyOf(f, i) }))
    .filter(
      ({ f }) =>
        (!active || !f.origin || f.origin === active) &&
        nameOf(f).toLowerCase().includes(query.toLowerCase()),
    );
  const isOpen = (key: string, f: ChangeManifestFile) => open[key] ?? defaultOpen(nameOf(f));
  const setAll = (value: boolean) => setOpen(Object.fromEntries(shown.map(({ key }) => [key, value])));

  return (
    <>
      {sources.length > 0 && (
        <div className="cc-tabs">
          {sources.map((repo, i) => {
            const subset = all.filter(f => f.origin === repo.origin);
            return (
              <button
                key={repo.origin}
                type="button"
                data-origin={repo.origin}
                aria-pressed={repo.origin === active}
                onClick={() => setActive(repo.origin)}
              >
                {i ? L('開源版', 'Open source') : L('平台版', 'Platform')} · {subset.length}
                {L(' 檔 ', ' files ')}
                <Counts files={subset} />
              </button>
            );
          })}
        </div>
      )}
      <section className={`change-layout${metadataOnly ? ' cc-metadata' : ''}`} data-testid="change-viewer">
        <aside>
          <input
            type="search"
            value={query}
            placeholder={L('篩選檔名…', 'Filter files…')}
            aria-label={L('篩選檔名…', 'Filter files…')}
            onChange={e => setQuery(e.target.value)}
          />
          <small className="cc-count">
            {shown.length}
            {L(' 個檔案', ' files')}
          </small>
          <nav>
            {shown.map(({ f, key }) => {
              const parts = nameOf(f).split('/');
              const name = parts.pop();
              const content = (
                <>
                  <Status status={f.status} />
                  <span data-nt="">
                    {name}
                    {parts.length > 0 && <small>{parts.join('/')}</small>}
                  </span>
                  <span>
                    <Counts files={[f]} />{' '}
                    <span className="cc-meter" aria-hidden="true">
                      {Array.from({ length: 5 }, (_, i) => (
                        <i key={i} className={i < meterGreen(f) ? 'positive' : 'negative'} />
                      ))}
                    </span>
                  </span>
                </>
              );
              return metadataOnly ? (
                <div key={key} className="cc-file-row">
                  {content}
                </div>
              ) : (
                <button
                  key={key}
                  type="button"
                  className="cc-file-row"
                  data-testid="change-file-row"
                  onClick={() => {
                    setOpen(o => ({ ...o, [key]: true }));
                    const summary = boxes.current.get(key)?.querySelector('summary');
                    summary?.focus({ preventScroll: true });
                    summary?.scrollIntoView({ block: 'nearest' });
                  }}
                >
                  {content}
                </button>
              );
            })}
          </nav>
        </aside>
        {!metadataOnly && (
          <div className="cc-main">
            <div className="cc-tools">
              <button type="button" onClick={() => setAll(true)}>
                {L('全部展開', 'Expand all')}
              </button>
              <button type="button" onClick={() => setAll(false)}>
                {L('全部收起', 'Collapse all')}
              </button>
              <div className="cc-modes">
                {[
                  [false, L('單欄', 'Unified')],
                  [true, L('左右對照', 'Split')],
                ].map(([value, label]) => (
                  <button
                    key={String(value)}
                    type="button"
                    data-split={String(value)}
                    aria-pressed={split === value}
                    onClick={() => setSplit(value as boolean)}
                  >
                    {label as string}
                  </button>
                ))}
              </div>
            </div>
            <div className="cc-files">
              {shown.map(({ f, key }) => (
                <details
                  key={key}
                  open={isOpen(key, f)}
                  ref={el => void (el ? boxes.current.set(key, el) : boxes.current.delete(key))}
                  onToggle={e => {
                    const next = e.currentTarget.open;
                    setOpen(o => (o[key] === next ? o : { ...o, [key]: next }));
                  }}
                >
                  <summary>
                    <Status status={f.status} />{' '}
                    <code data-nt="">{f.previousName ? `${f.previousName} → ${nameOf(f)}` : nameOf(f)}</code>{' '}
                    <span>
                      <Counts files={[f]} />
                    </span>
                  </summary>
                  {f.lines?.length ? (
                    <Patch file={f} split={split} />
                  ) : (
                    <p>
                      {f.binary
                        ? L('二進位檔，不顯示內容', 'Binary file; no text diff')
                        : L('只有檔名與行數', 'File names and line counts only')}
                    </p>
                  )}
                  {f.truncated && (
                    <p className="cc-warning">
                      {L('差異共 ', 'Diff lines: ')}
                      {f.totalLines ?? '—'}
                      {L(' 行，已保留 ', ' · kept ')}
                      {f.lines?.length || 0}
                      {L(
                        ' 行。要看全文，請在送審電腦上看。',
                        '. View the complete diff on the submitting computer.',
                      )}
                    </p>
                  )}
                </details>
              ))}
            </div>
          </div>
        )}
      </section>
    </>
  );
}
