import { expect, it } from 'vitest';
import { docs, renderSite } from './render.js';

it('every documentation link points to a published page and an unambiguous anchor', () => {
  const pages = new Map<string, Document>();
  const parser = new DOMParser();
  for (const page of [undefined, ...docs]) {
    const html = parser.parseFromString(renderSite(page, 'site.js', []), 'text/html');
    const url = new URL(html.querySelector<HTMLLinkElement>('link[rel=canonical]')!.href).pathname;
    expect(pages.has(url), url).toBe(false);
    const ids = Array.from(html.querySelectorAll('[id]'), element => element.id);
    expect(new Set(ids).size, url).toBe(ids.length);
    pages.set(url, html);
  }
  for (const [url, html] of pages) {
    for (const link of html.querySelectorAll('a[href^="/docs"], a[href^="#"], a[href^="/#"]')) {
      const href = link.getAttribute('href')!;
      const { pathname, hash } = new URL(href, 'https://autoworkflow.top' + url);
      const target = pages.get(pathname);
      expect(target, `${url} → ${href}`).toBeDefined();
      if (hash) expect(target?.getElementById(hash.slice(1)), `${url} → ${href}`).toBeTruthy();
    }
  }
});
