/**
 * What a navigation showed: a page opened for the first time, a page the browser had kept hidden and showed again, or
 * something the probe cannot tell apart. The functions below run INSIDE the page, so each must stand alone.
 */
export type Arrival = 'first' | 'return' | 'unknown';

type Marked = Element & { __instantNavRoute?: string };
type Noted = Window & { __instantNavBefore?: Element[] };

/** Before a click: the shell elements a person can see now. The ones still there afterwards belong to the layout. */
export const noteShells = (shell: string): void => {
  (window as Noted).__instantNavBefore = [...document.querySelectorAll(shell)].filter((e) =>
    e.checkVisibility()
  );
};

/** After an arrival: marks the visible shell elements with their route, on the element itself (nothing is rendered). */
export const remember = ([shell, route]: readonly [string, string]): void => {
  for (const e of document.querySelectorAll(shell))
    if (e.checkVisibility()) (e as Marked).__instantNavRoute = route;
};

/**
 * On arrival: an element that was not visible before the click and carries this route's mark is the same element as
 * last time, so the page was kept. Without the mark it is new. No such element: cannot tell.
 */
export const classify = ([shell, route]: readonly [string, string]): Arrival => {
  const before = (window as Noted).__instantNavBefore ?? [];
  const own = [...document.querySelectorAll(shell)].filter(
    (e) => e.checkVisibility() && !before.includes(e)
  );
  if (!own.length) return 'unknown';
  return own.some((e) => (e as Marked).__instantNavRoute === route) ? 'return' : 'first';
};

/** A shell or skeleton element is visible. */
export const shellVisible = (selectors: string[]): boolean =>
  selectors.some((s) => [...document.querySelectorAll(s)].some((e) => e.checkVisibility()));

/** No visible skeleton is left. One inside a hidden page does not count: nobody is waiting for it. */
export const skeletonsGone = (skeleton: string): boolean =>
  ![...document.querySelectorAll(skeleton)].some((e) => e.checkVisibility());
