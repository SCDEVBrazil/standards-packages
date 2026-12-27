import { hasShellMarker, shellFacts } from '../scan/ast';
import { dirOf, type Rule } from './context';

/**
 * SHELL_AWAITS (SPEC P2.1, 1.0.4): with the SWITCH on, a page that awaits anything in its own body, searchParams and
 * params included, has nothing to prefetch: its marked title paints only after that await, and a click shows the
 * nearest loading file instead. The marker would pass SHELL_LESS while the page is not instant (WMS Orders,
 * 2026-12-27). A loading file that paints the real title, marked data-shell, is an honest shell, so it satisfies this.
 */
export const shellAwaits: Rule = ({ config, routes, parsed }) => {
  if (!config.switch) return [];
  const loadingAt = new Map(routes.loadings.map((f) => [dirOf(f), f]));
  const nearestLoading = (page: string): string | undefined => {
    for (let d = dirOf(page); d.length >= routes.appDir.length; d = dirOf(d)) {
      const f = loadingAt.get(d);
      if (f) return f;
    }
    return undefined;
  };
  return routes.pages.flatMap((file) => {
    const p = parsed.get(file);
    if (!p?.awaits.length) return [];
    const f = shellFacts(p);
    if (!f.suspense || !f.shellOutside) return [];
    const loading = parsed.get(nearestLoading(file) ?? '');
    if (loading && hasShellMarker(loading)) return [];
    return [
      {
        rule: 'SHELL_AWAITS' as const,
        file,
        line: p.awaits[0]!.line,
        message: `the page awaits ${[...new Set(p.awaits.map((a) => a.root))].join(', ')} before it returns, so its data-shell title is not in the prefetched shell`,
        fix: 'pass the promise down and await it inside a <Suspense> child, or paint the real title (data-shell) in the loading.tsx that covers this page',
      },
    ];
  });
};
