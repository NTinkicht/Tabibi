import { expect, type Page } from '@playwright/test';

// TAB-P0-14 shared structural accessibility audit, used by the public and the
// staff locale x viewport matrices so both hold pages to identical invariants.
export interface Audit {
  overflow: boolean;
  mains: number;
  h1s: number;
  unnamed: string[];
}

// Runs in the page. Accessible name = aria-label, aria-labelledby target text,
// associated <label>, visible text, alt/title, or a named image/svg child.
export function auditDocument(): Audit {
  const visible = (el: Element) => {
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden';
  };
  const text = (el: Element | null) => (el?.textContent ?? '').trim();
  const nameOf = (el: Element): string => {
    const aria = el.getAttribute('aria-label')?.trim();
    if (aria) return aria;
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const joined = by
        .split(/\s+/)
        .map((id) => text(document.getElementById(id)))
        .join(' ')
        .trim();
      if (joined) return joined;
    }
    const labels = (el as HTMLInputElement).labels;
    if (labels && labels.length) {
      const t = Array.from(labels).map(text).join(' ').trim();
      if (t) return t;
    }
    // Option text never names a select, and textarea content is its value, so
    // visible-text naming is limited to buttons, links and role=button/link.
    const tag = el.tagName.toLowerCase();
    if (tag !== 'select' && tag !== 'textarea' && tag !== 'input' && text(el))
      return text(el);
    const title = el.getAttribute('title')?.trim();
    if (title) return title;
    const img = el.querySelector('img[alt]');
    if (img?.getAttribute('alt')?.trim()) return 'img';
    return '';
  };
  const controls = Array.from(
    document.querySelectorAll(
      'button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=link]',
    ),
  ).filter(visible);
  return {
    overflow:
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
    mains: document.querySelectorAll('main, [role=main]').length,
    h1s: Array.from(document.querySelectorAll('h1')).filter(visible).length,
    unnamed: controls
      .filter((el) => !nameOf(el))
      .map((el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}`),
  };
}

export async function expectAccessible(page: Page) {
  const audit = await page.evaluate(auditDocument);
  expect(audit.overflow, 'horizontal page overflow').toBe(false);
  expect(audit.mains, 'main landmarks').toBe(1);
  expect(audit.h1s, 'visible h1 headings').toBeGreaterThanOrEqual(1);
  expect(audit.unnamed, 'controls without an accessible name').toEqual([]);
}
