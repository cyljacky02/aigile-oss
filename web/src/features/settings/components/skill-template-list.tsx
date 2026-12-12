// 「新增技能」裡的範本：推薦列、搜尋與分類、左右預覽（舊版 skOpenNew 的列表）
import { useRef } from 'react';
import { L, t } from '../../../shared/i18n';
import { matchesTemplate, rankTemplates, templateShort, templateUsed } from '../skill-library-logic';
import type { SkillItem, SkillTemplateItem, SkillsLibraryResponse } from '../types';
import { scrollBehavior } from '../../../shared/ui/motion';

type Project = SkillsLibraryResponse['projects'][number];
const NARROW = '(max-width: 640px)';
const CATEGORY: Record<string, string> = {
  git: 'Git／提交',
  quality: '測試與審查',
  handoff: '交接與回報',
  security: '安全',
  other: '其他',
};
export const manyTemplates = (list: SkillTemplateItem[]) => list.length >= 6;
const categoryOf = (x: SkillTemplateItem) => x.category || 'other';
const categoryName = (key: string) => t(CATEGORY[key] ?? '其他');

export interface Browse {
  query: string;
  category: string;
  all: boolean;
  unused: boolean;
  selected: string;
  peek: string[];
}
interface Props {
  templates: SkillTemplateItem[];
  items: SkillItem[];
  project: Project;
  browse: Browse;
  onBrowse: (next: Partial<Browse>) => void;
  onApply: (template: SkillTemplateItem) => void;
}
type One = Props & { x: SkillTemplateItem };

function Used({ x, items, project }: One) {
  const used = templateUsed(items, project.id, x.name);
  if (!used?.template) return null;
  return (
    <>
      <span className="pill-tag green">
        {L(
          `${project.name}已套用 v${used.template.version}`,
          `v${used.template.version} applied to ${project.name}`,
        )}
      </span>
      {used.template.outdated && <span className="pill-tag yellow">{t('範本有新版')}</span>}
    </>
  );
}

function Go({ label, ...p }: One & { label?: string }) {
  const used = templateUsed(p.items, p.project.id, p.x.name);
  const old = !!used?.template?.outdated;
  return (
    <button
      type="button"
      className={`btn small${used && !old ? '' : ' primary'}`}
      data-sktpl={p.x.name}
      onClick={e => {
        e.stopPropagation();
        p.onApply(p.x);
      }}
    >
      {label ?? t(old ? '更新' : used ? '再套一次' : '套用')}
    </button>
  );
}

const Category = ({ x, show }: { x: SkillTemplateItem; show: boolean }) =>
  show && <span className="pill-tag grey">{categoryName(categoryOf(x))}</span>;

const Icon = ({ x }: { x: SkillTemplateItem }) => (
  <span className="sk-new-ic" aria-hidden="true">
    {x.icon || '📄'}
  </span>
);

function Row(p: One) {
  const { peek } = p.browse;
  const open = peek.includes(p.x.name);
  const toggle = () => p.onBrowse({ peek: open ? peek.filter(n => n !== p.x.name) : [...peek, p.x.name] });
  return (
    <div className="sk-new-row">
      <Icon x={p.x} />
      <span className="sk-new-tx">
        <span className="sk-new-nm">
          <b>{p.x.title}</b>
          <Used {...p} />
          <Category x={p.x} show={manyTemplates(p.templates)} />
        </span>
        <span className="muted small" title={p.x.description}>
          {templateShort(p.x)}
        </span>
      </span>
      <span className="sk-new-go">
        <button
          type="button"
          className="btn small"
          data-sknew-peek={p.x.name}
          aria-expanded={open}
          onClick={toggle}
        >
          {t('預覽')}
        </button>
        <Go {...p} />
      </span>
      {open && <pre className="sk-pre sk-new-pre">{p.x.text}</pre>}
    </div>
  );
}

function Categories(p: Props & { browsing: boolean }) {
  const { category, unused } = p.browse;
  const chip = (value: string, label: string, count: number) => (
    <button
      type="button"
      key={value}
      className="sk-chip"
      data-sknew-cat={value}
      aria-pressed={category === value}
      onClick={() => p.onBrowse({ category: value, all: true })}
    >
      {label} <span className="sk-n">{count}</span>
    </button>
  );
  return (
    <div className="sk-new-cats" role="group" aria-label={t('範本分類')}>
      {chip('', t('全部'), p.templates.length)}
      {[...new Set(p.templates.map(categoryOf))].map(c =>
        chip(c, categoryName(c), p.templates.filter(x => categoryOf(x) === c).length),
      )}
      {p.browsing && (
        <>
          <span className="grow" />
          <label className="sk-new-unused">
            <input
              type="checkbox"
              checked={unused}
              onChange={e => p.onBrowse({ unused: e.target.checked })}
            />{' '}
            {t('只看還沒套用的')}
          </label>
        </>
      )}
    </div>
  );
}

function Preview(p: One) {
  const outdated = templateUsed(p.items, p.project.id, p.x.name)?.template?.outdated;
  const label = outdated
    ? L(`更新到${p.project.name}`, `Update ${p.project.name}`)
    : L(`套用到${p.project.name}`, `Apply to ${p.project.name}`);
  return (
    <div className="sk-new-pv" aria-live="polite">
      <div className="sk-new-nm">
        <span aria-hidden="true">{p.x.icon || '📄'}</span> <b>{p.x.title}</b>
        <Category x={p.x} show />
      </div>
      <span className="muted small">
        <code>{p.x.name}</code> · v{p.x.version} · {t('內建範本')}
      </span>
      <pre className="sk-pre">{p.x.text}</pre>
      <div className="sk-new-pvf">
        <span className="muted small">{t('套用後可以先改再上架')}</span>
        <Go {...p} label={label} />
      </div>
    </div>
  );
}

function Item(p: One & { on: boolean; recommended: boolean }) {
  const select = () => {
    p.onBrowse({ selected: p.x.name });
    // 手機預覽在列表下方：捲過去
    if (matchMedia(NARROW).matches)
      requestAnimationFrame(() =>
        row.current?.closest('.sk-new-browse')?.querySelector('.sk-new-pv')?.scrollIntoView({
          block: 'nearest',
          behavior: scrollBehavior(),
        }),
      );
  };
  const row = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={row}
      className={`sk-new-item${p.on ? ' on' : ''}`}
      data-sknew-sel={p.x.name}
      role="button"
      tabIndex={0}
      aria-pressed={p.on}
      onClick={select}
      onKeyDown={e => {
        if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        select();
      }}
    >
      <Icon x={p.x} />
      <span className="sk-new-tx">
        <span className="sk-new-nm">
          <b>{p.x.title}</b>
          {p.recommended && <span className="pill-tag yellow">{t('推薦')}</span>}
          <Used {...p} />
          <Category x={p.x} show />
        </span>
        <span className="muted small">{templateShort(p.x)}</span>
      </span>
      <Go {...p} />
    </div>
  );
}

function Results(p: Props & { ranked: SkillTemplateItem[] }) {
  const { query, category, unused, selected } = p.browse;
  const q = query.trim().toLowerCase();
  const hits = p.ranked.filter(
    x =>
      (!category || categoryOf(x) === category) &&
      (!q || matchesTemplate(x, q)) &&
      (!unused || !templateUsed(p.items, p.project.id, x.name)),
  );
  const current = hits.find(x => x.name === selected) ?? hits[0];
  const recommended = new Set(p.ranked.slice(0, 3).map(x => x.name));
  return (
    <>
      <div className="sk-new-rech">
        <b>{L(`找到 ${hits.length} 個`, `${hits.length} found`)}</b>
        {!!hits.length && (
          <span className="muted small">
            {t(matchMedia(NARROW).matches ? '點一列在下方看全文' : '點一列在右邊看全文')}
          </span>
        )}
      </div>
      {!current ? (
        <p className="muted small sk-new-note">
          {t(unused ? '沒有符合的範本（已勾「只看還沒套用的」）。' : '沒有符合的範本。')}
        </p>
      ) : (
        <div className="sk-new-browse">
          <div className="sk-new-items">
            {hits.map(x => (
              <Item key={x.name} {...p} x={x} on={x === current} recommended={recommended.has(x.name)} />
            ))}
          </div>
          <Preview {...p} x={current} />
        </div>
      )}
    </>
  );
}

function Recommended(p: Props & { ranked: SkillTemplateItem[] }) {
  const roles = [...new Set((p.project.ais ?? []).map(a => a.roleKey).filter(Boolean))].map(
    key => p.project.roles?.find(o => o.key === key)?.label ?? key,
  );
  return (
    <>
      <div className="sk-new-rech">
        <b>{L(`⭐ 推薦給「${p.project.name}」`, `⭐ Recommended for ${p.project.name}`)}</b>
        <span className="muted small">
          {roles.length
            ? L(
                `依專案裡 AI 的角色挑（有 ${roles.join('、')}）`,
                `Based on the AI roles here (${roles.join(', ')})`,
              )
            : t('專案裡還沒有 AI，先列通用的')}
        </span>
      </div>
      <div className="sk-new-rows">
        {p.ranked.slice(0, 3).map(x => (
          <Row key={x.name} {...p} x={x} />
        ))}
      </div>
      <button
        type="button"
        className="sk-new-all"
        data-sknew-all
        aria-expanded="false"
        onClick={() => p.onBrowse({ all: true })}
      >
        {L(`看全部 ${p.templates.length} 個範本 ▾`, `See all ${p.templates.length} templates ▾`)}
      </button>
    </>
  );
}

export function TemplateList(p: Props) {
  const ranked = rankTemplates(p.templates, p.project);
  if (!manyTemplates(p.templates))
    return (
      <>
        <p className="sk-up-step sk-new-h">
          <b>{t('2. 從範本開始')}</b>{' '}
          <span className="muted small">{t('（建議，套用後可以先改再上架）')}</span>
        </p>
        <div className="sk-new-rows">
          {ranked.map(x => (
            <Row key={x.name} {...p} x={x} />
          ))}
        </div>
      </>
    );
  const browsing = !!(p.browse.query.trim() || p.browse.category || p.browse.all);
  return (
    <>
      <Categories {...p} browsing={browsing} />
      {browsing ? <Results {...p} ranked={ranked} /> : <Recommended {...p} ranked={ranked} />}
    </>
  );
}
