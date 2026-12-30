import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { measure, renderMeasure, type MeasureConfig, type MeasureReport } from '../src/index';

/** How long a page's data takes when the page is really opened. */
const DATA_MS = 250;

/**
 * A small client-side app with the behaviours a Next.js app shows with Cache Components on or off. The first part of
 * the path picks one:
 * - keep:  a page left behind stays in the document, hidden, and is shown again as it was;
 * - fresh: a page left behind is thrown away and drawn again;
 * - stuck: like keep, and a hidden page still holds a skeleton (it was left before all its data came);
 * - frame: the only marked element belongs to the layout, which never goes away.
 */
const app = (mode: string) => `<!doctype html><html><body>
<nav><a href="/${mode}/a">A</a><a href="/${mode}/b">B</a></nav>
${mode === 'frame' ? '<header data-shell>Layout</header>' : ''}<main></main>
<script>
const mode = '${mode}', main = document.querySelector('main'), pages = {};
const skeleton = () => { const d = document.createElement('div'); d.dataset.skeleton = ''; d.textContent = 'loading'; return d; };
function show(path) {
  for (const [p, el] of Object.entries(pages)) {
    if (p === path) continue;
    if (mode === 'keep' || mode === 'stuck') {
      el.style.display = 'none';
      if (mode === 'stuck' && !el.querySelector('[data-skeleton]')) el.append(skeleton());
    } else { el.remove(); delete pages[p]; }
  }
  if (pages[path]) {
    pages[path].style.display = '';
    pages[path].querySelectorAll('[data-skeleton]').forEach((s) => s.remove());
    return;
  }
  const el = document.createElement('section');
  const h = document.createElement('h1');
  if (mode !== 'frame') h.dataset.shell = '';
  h.textContent = path;
  const s = skeleton();
  el.append(h, s);
  setTimeout(() => s.remove(), ${DATA_MS});
  pages[path] = el;
  // Last in the document: the hidden pages come first, and must not be mistaken for the visible one.
  main.append(el);
}
document.querySelector('nav').addEventListener('click', (e) => {
  const a = e.target.closest('a'); if (!a) return;
  e.preventDefault(); history.pushState({}, '', a.href); show(location.pathname);
});
show(location.pathname);
</script></body></html>`;

let server: Server;
let base = '';
beforeAll(async () => {
  server = createServer((req, res) => {
    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(app((req.url ?? '/').split('/')[1] ?? ''));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const run = (mode: string): Promise<MeasureReport> => {
  const cfg: MeasureConfig = {
    routes: [`/${mode}/a`, `/${mode}/b`],
    navSelector: 'nav',
    shellSelector: '[data-shell]',
    skeletonSelector: '[data-skeleton]',
  };
  return measure(cfg, { base, runs: 3, label: 't', channel: 'chrome', timeoutMs: 8_000 });
};

describe('measure tells a first opening from a return (real Chrome, local server)', () => {
  it('🔴 kept pages: the return is quick, the first opening still shows what the data costs', async () => {
    const r = await run('keep');
    for (const x of r.results) {
      expect(x.arrivals).toEqual({ first: 0, return: 3, unknown: 0 });
      expect(x.content!.median).toBeLessThan(DATA_MS);
      expect(x.firstOpening.content!.n).toBe(3);
      expect(x.firstOpening.content!.min).toBeGreaterThanOrEqual(DATA_MS - 30);
      expect(x.firstOpening.hardNavigations).toBe(0);
    }
    const text = renderMeasure(r);
    expect(text).toMatch(/first opening/);
    expect(text).toMatch(/return/);
  }, 120_000);

  it('🔴 the first visit in the browser says when it was a return after all', async () => {
    const r = await run('keep');
    // The run starts on /a, so the first click back to it shows a kept page. /b is opened after a full page load.
    expect(r.results.map((x) => x.cold!.arrival)).toEqual(['return', 'first']);
  }, 120_000);

  it('pages drawn again are never called a return', async () => {
    const r = await run('fresh');
    for (const x of r.results) {
      expect(x.arrivals).toEqual({ first: 3, return: 0, unknown: 0 });
      expect(x.cold!.arrival).toBe('first');
      expect(x.content!.min).toBeGreaterThanOrEqual(DATA_MS - 30);
    }
  }, 120_000);

  it('🔴 a skeleton inside a hidden page does not hold the content time up', async () => {
    const r = await run('stuck');
    expect(r.completed).toBe(true);
    for (const x of r.results) expect(x.content!.median).toBeLessThan(DATA_MS);
  }, 120_000);

  it('🔴 only the layout is marked: it says it cannot tell, and does not guess', async () => {
    const r = await run('frame');
    for (const x of r.results) expect(x.arrivals).toEqual({ first: 0, return: 0, unknown: 3 });
    expect(renderMeasure(r)).toMatch(/cannot tell/);
  }, 120_000);
});
