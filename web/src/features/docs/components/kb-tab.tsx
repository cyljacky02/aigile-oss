import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { formatDateTime, L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { Modal } from '../../../shared/ui/modal';
import { toast } from '../../../shared/ui/toast';
import type { DocItem, KbPageDetail, KbPageSummary, KbPagesRes, KbSearchRes } from '../types';
import { UploadDocsModal } from './upload-docs-modal';
import { useDocList } from '../use-doc-list';
import { LoadError } from './load-error';
import { LoadMore } from './load-more';
import { useFileDrop } from '../../../shared/ui/file-drop';
import { downloadAttachment } from '../../../shared/attachments/download';

function isKbOut(p: { status?: string; staleNote?: string }): boolean {
  return p.status === 'stale' && /^來源已移出知識庫：/.test(p.staleNote || '');
}

function translateStaleNote(note?: string): string {
  if (!note) return '';
  const mNew = /^(.+) 換了新版（(.+) 上傳）$/.exec(note);
  if (mNew) {
    return L(note, `${mNew[1]} was replaced with a new version (uploaded by ${mNew[2]})`);
  }
  const mOut = /^來源已移出知識庫：(.+)（(.+)）$/.exec(note);
  if (mOut) {
    return L(note, `Source removed from knowledge base: ${mOut[1]} (${mOut[2]})`);
  }
  return note;
}

function KbPageHeader({ p }: { p: KbPageSummary }) {
  return (
    <span className="kb-row-head">
      <b>{p.title}</b>
      {p.status === 'stale' && (
        <>
          {' '}
          <span className={`kb-pill ${isKbOut(p) ? 'grey' : 'yellow'}`}>
            {isKbOut(p) ? L('來源已移出', 'Source removed') : L('可能過時', 'May be outdated')}
          </span>
        </>
      )}
    </span>
  );
}

export function KbTab({
  projectId,
  projectName,
  onGoDocs,
  onOpenCard,
  onGoKbSettings,
}: {
  projectId: string;
  projectName: string;
  onGoDocs: () => void;
  onOpenCard: (cardId: string) => void;
  onGoKbSettings?: () => void;
}) {
  const qc = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const base = `/api/projects/${encodeURIComponent(projectId)}/kb`;

  const [queryText, setQueryText] = useState('');
  const [searchRes, setSearchRes] = useState<KbSearchRes | null>(null);
  const [activePageId, setActivePageId] = useState<string | null>(null);
  const [readTarget, setReadTarget] = useState<{ docId: string; idx: number; from?: string } | null>(null);
  const [uploadFiles, setUploadFiles] = useState<File[] | null>(null);
  const [moreDocId, setMoreDocId] = useState<string | null>(null);
  const dropZone = useFileDrop();

  const q = useQuery({
    queryKey: ['files', 'kb', projectId],
    queryFn: async () => {
      const [pages, settings] = await Promise.all([
        api<KbPagesRes>(`${base}/pages`),
        api<{ aiId: string; candidates: { participantId: string; name: string }[] }>(`${base}/settings`),
      ]);
      return { pages, settings };
    },
  });
  // 文件清單另外載入：慢或失敗只影響那一塊
  const docsQ = useDocList(['files', 'kb', projectId, 'docs'], projectId, { kb: '1' });

  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ['files', 'kb', projectId] }),
      qc.invalidateQueries({ queryKey: ['files', 'docs', projectId] }),
    ]);

  if (readTarget) {
    return (
      <KbChunkView
        projectId={projectId}
        docId={readTarget.docId}
        idx={readTarget.idx}
        fromTitle={readTarget.from}
        searchQuery={readTarget.from ? undefined : searchRes?.q}
        onNavigate={idx => setReadTarget(prev => (prev ? { ...prev, idx } : null))}
        onBack={() => setReadTarget(null)}
      />
    );
  }

  if (activePageId) {
    return (
      <KbPageView
        projectId={projectId}
        pageId={activePageId}
        onBack={() => {
          setActivePageId(null);
          void refresh();
        }}
        onReadSource={(docId, from) => setReadTarget({ docId, idx: 0, from })}
        onOpenCard={onOpenCard}
      />
    );
  }

  if (!q.data) {
    if (q.error) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
    return <p className="muted">{t('載入中…')}</p>;
  }

  const { pages: idx, settings } = q.data;
  const kd = docsQ.list;
  const aiName = settings.candidates.find(c => c.participantId === settings.aiId)?.name;
  const kdocs = kd?.items ?? [];
  const mgr = !!(kd?.canManageKb && kd.canWrite);
  const canUpload = mgr && !!kd?.enabled;
  const empty = !!kd && !kd.total && !idx.items.length;
  const drop = dropZone.bind(files => setUploadFiles(files), t('放開就上傳到知識庫'), canUpload);
  const retryDocs = () => void (docsQ.hasNextPage ? docsQ.fetchNextPage() : docsQ.refetch());

  async function runSearch(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = queryText.trim();
    if (!trimmed) {
      setSearchRes(null);
      return;
    }
    if (trimmed.length < 2) {
      toast(L('至少打 2 個字', 'Enter at least 2 characters'));
      return;
    }
    try {
      const r = await api<Omit<KbSearchRes, 'q'>>(
        `${base}/search?q=${encodeURIComponent(trimmed)}&limit=100`,
      );
      setSearchRes({ q: trimmed, ...r });
    } catch (err) {
      setSearchRes({ q: trimmed, items: [], total: 0, error: (err as Error).message });
    }
  }

  async function reindex(docId: string) {
    try {
      await api(`${base}/reindex`, { method: 'POST', body: { docId } });
      toast(L('開始補建索引', 'Reindexing started'));
      await refresh();
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function curate(docId: string) {
    try {
      const r = await api<{ ai?: { name?: string }; cards?: string[] }>(`${base}/organize`, {
        method: 'POST',
        body: { docIds: [docId] },
      });
      toast(L(`已排進整理（${(r.cards ?? []).join('、')}）`, 'Queued for curation'));
      await refresh();
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function stopOrRemove(x: DocItem, act: 'stop' | 'remove') {
    setMoreDocId(null);
    if (act === 'remove') {
      const ok = await confirmDialog({
        title: L('移出知識庫？', 'Remove from knowledge base?'),
        confirmText: L('移出', 'Remove'),
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`${base}/docs`, { method: 'POST', body: { action: 'remove', docIds: [x.docId] } });
        await refresh();
        toast(L('已移出知識庫', 'Removed from KB'));
      } catch (err) {
        toast((err as Error).message);
      }
      return;
    }
    const ok = await confirmDialog({
      title: L('改成不整理？', 'Stop automatic curation?'),
      confirmText: L('改成不整理', 'Stop curation'),
      message: L(
        `「${x.name}」已寫好的知識頁會留著，但之後原文換新版也不會自動更新。`,
        `Existing KB pages for "${x.name}" remain, but future updates won't auto-curate.`,
      ),
    });
    if (!ok) return;
    try {
      await api(`${base}/docs`, { method: 'POST', body: { action: 'stop', docIds: [x.docId] } });
      await refresh();
      toast(L('已改成不整理，知識頁保留。', 'Curation stopped; pages kept.'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  const topics = idx.items.filter(p => p.kind === 'topic');
  const srcs = idx.items.filter(p => p.kind !== 'topic');

  return (
    <div id="files-list" {...drop} className={`stack ${drop.className}`}>
      <div className="warn-box">
        {t('⚠ 請勿上傳客戶個資。上傳的文件會抽出文字，專案成員和 AI 都搜得到。')}
      </div>

      <input
        id="kb-input"
        ref={inputRef}
        type="file"
        multiple
        accept=".pdf,.docx,.xlsx,.pptx,.md,.txt,.png,.jpg,.jpeg"
        hidden
        onChange={e => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          if (files.length) setUploadFiles(files);
        }}
      />

      <form id="kb-form" className="kb-search" role="search" onSubmit={e => void runSearch(e)}>
        <input
          id="kb-q"
          type="search"
          maxLength={100}
          placeholder={t('搜尋知識頁和知識庫文件原文，例如：年假、WFH、住宿')}
          aria-label={t('搜尋知識頁和知識庫文件原文')}
          value={queryText}
          onChange={e => {
            setQueryText(e.target.value);
            if (!e.target.value) setSearchRes(null);
          }}
        />
        <button className="btn primary" type="submit">
          {L('搜尋', 'Search')}
        </button>
        {!empty && canUpload && (
          <button
            className="btn kb-up-btn"
            type="button"
            data-kb-up=""
            onClick={() => inputRef.current?.click()}
          >
            {t('上傳到知識庫')}
          </button>
        )}
      </form>

      {q.error && <LoadError error={q.error} onRetry={() => void q.refetch()} />}

      <div id="kb-results" aria-live="polite">
        {searchRes ? (
          searchRes.error ? (
            <p className="error">{searchRes.error}</p>
          ) : (
            <div className="stack">
              {(searchRes.pages?.length ?? 0) > 0 && (
                <>
                  <h3 className="kb-h">
                    {L('知識頁', 'KB pages')}{' '}
                    <span className="muted small">{searchRes.pageTotal ?? searchRes.pages!.length}</span>
                  </h3>
                  <div className="kb-list">
                    {searchRes.pages!.map(p => (
                      <button
                        key={p.pageId}
                        type="button"
                        className="kb-row"
                        onClick={() => setActivePageId(p.pageId)}
                      >
                        <span className="kb-row-main">
                          <span className="kb-row-head">
                            <b>{p.title}</b>
                          </span>
                          <span className="kb-snip">
                            <HighlightText text={p.snippet || p.summary || ''} query={searchRes.q} />
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}
              {searchRes.items.length > 0 && (
                <>
                  <h3 className="kb-h">
                    {L('文件原文', 'Source excerpts')} <span className="muted small">{searchRes.total}</span>
                  </h3>
                  <div className="kb-list">
                    {searchRes.items.map((x, idx2) => (
                      <button
                        key={idx2}
                        type="button"
                        className="kb-row"
                        onClick={() => setReadTarget({ docId: x.docId, idx: x.idx })}
                      >
                        <span className="kb-row-main">
                          <span className="kb-row-head">
                            <b>{x.docName}</b>{' '}
                            <span className="kb-sec">
                              › {x.section ? `${x.section} · ` : ''}#{x.idx + 1}
                            </span>
                          </span>
                          <span className="kb-snip">
                            <HighlightText text={x.snippet} query={searchRes.q} />
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}
              {!searchRes.pages?.length && !searchRes.items.length && (
                <p className="muted kb-none">
                  {L(`找不到「${searchRes.q}」。`, `No results for "${searchRes.q}".`)}
                </p>
              )}
            </div>
          )
        ) : empty ? (
          <div className="kb-empty">
            <div className="kb-empty-ic" aria-hidden="true">
              <svg
                className="ui-ico"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11" />
              </svg>
            </div>
            <b>{t('知識庫還是空的')}</b>
            <p>
              {t(
                '把想讓 AI 讀懂的文件放進來，例如規章、手冊、流程。放進來的會抽字、整理成知識頁，大家和 AI 都搜得到；一般專案文件不會。',
              )}
            </p>
            {mgr && (
              <span className="kb-empty-btns">
                {canUpload && (
                  <button
                    type="button"
                    className="btn small primary"
                    onClick={() => inputRef.current?.click()}
                  >
                    {t('上傳到知識庫')}
                  </button>
                )}
                <button type="button" className="btn small" onClick={onGoDocs}>
                  {t('從專案文件挑')}
                </button>
              </span>
            )}
            {!mgr && <p>{t('請專案負責人把文件放進來。')}</p>}
            <a className="small" href="/help/6">
              {t('第一次用？看教學：知識庫怎麼設定 ›')}
            </a>
          </div>
        ) : (
          <div className="stack">
            {!kd && (
              <>
                <h3 className="kb-h">{L('知識庫文件', 'KB documents')}</h3>
                {docsQ.error ? (
                  <LoadError error={docsQ.error} onRetry={retryDocs} />
                ) : (
                  <p className="muted small" data-kb-docs-loading="">
                    {t('載入中…')}
                  </p>
                )}
              </>
            )}
            {kd && kdocs.length > 0 && (
              <>
                <h3 className="kb-h">{L(`知識庫文件（${kd.total} 份）`, `KB documents (${kd.total})`)}</h3>
                <p className="muted small kb-docs-note">
                  {L(
                    '這些文件也在「專案文件」裡，只存一份、不會自動刪除。移出知識庫不會刪檔，只是 AI 不再整理、搜尋它。',
                    'These files are also in Project Docs—stored once and never auto-deleted. Removing from KB only stops AI curation and search.',
                  )}
                </p>
                <div className="kb-docs">
                  {kdocs.map(x => {
                    const k = x.kb!;
                    return (
                      <div key={x.docId} className="kb-doc-row">
                        <b className="file-name">{x.name}</b>
                        <span className="kb-badges">
                          <span className="kb-pill grey">
                            {k.status === 'secret'
                              ? L('含密碼或金鑰，不抽字也不整理', 'Contains secret, not indexed')
                              : k.status === 'failed'
                                ? L('抽字失敗', 'Extract failed')
                                : k.status === 'none'
                                  ? L(
                                      '這份 PDF 抽不到字，要讓 AI 整理才搜得到',
                                      'No text extracted; needs AI curation',
                                    )
                                  : k.org === 'done'
                                    ? L(`已整理 · ${k.pages || 1} 頁`, `Curated · ${k.pages || 1}p`)
                                    : k.org === 'todo'
                                      ? L('整理中', 'Curating')
                                      : k.org === 'off'
                                        ? L('只搜原文，不整理', 'Searchable only, not curated')
                                        : aiName
                                          ? L('只能搜原文', 'Searchable')
                                          : L(
                                              '只能搜原文 · 還沒指定整理 AI',
                                              'Searchable only · No curation AI',
                                            )}
                          </span>
                          {mgr && (k.status === 'failed' || k.status === 'none') && (
                            <button type="button" className="btn small" onClick={() => void reindex(x.docId)}>
                              {L('重試', 'Retry')}
                            </button>
                          )}
                          {mgr && k.org === 'off' && (
                            <button type="button" className="btn small" onClick={() => void curate(x.docId)}>
                              {L('請 AI 整理', 'Curate')}
                            </button>
                          )}
                          {mgr && !aiName && onGoKbSettings && (
                            <button type="button" className="btn small" onClick={onGoKbSettings}>
                              {L('指定整理 AI', 'Choose curation AI')}
                            </button>
                          )}
                        </span>
                        {mgr && ['done', 'stale'].includes(k.org || '') && (
                          <span className="pm-more-wrap">
                            <button
                              type="button"
                              className="btn icon pm-more"
                              data-kb-more=""
                              aria-expanded={moreDocId === x.docId}
                              onClick={() => setMoreDocId(c => (c === x.docId ? null : x.docId))}
                            >
                              ⋯
                            </button>
                            {moreDocId === x.docId && (
                              <div className="pm-more-menu" role="menu">
                                <button
                                  type="button"
                                  role="menuitem"
                                  data-kb-act="stop"
                                  onClick={() => void stopOrRemove(x, 'stop')}
                                >
                                  {L('改成不整理', 'Stop curation')}
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  data-kb-act="remove"
                                  onClick={() => void stopOrRemove(x, 'remove')}
                                >
                                  {L('移出知識庫', 'Remove from KB')}
                                </button>
                              </div>
                            )}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
                {docsQ.error && <LoadError error={docsQ.error} onRetry={retryDocs} />}
                {docsQ.hasNextPage && (
                  <LoadMore
                    shown={kdocs.length}
                    total={kd.total}
                    busy={docsQ.isFetchingNextPage}
                    onMore={() => void docsQ.fetchNextPage()}
                  />
                )}
              </>
            )}

            {topics.length > 0 && (
              <>
                <h3 className="kb-h">{L('主題頁', 'Topic pages')}</h3>
                <div className="kb-list">
                  {topics.map(p => (
                    <button
                      key={p.pageId}
                      type="button"
                      className="kb-row"
                      data-kb-page={p.pageId}
                      onClick={() => setActivePageId(p.pageId)}
                    >
                      <span className="kb-row-main">
                        <KbPageHeader p={p} />
                        <span className="kb-snip">{p.summary || ''}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </>
            )}

            {srcs.length > 0 && (
              <>
                <h3 className="kb-h">{L('文件摘要頁', 'Document summaries')}</h3>
                <div className="kb-list">
                  {srcs.map(p => (
                    <button
                      key={p.pageId}
                      type="button"
                      className="kb-row"
                      data-kb-page={p.pageId}
                      onClick={() => setActivePageId(p.pageId)}
                    >
                      <span className="kb-row-main">
                        <KbPageHeader p={p} />
                        <span className="kb-snip">{p.summary || ''}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </>
            )}

            {idx.todo.length > 0 && (
              <p className="muted small">
                {L(`整理中：${idx.todo.length} 份文件`, `Curating: ${idx.todo.length}`)}{' '}
                {idx.todo
                  .map(t2 => t2.cardId)
                  .filter((x): x is string => !!x)
                  .map(cid => (
                    <button key={cid} type="button" className="link small" onClick={() => onOpenCard(cid)}>
                      {cid}
                    </button>
                  ))}
              </p>
            )}
          </div>
        )}
      </div>

      {uploadFiles && kd && (
        <UploadDocsModal
          projectId={projectId}
          projectName={projectName}
          folderPathLabel={L('最上層', 'Root')}
          folderId={null}
          kb
          maxFileBytes={kd.maxFileBytes}
          files={uploadFiles}
          onClose={() => setUploadFiles(null)}
          onUploaded={() => void refresh()}
        />
      )}
    </div>
  );
}

function KbPageView({
  projectId,
  pageId,
  onBack,
  onReadSource,
  onOpenCard,
}: {
  projectId: string;
  pageId: string;
  onBack: () => void;
  onReadSource: (docId: string, fromTitle: string) => void;
  onOpenCard: (cardId: string) => void;
}) {
  const qc = useQueryClient();
  const base = `/api/projects/${encodeURIComponent(projectId)}/kb/pages/${encodeURIComponent(pageId)}`;
  const [returnOpen, setReturnOpen] = useState(false);

  const q = useQuery({
    queryKey: ['files', 'kb-page', projectId, pageId],
    queryFn: () => api<KbPageDetail>(base),
  });

  if (q.isLoading) return <p className="muted">{t('載入中…')}</p>;
  if (q.error) return <p className="error">{(q.error as Error).message}</p>;

  const p = q.data!;

  async function refreshPage() {
    try {
      const r = await api<{ cardId: string; reused?: boolean }>(`${base}/refresh`, {
        method: 'POST',
        body: {},
      });
      toast(L(`開了更新卡 ${r.cardId}`, `Opened update card ${r.cardId}`));
      await qc.invalidateQueries({ queryKey: ['files', 'kb-page', projectId, pageId] });
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function deletePage() {
    const ok = await confirmDialog({
      title: L('刪除知識頁？', 'Delete KB page?'),
      confirmText: L('刪除這一頁', 'Delete page'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(base, { method: 'DELETE' });
      toast(L('已刪除知識頁', 'KB page deleted'));
      onBack();
    } catch (err) {
      toast((err as Error).message);
    }
  }

  const outMatch =
    p.status === 'stale' && isKbOut(p) && !p.sources.some(s => s.exists && s.inKb)
      ? /^來源已移出知識庫：(.+)（(.+)）$/.exec(p.staleNote || '')
      : null;

  return (
    <div id="files-list" className="stack">
      <button type="button" className="link kb-back" data-kb-back="" onClick={onBack}>
        ‹ {L('回知識庫', 'Back to KB')}
      </button>
      <div className="kb-read-head">
        <h3>{p.title}</h3>
        <span className="muted small">
          {p.kind === 'topic' ? L('主題頁', 'Topic page') : L('文件摘要頁', 'Document summary')}
        </span>
        {p.canManage && !outMatch && (
          <span className="kb-page-acts">
            <button type="button" className="btn small" data-kb-return="" onClick={() => setReturnOpen(true)}>
              {L('退回', 'Return')}
            </button>
            <button type="button" className="btn small danger-outline" onClick={() => void deletePage()}>
              {t('刪除')}
            </button>
          </span>
        )}
      </div>

      {outMatch ? (
        <div className="kb-stale kb-out">
          <span>
            ⚠{' '}
            {L(
              `來源已移出知識庫：${outMatch[1]}（${outMatch[2]}${p.staleAt ? ` · ${formatDateTime(p.staleAt)}` : ''}）。這頁不會再更新。`,
              `Source removed from knowledge base: ${outMatch[1]} (${outMatch[2]}${p.staleAt ? ` · ${formatDateTime(p.staleAt)}` : ''}). This page won't be updated.`,
            )}
          </span>
          {p.canManage && (
            <button type="button" className="btn small danger-outline" onClick={() => void deletePage()}>
              {L('刪除這頁', 'Delete this page')}
            </button>
          )}
        </div>
      ) : (
        p.status === 'stale' && (
          <div className="kb-stale">
            <span>
              <b>⚠ {L('內容可能過時。', 'Content may be outdated.')}</b> {translateStaleNote(p.staleNote)}
            </span>
            {p.updateCard ? (
              <button type="button" className="link small" onClick={() => onOpenCard(p.updateCard!)}>
                {p.updateCard}
              </button>
            ) : (
              p.canManage && (
                <button type="button" className="btn small primary" onClick={() => void refreshPage()}>
                  {L('請 AI 更新', 'Request AI update')}
                </button>
              )
            )}
          </div>
        )
      )}

      <div className="kb-meta">
        <span className="kb-pill grey">
          {L('AI 整理，以原始文件為準', 'AI-curated; source docs take precedence')}
        </span>
        <span>
          {L('整理：', 'Curated by: ')}
          {p.author?.name || '?'}
        </span>{' '}
        <span>
          {L('來源：', 'Sources: ')}
          {p.sources.map((s, idx) => (
            <span key={s.docId}>
              {idx > 0 ? '、' : ''}
              {s.exists ? (
                <button
                  type="button"
                  className="link small"
                  data-kb-src={s.docId}
                  onClick={() => onReadSource(s.docId, p.title)}
                >
                  {s.name}
                </button>
              ) : (
                <s>{s.name}</s>
              )}
            </span>
          ))}
        </span>
      </div>

      <div className="kb-page-body md-doc" style={{ whiteSpace: 'pre-wrap' }}>
        {p.body}
      </div>

      {returnOpen && (
        <KbReturnModal
          base={base}
          title={p.title}
          onClose={() => setReturnOpen(false)}
          onReturned={() => {
            setReturnOpen(false);
            void qc.invalidateQueries({ queryKey: ['files', 'kb-page', projectId, pageId] });
          }}
        />
      )}
    </div>
  );
}

function KbReturnModal({
  base,
  title,
  onClose,
  onReturned,
}: {
  base: string;
  title: string;
  onClose: () => void;
  onReturned: () => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!reason.trim()) {
      setError(L('請寫退回原因', 'Please enter a reason'));
      return;
    }
    setBusy(true);
    try {
      const r = await api<{ cardId: string }>(`${base}/return`, {
        method: 'POST',
        body: { reason: reason.trim() },
      });
      toast(L(`已退回，開了更新卡 ${r.cardId}`, `Returned, opened card ${r.cardId}`));
      onReturned();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal onClose={onClose} title={L(`退回「${title}」`, `Return "${title}"`)} size="narrow">
      <div className="stack">
        <label className="kb-field">
          {L('退回原因（必填，會寫進更新卡給 AI 看）', 'Reason (required)')}
          <textarea
            id="kb-reason"
            rows={4}
            maxLength={300}
            value={reason}
            onChange={e => {
              setReason(e.target.value);
              setError('');
            }}
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="row">
          <button type="button" className="btn" data-close="" onClick={onClose}>
            {t('取消')}
          </button>
          <button
            type="button"
            className="btn primary"
            data-kbr="1"
            disabled={busy}
            onClick={() => void submit()}
          >
            {L('退回', 'Return')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function HighlightText({ text, query }: { text: string; query: string }) {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(t2 => t2.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!terms.length) return <>{text}</>;
  const re = new RegExp(`(${terms.join('|')})`, 'gi');
  const parts = text.split(re);
  return (
    <>{parts.map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : <span key={i}>{part}</span>))}</>
  );
}

function KbChunkView({
  projectId,
  docId,
  idx,
  fromTitle,
  searchQuery,
  onNavigate,
  onBack,
}: {
  projectId: string;
  docId: string;
  idx: number;
  fromTitle?: string;
  searchQuery?: string;
  onNavigate: (nextIdx: number) => void;
  onBack: () => void;
}) {
  const q = useQuery({
    queryKey: ['files', 'kb-chunk', projectId, docId, idx],
    queryFn: () =>
      api<{
        name: string;
        totalChunks: number;
        note?: string;
        items: { section?: string; content: string }[];
      }>(
        `/api/projects/${encodeURIComponent(projectId)}/docs/${encodeURIComponent(docId)}/text?from=${idx}&limit=1`,
      ),
  });

  if (q.isLoading) return <p className="muted">{t('載入中…')}</p>;
  if (q.error) return <p className="error">{(q.error as Error).message}</p>;

  const r = q.data!;
  const chunk = r.items[0];
  const total = r.totalChunks;

  return (
    <div id="files-list" className="stack">
      <button type="button" className="link kb-back" onClick={onBack}>
        ‹{' '}
        {fromTitle
          ? L(`回知識頁「${fromTitle}」`, `Back to "${fromTitle}"`)
          : searchQuery
            ? L(`回搜尋結果「${searchQuery}」`, `Back to "${searchQuery}"`)
            : L('回知識庫', 'Back to KB')}
      </button>
      <div className="kb-read-head">
        <h3>{r.name}</h3>
        {chunk && (
          <span className="kb-pill grey">
            {L(`第 ${idx + 1} 段／共 ${total} 段`, `Chunk ${idx + 1} of ${total}`)}
          </span>
        )}
        <a
          className="btn small kb-dl-top"
          href={`/api/projects/${encodeURIComponent(projectId)}/docs/${encodeURIComponent(docId)}`}
          download={r.name}
          onClick={e => {
            // 下載要帶 Authorization（伺服器不收網址 token），直接點連結會 401
            e.preventDefault();
            void downloadAttachment(e.currentTarget.href, r.name).catch(() =>
              toast(L('下載失敗', 'Download failed')),
            );
          }}
        >
          ⬇ {L('下載原檔', 'Download original')}
        </a>
      </div>
      {chunk ? (
        <>
          <p className="muted small kb-read-sec">{chunk.section || L('（沒有標題）', '(No heading)')}</p>
          <div className="kb-text" style={{ whiteSpace: 'pre-wrap' }}>
            {chunk.content}
          </div>
        </>
      ) : (
        <p className="muted">{r.note || L('沒有內容', 'No content')}</p>
      )}
      <div className="kb-pager">
        <button type="button" className="btn" disabled={idx <= 0} onClick={() => onNavigate(idx - 1)}>
          ‹ {L('上一段', 'Previous')}
        </button>
        <button type="button" className="btn" disabled={idx + 1 >= total} onClick={() => onNavigate(idx + 1)}>
          {L('下一段', 'Next')} ›
        </button>
      </div>
    </div>
  );
}
