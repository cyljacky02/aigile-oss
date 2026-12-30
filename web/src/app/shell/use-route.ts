import { useLocation, useNavigate } from 'react-router-dom';
import type { MyProjects } from '../../shared/permissions/projects';
import { store } from '../../shared/auth/store';
import { parseRoute, routePath, type Page, type Route } from './logic';

const lastPageKey = (meId: string, view: string) => `aigile-project-page:${meId}:${view}`;
const REMEMBERED: Page[] = ['overview', 'messages', 'work', 'timeline', 'inbox', 'team', 'files'];
const lastPage = (meId: string, view: string): Page => {
  const saved = store.get(lastPageKey(meId, view)) as Page | null;
  return saved && REMEMBERED.includes(saved) ? saved : 'messages';
};
export function rememberPage(meId: string, view: string, page: Page) {
  if (REMEMBERED.includes(page)) store.set(lastPageKey(meId, view), page);
}

export function useShellRoute(projects: MyProjects, meId: string) {
  const location = useLocation();
  const navigate = useNavigate();
  const route = parseRoute(location.pathname, projects.all, projects.openable);
  const go = (next: Route) => void navigate(routePath(next, projects.all));
  return {
    ...route,
    /** 換所在：切專案時留在同一頁（第一層沒有看板那些頁） */
    setView: (view: string) => {
      // 從總覽點進專案：回到上次在那個專案看的頁
      const keep: Page = route.page === 'hub' ? lastPage(meId, view) : route.page;
      go({ view, page: view === 'hub' ? 'hub' : keep });
    },
    setPage: (page: Page) => go({ view: route.view, page }),
    setSection: (section: string) => go({ view: route.view, page: route.page, section }),
    goTo: (next: Route) => go(next),
    /** 第一層頁面：「我的 AI」在專案裡打開就留在那個專案 */
    goTop: (page: Page) => {
      // 專案清單還沒載入，認不出網址裡的專案：直接沿用網址，不要跳到全部專案
      const inPath = !projects.all.length && /^\/p\/[^/]+/.exec(location.pathname);
      if (page === 'myai' && inPath) return void navigate(`${inPath[0]}/my-ai`);
      const inProject = projects.mine.includes(route.view);
      go({ view: page === 'myai' && inProject ? route.view : 'hub', page });
    },
  };
}
export type ShellRoute = ReturnType<typeof useShellRoute>;
