// 減少動態與文字欄長高：這兩項只在特定瀏覽器設定下看得到差別，用實際算出來的樣式驗證
import { expect } from '@playwright/test';
import { openApp, setup } from './board-helpers';
import { test } from './server';
import { ok, tokenLogin } from './settings-helpers';

const FLASH =
  '.msg.flash, .attention-item.flash, .dcard.flash, .sugg-row.flash, .flow-line.flash, .msg.need-me.flash, .ctile.flash, .crow.flash, .wpanel-item.flash, .focus-item.flash';

async function flashStyles(page: import('@playwright/test').Page) {
  return page.evaluate(selectors => {
    const out: Record<string, { animation: string; shadow: string }> = {};
    for (const sel of selectors.split(', ')) {
      const parts = sel.split('.').filter(Boolean);
      const el = document.createElement('div');
      el.className = parts.join(' ');
      document.body.append(el);
      const style = getComputedStyle(el);
      out[sel] = { animation: style.animationName, shadow: style.boxShadow };
      el.remove();
    }
    return out;
  }, FLASH);
}

test('減少動態：跳轉高亮不閃動、改成固定外框；沒開的人照舊閃一下', async ({ page, server }) => {
  const { token } = await setup(server);
  void token;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openApp(page, server, '/p/main/work');
  for (const [sel, v] of Object.entries(await flashStyles(page))) {
    expect(v.animation, sel).toBe('none');
    expect(v.shadow, sel).not.toBe('none');
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const [sel, v] of Object.entries(await flashStyles(page))) {
    expect(v.animation, sel).toMatch(/flash|focus-yellow/);
  }
});

test('文字欄：瀏覽器支援時由 CSS 自己長高，不靠程式量高度', async ({ page, server }) => {
  await setup(server);
  await openApp(page, server, '/p/main/work');
  const result = await page.evaluate(async () => {
    const wrap = document.createElement('div');
    wrap.className = 'rp-sec';
    wrap.innerHTML = '<textarea id="zz-ta"></textarea>';
    document.body.append(wrap);
    const area = document.getElementById('zz-ta') as HTMLTextAreaElement;
    const empty = area.getBoundingClientRect().height;
    area.value = Array.from({ length: 5 }, (_, i) => `第 ${i + 1} 行`).join('\n');
    await new Promise(r => requestAnimationFrame(() => r(null)));
    const five = area.getBoundingClientRect().height;
    area.value = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行`).join('\n');
    await new Promise(r => requestAnimationFrame(() => r(null)));
    const forty = area.getBoundingClientRect().height;
    const out = {
      supported: CSS.supports('field-sizing', 'content'),
      sizing: getComputedStyle(area).fieldSizing,
      inlineHeight: area.style.height,
      empty,
      five,
      forty,
      max: parseFloat(getComputedStyle(area).maxHeight),
    };
    wrap.remove();
    return out;
  });
  expect(result.supported).toBe(true);
  expect(result.sizing).toBe('content');
  expect(result.inlineHeight).toBe('');
  expect(result.five).toBeGreaterThan(result.empty);
  expect(result.forty).toBeGreaterThan(result.five);
  expect(result.forty).toBeLessThanOrEqual(result.max + 1);
});

test('程式庫網址欄：很長的網址自己長高到多行，改短再縮回', async ({ page, server }) => {
  const token = await server.createAdmin();
  await ok(server, token, `/api/projects/${encodeURIComponent('預設專案')}/repo`, 'PUT', {
    items: [{ name: 'Frontend', url: 'https://github.com/example/web', branch: 'main', primary: true }],
  });
  await tokenLogin(page, server, token, '/p/main/settings/repositories');
  const url = page.locator('#repo-form textarea[name=url]');
  const short = (await url.boundingBox())!.height;
  await url.fill('https://github.com/example/' + 'very-long-repository-name-'.repeat(8));
  await expect.poll(async () => (await url.boundingBox())!.height).toBeGreaterThan(short + 10);
  expect(await url.evaluate(el => (el as HTMLElement).style.height)).toBe('');
  await url.fill('https://github.com/example/web');
  await expect.poll(async () => (await url.boundingBox())!.height).toBeLessThan(short + 4);
});
