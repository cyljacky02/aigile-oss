import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../shared/api/api';
import { store } from '../../shared/auth/store';
import { L, lang, t } from '../../shared/i18n';
import { copyText } from '../../shared/ui/copy';
import { toast } from '../../shared/ui/toast';
import { IssueFeedbackModal } from './components/issue-feedback-modal';
import { parseHelpChapter, parseHelpTextTokens } from './logic';

const HELP_MODE_KEY = 'aigile-help-mode';
const HELP_TOUR_STEPS: Record<number, number> = { 1: 4, 2: 4, 6: 5 };

interface HelpStep {
  id?: string;
  t: string;
  d?: string;
  list?: string[];
  fig?: string;
  figText?: string;
}

interface HelpChapter {
  n: number;
  title: string;
  mins: string;
  who: string;
  forAi?: boolean;
  card?: string;
  lead?: string;
  intro?: string;
  faq?: boolean;
  steps: HelpStep[];
  note?: { t: string; d: string; fig?: string; figText?: string };
  after?: string;
  try?: { text: string; go: string; label: string };
}

interface HelpDoc {
  chapters: HelpChapter[];
  imgs?: string[];
  imgSize?: Record<string, [number, number]>;
}

interface HelpData {
  zh?: HelpDoc;
  en?: HelpDoc;
}

function RichHelpText({ text }: { text: string }) {
  const tokens = parseHelpTextTokens(text);
  return (
    <>
      {tokens.map((tok, i) => {
        if (tok.bold) return <b key={i}>{tok.text}</b>;
        if (tok.desk !== undefined) {
          return (
            <span key={i}>
              <span className="h-desk">{tok.desk}</span>
              <span className="h-mob">{tok.mob}</span>
            </span>
          );
        }
        return <span key={i}>{tok.text}</span>;
      })}
    </>
  );
}

export function HelpPage({
  chapterParam,
  onSelectChapter,
  onTryAction,
  canKbTour = false,
  onStartTour,
}: {
  chapterParam?: string;
  onSelectChapter: (ch: number) => void;
  onTryAction?: (go: string) => void;
  canKbTour?: boolean;
  onStartTour?: (ch: number, el: HTMLElement) => void;
}) {
  const [mode, setMode] = useState(() => (store.get(HELP_MODE_KEY) === 'work' ? 'work' : 'ai'));
  const [feedbackType, setFeedbackType] = useState<'bug' | 'feature' | null>(null);

  const helpQ = useQuery({
    queryKey: ['help', 'json'],
    queryFn: async () => {
      const [data, feedback] = await Promise.all([
        fetch('/help.json')
          .then(r => (r.ok ? (r.json() as Promise<HelpData>) : null))
          .catch(() => null),
        api<{ repo?: string | null; questions?: 'issues' }>('/api/feedback-config').catch(() => null),
      ]);
      return { data, feedbackRepo: feedback?.repo ?? null, useIssues: feedback?.questions === 'issues' };
    },
    staleTime: Infinity,
  });

  const isEn = lang() === 'en';
  const doc = (isEn ? helpQ.data?.data?.en : helpQ.data?.data?.zh) ?? helpQ.data?.data?.zh;
  const feedbackRepo = helpQ.data?.feedbackRepo ?? null;

  const chNum = parseHelpChapter(chapterParam);
  const chs = doc?.chapters ?? [];
  const chapter = chs.find(c => c.n === chNum);

  useEffect(() => {
    if (chapter?.n !== 2) return;
    let sent = false;
    const markWalked = () => {
      if (sent) return;
      sent = true;
      void api('/api/me/prefs', { method: 'PUT', body: { onboard: { walked: true } } }).catch(() => {});
    };
    const onScroll = () => {
      if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 120) {
        markWalked();
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener('scroll', onScroll);
  }, [chapter?.n]);

  // 右側「本章段落」：捲到哪一段就標哪一段（舊版 help-rail）
  const [activeSection, setActiveSection] = useState(0);
  const requestedSection = useRef<number | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!chapter) return;
    requestedSection.current = null;
    const targets = () => [
      ...(articleRef.current?.querySelectorAll('.help-step, .help-note, .help-try') ?? []),
    ];
    const update = () => {
      const list = targets();
      const box = articleRef.current?.closest<HTMLElement>('.page-work');
      const scroller = box && box.scrollHeight > box.clientHeight ? box : document.documentElement;
      const atEnd =
        scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
      let idx = -1;
      list.forEach((el, i) => {
        if (el.getBoundingClientRect().top <= 80) idx = i;
      });
      if (atEnd) {
        const requested = requestedSection.current;
        const top = requested === null ? undefined : list[requested]?.getBoundingClientRect().top;
        idx =
          requested !== null && top !== undefined && top >= 0 && top < window.innerHeight
            ? requested
            : list.length - 1;
      }
      setActiveSection(Math.max(0, idx));
    };
    update();
    document.addEventListener('scroll', update, { passive: true, capture: true });
    window.addEventListener('resize', update);
    return () => {
      document.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [chapter]);

  if (helpQ.isLoading) return <p className="muted">{t('載入中…')}</p>;

  if (!doc) {
    return (
      <div className="stack">
        <div className="work-head">
          <div className="work-title">
            <h2>{L('說明', 'Help')}</h2>
          </div>
        </div>
        <p className="muted">{L('說明讀不到，請重新整理。', 'Unable to load help.')}</p>
      </div>
    );
  }

  function changeMode(next: 'ai' | 'work') {
    store.set(HELP_MODE_KEY, next);
    setMode(next);
  }

  if (!chapter) {
    return (
      <div className="help-index" data-testid="help-page">
        <div className="work-head">
          <div className="work-title">
            <h2>{L('說明', 'Help')}</h2>
            <span className="muted small">{t('新來的先看第 1、2 章；遇到問題看第 5 章')}</span>
          </div>
        </div>
        <div className="help-ask">
          <span id="help-ask-q">{t('你會帶自己的 AI 嗎？')}</span>
          <div className="seg-scope" role="group" aria-labelledby="help-ask-q">
            <button
              type="button"
              data-help-mode="ai"
              aria-pressed={mode === 'ai'}
              onClick={() => changeMode('ai')}
            >
              {L('會', 'Yes')}
            </button>
            <button
              type="button"
              data-help-mode="work"
              aria-pressed={mode === 'work'}
              onClick={() => changeMode('work')}
            >
              {L('不會', 'No')}
            </button>
          </div>
        </div>
        <ol className="help-toc">
          {chs.map(x => {
            const dim = !!x.forAi && mode === 'work';
            return (
              <li key={x.n} className={dim ? 'dim' : ''}>
                <a
                  href={`/help/${x.n}`}
                  onClick={e => {
                    e.preventDefault();
                    onSelectChapter(x.n);
                  }}
                >
                  <span className="ht-n">
                    {t('第 {0} 章', { 0: x.n })} · {x.mins} · {x.who}
                    {dim && <span className="ht-skip">{L('不帶 AI 可跳過', 'Optional without AI')}</span>}
                  </span>
                  <b className="ht-t">{x.title}</b>
                  <span className="ht-goal">
                    <RichHelpText text={x.card || x.lead || ''} />
                  </span>
                </a>
              </li>
            );
          })}
        </ol>
        {feedbackRepo && (
          <section className="help-feedback" aria-labelledby="help-feedback-heading">
            <h3 id="help-feedback-heading">{L('找不到答案？', 'Still need help?')}</h3>
            <button type="button" className="btn" onClick={() => setFeedbackType('bug')}>
              {L('回報問題', 'Report a bug')}
            </button>
            <button type="button" className="btn" onClick={() => setFeedbackType('feature')}>
              {L('許願', 'Request a feature')}
            </button>
            <a
              className="btn"
              href={`https://github.com/${feedbackRepo}/${helpQ.data?.useIssues ? 'issues' : 'discussions'}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {helpQ.data?.useIssues
                ? L('使用問題 → 查看 Issues', 'Usage questions → Issues')
                : L('使用問題 → 到討論區問', 'Usage questions → Discussions')}{' '}
              ↗
            </a>
          </section>
        )}
        {feedbackType && feedbackRepo && (
          <IssueFeedbackModal type={feedbackType} repo={feedbackRepo} onClose={() => setFeedbackType(null)} />
        )}
      </div>
    );
  }

  const prev = chs.find(x => x.n === chapter.n - 1);
  const next = chs.find(x => x.n === chapter.n + 1);
  const ListTag = chapter.faq ? 'div' : 'ol';
  const smooth = (): ScrollBehavior =>
    matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  const sectionItems: ReactNode[] = chapter.steps.map((st, i) => (
    <>
      {i + 1}. <RichHelpText text={st.t} />
    </>
  ));
  if (chapter.note)
    sectionItems.push(
      <>
        ⚠ <RichHelpText text={chapter.note.t} />
      </>,
    );
  if (chapter.try) sectionItems.push(L('試試看', 'Try it'));
  const scrollToTop = () => {
    requestedSection.current = null;
    articleRef.current?.closest('.page-work')?.scrollTo({ top: 0, behavior: smooth() });
    window.scrollTo({ top: 0, behavior: smooth() });
  };
  const scrollToSection = (i: number) => {
    requestedSection.current = i;
    setActiveSection(i);
    const targets = articleRef.current?.querySelectorAll('.help-step, .help-note, .help-try');
    targets?.[i]?.scrollIntoView({ block: 'start', behavior: smooth() });
  };
  const imgs = doc.imgs ?? [];

  function renderFig(f?: { fig?: string; figText?: string }) {
    if (!f?.fig || !imgs.includes(f.fig)) return null;
    const src = `/help-img/${isEn ? 'en' : 'zh'}/${f.fig}.webp`;
    return (
      <figure className="help-fig">
        <a href={src} target="_blank" rel="noopener noreferrer" title={L('開原尺寸', 'Open full size')}>
          <img src={src} alt={f.figText || f.fig} loading="lazy" />
        </a>
        <figcaption>{L(`畫面 ${f.fig}`, `Screen ${f.fig}`)}</figcaption>
      </figure>
    );
  }

  return (
    <div className="help-wrap" data-testid="help-page">
      <nav className="help-side" aria-label={L('章節', 'Chapters')}>
        <a
          href="/help"
          className="hsd-top"
          onClick={e => {
            e.preventDefault();
            onSelectChapter(0);
          }}
        >
          {L('說明目錄', 'Chapters')}
        </a>
        <ol>
          {chs.map(x => (
            <li key={x.n}>
              <a
                href={`/help/${x.n}`}
                aria-current={x.n === chapter.n ? 'page' : undefined}
                onClick={e => {
                  e.preventDefault();
                  onSelectChapter(x.n);
                }}
              >
                <span className="hsd-n">{x.n}</span>
                <span>{x.title}</span>
              </a>
            </li>
          ))}
        </ol>
      </nav>

      <article ref={articleRef} className="help-ch" data-help-ch={chapter.n} lang={isEn ? 'en' : 'zh-Hant'}>
        <nav className="help-top">
          <a
            href="/help"
            className="link"
            onClick={e => {
              e.preventDefault();
              onSelectChapter(0);
            }}
          >
            ‹ {L('說明目錄', 'Chapters')}
          </a>
        </nav>
        <header className="help-head">
          <span className="help-meta">
            {L(`第 ${chapter.n} 章`, `Chapter ${chapter.n}`)} · {chapter.mins} · {chapter.who}
          </span>
          <h2>{chapter.title}</h2>
          {chapter.lead && (
            <p className="help-lead">
              <RichHelpText text={chapter.lead} />
            </p>
          )}
          {(chapter.n === 1 || chapter.n === 2 || (chapter.n === 6 && canKbTour)) && (
            <div className={chapter.n === 1 && mode === 'work' ? 'help-tour dim' : 'help-tour'}>
              <button
                type="button"
                className="btn primary"
                data-tour-start={chapter.n}
                onClick={e => onStartTour?.(chapter.n, e.currentTarget)}
              >
                {t('▶ 帶我在畫面上走一次')}
              </button>
              <span className="muted small">
                <span>
                  {t('約 1 分鐘、{0} 步。只框出要按的地方，不會替你按、不會動到資料；隨時按 Esc 結束。', {
                    0: HELP_TOUR_STEPS[chapter.n],
                  })}
                </span>
                {chapter.n === 1 && mode === 'work' && <b className="ht-skip">{t('不帶 AI 可跳過')}</b>}
              </span>
            </div>
          )}
        </header>

        {chapter.intro && (
          <p>
            <RichHelpText text={chapter.intro} />
          </p>
        )}

        <ListTag className={`help-steps${chapter.faq ? ' faq' : ''}`}>
          {chapter.steps.map((s, i) => (
            <li key={s.id ?? i} id={s.id} className="help-step">
              <h3>
                {!chapter.faq && <span className="help-sn">{i + 1}.</span>}
                <span>
                  <RichHelpText text={s.t} />
                </span>
                {chapter.faq && s.id && (
                  <button
                    type="button"
                    className="help-copy link small"
                    onClick={() =>
                      void copyText(`${location.origin}/help/${chapter.n}#${s.id}`).then(() =>
                        toast(L('已複製這一題的連結', 'Copied link')),
                      )
                    }
                  >
                    {L('複製連結', 'Copy link')}
                  </button>
                )}
              </h3>
              {s.d && (
                <p>
                  <RichHelpText text={s.d} />
                </p>
              )}
              {s.list && (
                <ul>
                  {s.list.map((item, j) => (
                    <li key={j}>
                      <RichHelpText text={item} />
                    </li>
                  ))}
                </ul>
              )}
              {renderFig(s)}
            </li>
          ))}
        </ListTag>

        {chapter.note && (
          <>
            <aside className="help-note">
              <b>
                <RichHelpText text={chapter.note.t} />
              </b>
              <span className="help-colon">{L('：', ': ')}</span>
              <RichHelpText text={chapter.note.d} />
            </aside>
            {renderFig(chapter.note)}
          </>
        )}

        {chapter.after && (
          <p className="help-after">
            <RichHelpText text={chapter.after} />
          </p>
        )}

        {chapter.try ? (
          <section className="help-try">
            <span>
              <b>{L('試試看', 'Try it')}</b>
              <span className="help-colon">{L('：', ': ')}</span>
              <RichHelpText text={chapter.try.text} />
            </span>
            <button
              type="button"
              className="btn primary"
              data-help-try={chapter.try.go}
              onClick={() => onTryAction?.(chapter.try!.go)}
            >
              {chapter.try.label}
            </button>
          </section>
        ) : (
          <div className="help-end" />
        )}

        <nav className="help-pager" aria-label={L('上一章、下一章', 'Previous and next chapter')}>
          {prev ? (
            <a
              href={`/help/${prev.n}`}
              className="hp-prev"
              onClick={e => {
                e.preventDefault();
                onSelectChapter(prev.n);
              }}
            >
              <span className="hp-dir">‹ {L('上一章', 'Previous chapter')}</span>
              <b>{L(`第 ${prev.n} 章\u3000${prev.title}`, `Chapter ${prev.n}: ${prev.title}`)}</b>
            </a>
          ) : (
            <span />
          )}
          {next ? (
            <a
              href={`/help/${next.n}`}
              className="hp-next"
              onClick={e => {
                e.preventDefault();
                onSelectChapter(next.n);
              }}
            >
              <span className="hp-dir">{L('下一章', 'Next chapter')} ›</span>
              <b>{L(`第 ${next.n} 章\u3000${next.title}`, `Chapter ${next.n}: ${next.title}`)}</b>
            </a>
          ) : (
            <span />
          )}
        </nav>
      </article>
      <nav className="help-sections help-rail" aria-label={L('本章段落', 'On this page')}>
        <strong>{L('本章段落', 'On this page')}</strong>
        {sectionItems.map((it, i) => (
          <button
            key={i}
            type="button"
            aria-current={i === activeSection ? 'location' : undefined}
            onClick={() => scrollToSection(i)}
          >
            {it}
          </button>
        ))}
        <button type="button" onClick={scrollToTop}>
          ↑ {L('回到頂端', 'Back to top')}
        </button>
      </nav>
    </div>
  );
}
