import { FilesChevron } from './files-chevron';
import { ImageLink } from '../../../shared/attachments/image-link';
import { downloadAttachment } from '../../../shared/attachments/download';
import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { formatDateTime, L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { Modal } from '../../../shared/ui/modal';
import { toast } from '../../../shared/ui/toast';
import { docFolderPath, fmtBytes, folderChildCount } from '../logic';
import type { DocFolder, DocItem, DocsRes } from '../types';
import { useDocList } from '../use-doc-list';
import { LoadError } from './load-error';
import { LoadMore } from './load-more';
import { UploadDocsModal } from './upload-docs-modal';
import { useFileDrop } from '../../../shared/ui/file-drop';
import { usePrompt } from '../../../shared/ui/prompt-modal';

/** 系統建的資料夾名跟著介面語言 */
const folderLabel = (name: string) => (name === '卡片附件' ? L('卡片附件', 'Card attachments') : name);
const countLabel = (n: number) => L(`${n} 項`, n === 1 ? '1 item' : `${n} items`);

export function DocsTab({
  projectId,
  projectName,
  isAdmin,
  onGoAdminAudit,
}: {
  projectId: string;
  projectName: string;
  isAdmin: boolean;
  onGoAdminAudit?: () => void;
}) {
  const qc = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const [folderId, setFolderId] = useState<string | null>(null);
  // 勾選的文件整筆留著：換資料夾或搜尋後，不在目前清單裡的仍算已勾
  const [picked, setPicked] = useState<Map<string, DocItem>>(() => new Map());
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState('');
  const [moreId, setMoreId] = useState<string | null>(null);
  const [ask, promptNode] = usePrompt();
  const [uploadFiles, setUploadFiles] = useState<File[] | null>(null);
  const [addKbPrompt, setAddKbPrompt] = useState<{ docIds: string[]; curate: boolean } | null>(null);
  const [moving, setMoving] = useState<{ kind: 'doc' | 'folder'; item: DocItem | DocFolder } | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const dropZone = useFileDrop();

  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchText.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchText]);

  const q = useDocList(
    ['files', 'docs', projectId],
    projectId,
    search ? { q: search } : { folderId: folderId ?? '' },
  );

  const eventsQ = useQuery({
    queryKey: ['files', 'docs-events', projectId],
    queryFn: () =>
      api<{ items: { at: string; text: string }[] }>(
        `/api/projects/${encodeURIComponent(projectId)}/events?limit=100`,
      ),
    enabled: logOpen,
  });

  const d = q.list;
  if (!d) {
    if (q.error) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
    return <p className="muted">{t('載入中…')}</p>;
  }
  // 別人刪掉了目前這個資料夾：回最上層
  if (folderId && !q.isPlaceholderData && !d.folders.some(f => f.folderId === folderId)) setFolderId(null);

  const activeFolder = folderId && d.folders.some(f => f.folderId === folderId) ? folderId : null;
  const trail = docFolderPath(d.folders, activeFolder);
  const subs = search ? [] : d.folders.filter(f => (f.parentId || null) === activeFolder);
  // 換資料夾或搜尋時，新結果回來前不顯示上一個畫面的清單
  const switching = q.isPlaceholderData;
  const docs = switching ? [] : d.items;

  const openFolder = (id: string | null) => {
    setSearchText('');
    setSearch('');
    setFolderId(id);
  };
  const unpick = (id: string) =>
    setPicked(prev => {
      const next = new Map(prev);
      next.delete(id);
      return next;
    });

  const base = `/api/projects/${encodeURIComponent(projectId)}`;
  const refresh = () => qc.invalidateQueries({ queryKey: ['files', 'docs', projectId] });

  async function mkdir() {
    const name = await ask({
      title: L('新增資料夾', 'New folder'),
      label: L('資料夾名稱', 'Folder name'),
      value: '',
      max: 50,
    });
    if (!name) return;
    try {
      await api(`${base}/doc-folders`, {
        method: 'POST',
        body: { name: name.trim(), parentId: activeFolder },
      });
      await refresh();
      toast(L('已建立資料夾', 'Folder created'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function renameItem(kind: 'doc' | 'folder', id: string, currentName: string) {
    setMoreId(null);
    const name = await ask({
      title: kind === 'folder' ? L('資料夾改名', 'Rename folder') : L('文件改名', 'Rename file'),
      label: kind === 'folder' ? L('資料夾名稱', 'Folder name') : L('檔名', 'File name'),
      value: currentName,
      max: kind === 'folder' ? 50 : 100,
    });
    if (!name || name === currentName) return;
    const path =
      kind === 'folder'
        ? `${base}/doc-folders/${encodeURIComponent(id)}`
        : `${base}/docs/${encodeURIComponent(id)}`;
    try {
      await api(path, { method: 'PATCH', body: { name: name.trim() } });
      await refresh();
      toast(L('已改名', 'Renamed'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function deleteItem(kind: 'doc' | 'folder', id: string, name: string) {
    setMoreId(null);
    const ok = await confirmDialog({
      title: kind === 'folder' ? L('刪除資料夾？', 'Delete folder?') : L('刪除文件？', 'Delete document?'),
      confirmText: t('刪除'),
      danger: true,
      message:
        kind === 'folder'
          ? L(`刪除空資料夾「${name}」，不能復原。`, `Delete empty folder "${name}". Cannot be undone.`)
          : L(
              `刪除「${name}」後，專案成員都無法再下載。`,
              `Delete "${name}". Members will no longer be able to download it.`,
            ),
    });
    if (!ok) return;
    const path =
      kind === 'folder'
        ? `${base}/doc-folders/${encodeURIComponent(id)}`
        : `${base}/docs/${encodeURIComponent(id)}`;
    try {
      await api(path, { method: 'DELETE' });
      unpick(id);
      await refresh();
      toast(L('已刪除', 'Deleted'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function submitAddKb(docIds: string[], curate: boolean) {
    try {
      await api(`${base}/kb/docs`, {
        method: 'POST',
        body: { action: 'add', docIds, ...(curate ? {} : { curate: false }) },
      });
      setAddKbPrompt(null);
      setPicked(new Map());
      await Promise.all([refresh(), qc.invalidateQueries({ queryKey: ['files', 'kb', projectId] })]);
      toast(
        curate
          ? L(`已加入知識庫（${docIds.length} 份）`, `Added to the knowledge base (${docIds.length})`)
          : L('已加入知識庫，只抽字、不整理。', 'Added to the knowledge base, text extracted only.'),
      );
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function kbMove(add: boolean) {
    const sel = selectedItems;
    const docIds = sel.filter(x => (add ? !x.kb?.inKb : !!x.kb?.inKb)).map(x => x.docId);
    if (!docIds.length) return;
    if (add) {
      setAddKbPrompt({ docIds, curate: true });
      return;
    }
    const ok = await confirmDialog({
      title: L('移出知識庫？', 'Remove from knowledge base?'),
      confirmText: L('移出', 'Remove'),
      danger: true,
      message: L(
        `這 ${docIds.length} 份會停止被搜尋，抽出來的文字會刪掉；原檔還在專案文件。用到它的知識頁會標「來源已移出知識庫」，要不要刪那頁由你決定。之後可以再加入。`,
        `These ${docIds.length} documents will stop appearing in search and their extracted text will be deleted; the originals stay in project docs. Any knowledge pages using them will be marked "Source removed from knowledge base" so you can decide whether to delete them. You can add them back later.`,
      ),
    });
    if (!ok) return;
    try {
      await api(`${base}/kb/docs`, {
        method: 'POST',
        body: { action: 'remove', docIds },
      });
      setPicked(new Map());
      await Promise.all([refresh(), qc.invalidateQueries({ queryKey: ['files', 'kb', projectId] })]);
      toast(L(`已移出知識庫（${docIds.length} 份）`, `Removed ${docIds.length} from KB`));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  const loaded = new Map(d.items.map(x => [x.docId, x]));
  const selectedItems = [...picked.values()].map(x => loaded.get(x.docId) ?? x);
  const addCount = selectedItems.filter(x => !x.kb?.inKb).length;
  const rmCount = selectedItems.length - addCount;

  const topActions = document.getElementById('tb-act');
  const canMkdir = d.canWrite && trail.length < d.maxFolderDepth;
  const canUpload = d.canWrite && d.enabled;
  const actions = (
    <>
      {canMkdir && (
        <button type="button" className="btn" onClick={() => void mkdir()}>
          {t('新資料夾')}
        </button>
      )}
      {canUpload && (
        <button type="button" className="btn primary" onClick={() => inputRef.current?.click()}>
          {t('上傳')}
        </button>
      )}
    </>
  );

  const folderName = trail.length ? trail[trail.length - 1]!.name : projectName;
  const drop = dropZone.bind(
    files => setUploadFiles(files),
    L(`放開就上傳到「${folderName}」`, `Drop to upload to "${folderLabel(folderName)}"`),
    canUpload,
  );

  return (
    <div id="files-list" {...drop} className={`stack ${drop.className}`}>
      {promptNode}
      {topActions && createPortal(<div className="files-desktop-tools">{actions}</div>, topActions)}
      {!d.enabled && (
        <div className="warn-box">
          {L(
            '這個環境還沒開通專案文件區的儲存空間（Cloudflare R2），暫時不能上傳。',
            'Project document storage is not enabled in this environment yet.',
          )}
          {isAdmin && onGoAdminAudit && (
            <button type="button" className="link small" onClick={onGoAdminAudit}>
              {L('怎麼開通：管理員設定 › 稽核與儲存 ›', 'Setup: Admin › Audit & storage ›')}
            </button>
          )}
        </div>
      )}
      {!d.canWrite && (
        <p className="muted small">
          {L(
            '你在這個專案是唯讀：可以看、下載，不能上傳或整理。',
            'Read-only in this project: you can view and download only.',
          )}
        </p>
      )}
      <p className="muted small">
        {t('專案文件只存檔，AI 不會整理、也搜不到內容；要讓 AI 讀懂，請加入知識庫。')}
      </p>

      <div className="docs-bar">
        <nav className="docs-crumbs" aria-label={L('資料夾位置', 'Folder path')}>
          {activeFolder ? (
            <button type="button" className="link" onClick={() => openFolder(null)}>
              {projectName}
            </button>
          ) : (
            <b>{projectName}</b>
          )}
          {trail.map((f, idx) => (
            <span key={f.folderId}>
              <span className="crumb-sep" aria-hidden="true">
                ▸
              </span>
              {idx === trail.length - 1 ? (
                <b>{folderLabel(f.name)}</b>
              ) : (
                <button type="button" className="link" onClick={() => openFolder(f.folderId)}>
                  {folderLabel(f.name)}
                </button>
              )}
            </span>
          ))}
        </nav>
        <span className="docs-btns files-mobile-tools">{actions}</span>
      </div>

      <input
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

      <div className="kb-search" role="search">
        <input
          id="docs-q"
          type="search"
          maxLength={100}
          placeholder={L('用檔名搜尋整個專案的文件', 'Search all project files by name')}
          aria-label={L('用檔名搜尋文件', 'Search files by name')}
          value={searchText}
          onChange={e => setSearchText(e.target.value)}
        />
      </div>
      {q.error && (
        <LoadError error={q.error} onRetry={() => void (q.hasNextPage ? q.fetchNextPage() : q.refetch())} />
      )}

      <div className="file-list">
        {subs.map(f => (
          <div key={f.folderId} className="file-row doc-row">
            <button type="button" className="file-info doc-open" onClick={() => openFolder(f.folderId)}>
              <b className="file-name">📁 {folderLabel(f.name)}</b>
              <span className="muted small">{countLabel(folderChildCount(d, f.folderId))}</span>
            </button>
            {d.canWrite && (
              <span className="doc-acts pm-more-wrap">
                <button
                  type="button"
                  className="btn icon pm-more"
                  aria-expanded={moreId === f.folderId}
                  onClick={() => setMoreId(c => (c === f.folderId ? null : f.folderId))}
                >
                  ⋯
                </button>
                {moreId === f.folderId && (
                  <div className="pm-more-menu" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void renameItem('folder', f.folderId, f.name)}
                    >
                      {L('改名', 'Rename')}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreId(null);
                        setMoving({ kind: 'folder', item: f });
                      }}
                    >
                      {L('搬移', 'Move')}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="danger"
                      onClick={() => void deleteItem('folder', f.folderId, f.name)}
                    >
                      {t('刪除')}
                    </button>
                  </div>
                )}
              </span>
            )}
          </div>
        ))}

        {docs.map(x => (
          <div key={x.docId} className="file-row doc-row">
            {d.canWrite && (
              <input
                type="checkbox"
                className="kb-pick"
                data-kb-pick=""
                aria-label={`${L('選', 'Select')} ${x.name}`}
                checked={picked.has(x.docId)}
                onChange={e =>
                  setPicked(prev => {
                    const next = new Map(prev);
                    if (e.target.checked) next.set(x.docId, x);
                    else next.delete(x.docId);
                    return next;
                  })
                }
              />
            )}
            <div className="file-info">
              <b className="file-name">
                {/^(png|jpe?g|webp)$/i.test(x.ext) ? (
                  <ImageLink
                    src={x.downloadUrl || `${base}/docs/${encodeURIComponent(x.docId)}`}
                    name={x.name}
                    thumbnail={false}
                  >
                    {x.name}
                  </ImageLink>
                ) : (
                  x.name
                )}
                {x.kb?.inKb && <span className="kb-tag">{L('知識庫', 'KB')}</span>}
              </b>
              <span className="muted small">
                {fmtBytes(x.size)} · {x.uploader?.name || '?'} · {formatDateTime(x.updatedAt)}
              </span>
            </div>
            <span className="doc-acts pm-more-wrap">
              <a
                className="btn small doc-dl"
                href={x.downloadUrl || `${base}/docs/${encodeURIComponent(x.docId)}`}
                download={x.name}
                onClick={e => {
                  e.preventDefault();
                  void downloadAttachment(
                    x.downloadUrl || `${base}/docs/${encodeURIComponent(x.docId)}`,
                    x.name,
                  ).catch(() => toast(L('下載失敗', 'Download failed')));
                }}
              >
                {L('下載', 'Download')}
              </a>
              {d.canWrite && (
                <>
                  <button
                    type="button"
                    className="btn icon pm-more"
                    data-doc-more={x.docId}
                    aria-expanded={moreId === x.docId}
                    onClick={() => setMoreId(c => (c === x.docId ? null : x.docId))}
                  >
                    ⋯
                  </button>
                  {moreId === x.docId && (
                    <div className="pm-more-menu" role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => void renameItem('doc', x.docId, x.name)}
                      >
                        {L('改名', 'Rename')}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreId(null);
                          setMoving({ kind: 'doc', item: x });
                        }}
                      >
                        {L('搬移', 'Move')}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="danger"
                        onClick={() => void deleteItem('doc', x.docId, x.name)}
                      >
                        {t('刪除')}
                      </button>
                    </div>
                  )}
                </>
              )}
            </span>
          </div>
        ))}

        {switching && !q.error && <p className="muted">{t('載入中…')}</p>}
        {!switching && search && docs.length === 0 && (
          <p className="muted">
            {L(`找不到檔名有「${search}」的文件。`, `No file names match "${search}".`)}
          </p>
        )}

        {!switching && !search && subs.length === 0 && docs.length === 0 && (
          <div className="empty-box">
            <p>{t(activeFolder ? '這個資料夾是空的。' : '還沒有文件。')}</p>
            {canUpload && (
              <button type="button" className="btn" onClick={() => inputRef.current?.click()}>
                {t('上傳文件')}
              </button>
            )}
          </div>
        )}
      </div>

      {!switching && q.hasNextPage && (
        <LoadMore
          shown={docs.length}
          total={d.total}
          busy={q.isFetchingNextPage}
          onMore={() => void q.fetchNextPage()}
        />
      )}

      {d.canWrite && selectedItems.length > 0 && (
        <div className="kb-selbar" role="region" aria-label={L('已勾選的文件', 'Selected documents')}>
          <b>{L(`已選 ${selectedItems.length} 份`, `${selectedItems.length} selected`)}</b>
          {!d.canManageKb && (
            <span className="kb-selbar-note">
              {L(
                '只有專案負責人或管理員能把文件加入知識庫。',
                'Only project leads or admins can manage the knowledge base.',
              )}
            </span>
          )}
          <span className="kb-grow" />
          <button type="button" className="btn small" onClick={() => setPicked(new Map())}>
            {t('取消')}
          </button>
          {d.canManageKb && rmCount > 0 && (
            <button
              type="button"
              className="btn small danger-outline"
              data-kb-remove=""
              onClick={() => void kbMove(false)}
            >
              {L(`移出知識庫（${rmCount}）`, `Remove from KB (${rmCount})`)}
            </button>
          )}
          {d.canManageKb && addCount > 0 && (
            <button
              type="button"
              className="btn small primary"
              data-kb-add=""
              onClick={() => void kbMove(true)}
            >
              {L(`加入知識庫（${addCount}）`, `Add to KB (${addCount})`)}
            </button>
          )}
        </div>
      )}

      <p className="muted small">
        {t(
          '只有本專案成員看得到。單檔 {0} 以內，只收 pdf、docx、xlsx、pptx、md、txt、png、jpg，禁止客戶個資；資料夾最多 {1} 層。這個專案已用 {2}（全部專案 {3} / {4}）。',
          {
            0: fmtBytes(d.maxFileBytes),
            1: d.maxFolderDepth,
            2: fmtBytes(d.projectBytes),
            3: fmtBytes(d.usedBytes),
            4: fmtBytes(d.limitBytes),
          },
        )}
      </p>
      {d.workspaceUsedBytes != null && (
        <p className="muted small" data-workspace-doc-usage="">
          {t('此工作區的專案文件已用 {0}', { 0: fmtBytes(d.workspaceUsedBytes) })}
        </p>
      )}

      <details
        className="ui-fold audit"
        open={logOpen}
        onToggle={e => setLogOpen((e.target as HTMLDetailsElement).open)}
      >
        <summary>
          <FilesChevron />
          {t('異動紀錄')}
        </summary>
        {eventsQ.isLoading ? (
          <p className="muted small">{t('載入中…')}</p>
        ) : (
          <ul className="docs-log">
            {(eventsQ.data?.items ?? [])
              .filter(x => /文件|資料夾/.test(x.text))
              .map((x, idx) => (
                <li key={idx}>
                  {formatDateTime(x.at)} {x.text}
                </li>
              ))}
          </ul>
        )}
      </details>

      {addKbPrompt && (
        <Modal
          onClose={() => setAddKbPrompt(null)}
          title={L(
            `加入知識庫（${addKbPrompt.docIds.length} 份）`,
            `Add to KB (${addKbPrompt.docIds.length})`,
          )}
          size="narrow"
        >
          <div className="confirm-root stack">
            <label className="declare-box kb-curate-box">
              <input
                type="checkbox"
                data-kb-curate-box=""
                checked={addKbPrompt.curate}
                onChange={e => setAddKbPrompt(prev => (prev ? { ...prev, curate: e.target.checked } : null))}
              />
              <span>
                <b>{L('讓 AI 整理成知識頁', 'Let AI curate into KB pages')}</b>
                <span className="muted small">
                  {L(
                    '不勾：照樣抽字，大家和 AI 都搜得到原文，只是不寫知識頁、不花整理的 token。',
                    'Unchecked: still indexed for search without creating AI-curated pages.',
                  )}
                </span>
              </span>
            </label>
            <div className="row">
              <button type="button" className="btn" data-close="" onClick={() => setAddKbPrompt(null)}>
                {t('取消')}
              </button>
              <button
                type="button"
                className="btn primary"
                data-ok=""
                onClick={() => void submitAddKb(addKbPrompt.docIds, addKbPrompt.curate)}
              >
                {L('加入知識庫', 'Add to KB')}
              </button>
            </div>
          </div>
        </Modal>
      )}
      {uploadFiles && (
        <UploadDocsModal
          projectId={projectId}
          projectName={projectName}
          folderPathLabel={trail.length ? trail.map(f => f.name).join(' ▸ ') : L('最上層', 'Root')}
          folderId={activeFolder}
          kb={false}
          maxFileBytes={d.maxFileBytes}
          files={uploadFiles}
          onClose={() => setUploadFiles(null)}
          onUploaded={() => void refresh()}
        />
      )}

      {moving && (
        <PickFolderModal
          base={base}
          docsData={d}
          kind={moving.kind}
          item={moving.item}
          onClose={() => setMoving(null)}
          onMoved={() => {
            setMoving(null);
            void refresh();
          }}
        />
      )}
    </div>
  );
}

function PickFolderModal({
  base,
  docsData,
  kind,
  item,
  onClose,
  onMoved,
}: {
  base: string;
  docsData: DocsRes;
  kind: 'doc' | 'folder';
  item: DocItem | DocFolder;
  onClose: () => void;
  onMoved: () => void;
}) {
  const curId = (kind === 'folder' ? (item as DocFolder).parentId : (item as DocItem).folderId) || null;
  const itemId = kind === 'folder' ? (item as DocFolder).folderId : (item as DocItem).docId;
  const hasSub = kind === 'folder' && docsData.folders.some(f => f.parentId === (item as DocFolder).folderId);
  const opts = [
    { id: null as string | null, label: L('最上層', 'Root') },
    ...docsData.folders
      .filter(f => kind === 'doc' || (!hasSub && !f.parentId && f.folderId !== itemId))
      .map(f => ({
        id: f.folderId as string | null,
        label: docFolderPath(docsData.folders, f.folderId)
          .map(x => x.name)
          .join(' ▸ '),
      })),
  ].filter(o => o.id !== curId);

  const [selected, setSelected] = useState<string | null>(opts[0]?.id ?? null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    const path =
      kind === 'folder'
        ? `${base}/doc-folders/${encodeURIComponent(itemId)}`
        : `${base}/docs/${encodeURIComponent(itemId)}`;
    try {
      await api(path, {
        method: 'PATCH',
        body: kind === 'folder' ? { parentId: selected } : { folderId: selected },
      });
      toast(L('已搬移', 'Moved'));
      onMoved();
    } catch (err) {
      toast((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal onClose={onClose} title={L(`搬移「${item.name}」`, `Move "${item.name}"`)} size="narrow">
      <div className="stack">
        {opts.length ? (
          <div className="pick-list" role="radiogroup">
            {opts.map(o => (
              <label key={o.id ?? '__root__'} className="pick-row">
                <input
                  type="radio"
                  name="pf"
                  checked={selected === o.id}
                  onChange={() => setSelected(o.id)}
                />
                {o.label}
              </label>
            ))}
          </div>
        ) : (
          <p className="muted">{L('沒有其他可以放的地方。', 'No other destinations available.')}</p>
        )}
        <div className="row">
          <button type="button" className="btn" onClick={onClose}>
            {t('取消')}
          </button>
          {opts.length > 0 && (
            <button type="button" className="btn primary" disabled={busy} onClick={() => void submit()}>
              {L('搬移', 'Move')}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
