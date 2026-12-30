import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CannotMeasure, EXIT, type ExitCode } from '../exit-codes';
import { AREA } from '../types';
import { clerkSignInTicket } from './clerk';
import {
  classify,
  noteShells,
  remember,
  shellVisible,
  skeletonsGone,
  type Arrival,
} from './arrival';
import { summarize } from './stats';

/** `areas["perf-instant-nav"].measure` in standards.json: what to click and what "shell" and "content" mean. */
export interface MeasureConfig {
  /** Routes to measure, as they appear in a link's href (SPEC P1: the key screens). */
  routes: string[];
  /** The element whose links are clicked (soft navigations). */
  navSelector: string;
  shellSelector: string;
  skeletonSelector: string;
  /** Where Clerk's <SignIn /> lives, for the ticket hand-off. Absent ⇒ the app needs no sign-in. */
  signInPath?: string;
}

export interface MeasureOptions {
  base: string;
  runs: number;
  label: string;
  /** e-mail to sign in as (with signInPath) */
  user?: string;
  /** Clerk secret key, already read from the env file; never printed */
  secretKey?: string;
  /** Playwright browser channel; 'chrome' uses the installed Chrome (no browser download) */
  channel?: string;
  timeoutMs?: number;
  /** How long the sign-in may take before CANNOT MEASURE (default 60 s). */
  signInTimeoutMs?: number;
  /** Mints the sign-in ticket; defaults to Clerk's sign-in token API. Injectable for tests. */
  ticketFor?: (secretKey: string, email: string) => Promise<string>;
}

/** The app-origin request Clerk's Next.js SDK sends after `setActive` on sign-in (`invalidateCacheAction`). */
export interface SignInRequest {
  method: string;
  pathname: string;
  headers: Record<string, string>;
}

/**
 * The ONE write a probe lets through, and only while signing in: a Next.js Server Action POST to the sign-in page
 * itself. @clerk/nextjs (Next 15/16) calls `invalidateCacheAction()` after a sign-in and waits for it before
 * redirecting; it revalidates the router cache and changes no app data. Blocking it leaves the browser on the sign-in
 * page forever (measured 2026-11-10 on production: the session was created, the page never left /admin/sign-in).
 * Anything else — another path, a plain fetch POST, any write once measuring starts — stays blocked (SPEC P1.4).
 * @returns true when the request may pass during sign-in
 */
export function allowedDuringSignIn(req: SignInRequest, signInPath: string): boolean {
  const onSignIn = req.pathname === signInPath || req.pathname.startsWith(`${signInPath}/`);
  return req.method === 'POST' && onSignIn && Boolean(req.headers['next-action']);
}

/** A route opened from a freshly loaded page, so no earlier copy of it can exist in the browser. */
export interface FirstOpening {
  shell: ReturnType<typeof summarize>;
  content: ReturnType<typeof summarize>;
  roundTrips: number | null;
  redirected: number;
  hardNavigations: number;
}

export interface RouteResult {
  route: string;
  /**
   * The first measured click on the route, kept apart (SPEC P1.3). `arrival` says whether it really was a first
   * opening: a route that was already shown on the way to measuring another one can come back as a kept page.
   */
  cold: { shellMs: number; contentMs: number; arrival: Arrival } | null;
  /** The route opened for the first time in a document, `runs` times: what a person waits for on a new page. */
  firstOpening: FirstOpening;
  /**
   * What the warm runs below really were. With Cache Components on, Next keeps the last pages hidden and shows them
   * again, so going back and forth between two routes times a return, not an opening.
   */
  arrivals: Record<Arrival, number>;
  /** Warm runs, back and forth between two routes, as in every earlier version (comparable with older reports). */
  shell: ReturnType<typeof summarize>;
  content: ReturnType<typeof summarize>;
  /** RSC requests per warm navigation (median), i.e. round trips the click cost. */
  roundTrips: number | null;
  /** Navigations that ended somewhere else (a 307): excluded from the timings, never timed (SPEC P1.2). */
  redirected: number;
  /** Navigations that loaded a whole new page instead of a soft (client) navigation: not instant by definition. */
  hardNavigations: number;
}

export interface MeasureReport {
  $schema: 'instant-nav-measure/v1';
  label: string;
  base: string;
  runs: number;
  at: string;
  completed: boolean;
  /** Writes let through while signing in (see allowedDuringSignIn), as "METHOD /path". Empty when none. */
  allowedDuringSignIn: string[];
  results: RouteResult[];
}

/** Reads and validates the measure config from standards.json. */
export function loadMeasureConfig(root: string): MeasureConfig {
  const p = join(root, 'standards.json');
  if (!existsSync(p)) throw new CannotMeasure(`no standards.json in ${root}`);
  const area = (
    JSON.parse(readFileSync(p, 'utf8')) as {
      areas?: Record<string, { measure?: Partial<MeasureConfig> }>;
    }
  ).areas?.[AREA];
  const m = area?.measure;
  if (!m || !Array.isArray(m.routes) || m.routes.length < 2) {
    throw new CannotMeasure(
      `areas["${AREA}"].measure.routes must list at least 2 routes (navigation needs somewhere to come from)`
    );
  }
  return {
    routes: m.routes,
    navSelector: m.navSelector ?? 'nav',
    shellSelector: m.shellSelector ?? '[data-shell]',
    skeletonSelector: m.skeletonSelector ?? '[data-skeleton]',
    ...(m.signInPath ? { signInPath: m.signInPath } : {}),
  };
}

/**
 * Drives a real browser through soft navigations and times shell vs content (SPEC P1).
 * 🔴 A PROBE NEVER WRITES (P1.4): every non-GET/HEAD request to the app's own origin is aborted and the run ends
 * with CANNOT MEASURE naming it. Clerk's hand-off goes to Clerk's own origin and is not affected. The single
 * exception is Clerk's post-sign-in cache refresh, let through only while signing in (allowedDuringSignIn) and listed
 * in the report's `allowedDuringSignIn`.
 * @throws CannotMeasure when signed-in state, a selector or a link cannot be reached, or a write was attempted
 */
export async function measure(cfg: MeasureConfig, opts: MeasureOptions): Promise<MeasureReport> {
  let pw: typeof import('@playwright/test');
  try {
    pw = await import('@playwright/test');
  } catch {
    throw new CannotMeasure('@playwright/test is not installed — npm i -D @playwright/test');
  }
  const origin = new URL(opts.base).origin;
  const timeout = opts.timeoutMs ?? 20_000;
  const browser = await pw.chromium.launch({
    headless: true,
    ...(opts.channel ? { channel: opts.channel } : {}),
  });
  const writes: string[] = [];
  const report: MeasureReport = {
    $schema: 'instant-nav-measure/v1',
    label: opts.label,
    base: opts.base,
    runs: opts.runs,
    at: new Date().toISOString(),
    completed: false,
    allowedDuringSignIn: [],
    results: [],
  };
  let signingIn = false;
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    let rsc = 0;
    await page.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const sameOrigin = url.origin === origin;
      if (sameOrigin && !['GET', 'HEAD'].includes(req.method())) {
        const what = `${req.method()} ${url.pathname}`;
        if (
          signingIn &&
          cfg.signInPath &&
          allowedDuringSignIn(
            { method: req.method(), pathname: url.pathname, headers: req.headers() },
            cfg.signInPath
          )
        ) {
          report.allowedDuringSignIn.push(what);
          return route.continue();
        }
        writes.push(what);
        return route.abort('blockedbyclient');
      }
      if (
        sameOrigin &&
        (req.headers()['rsc'] === '1' || new URL(req.url()).searchParams.has('_rsc'))
      )
        rsc++;
      return route.continue();
    });
    const assertNoWrites = (): void => {
      if (writes.length) {
        throw new CannotMeasure(
          `the app tried to WRITE during a measurement (blocked): ${[...new Set(writes)].join(', ')} — a probe never writes (SPEC P1.4)`
        );
      }
    };

    if (cfg.signInPath) {
      if (!opts.secretKey || !opts.user)
        throw new CannotMeasure(
          'signInPath is set, so --user and a Clerk secret (--env) are needed'
        );
      const ticket = await (opts.ticketFor ?? clerkSignInTicket)(opts.secretKey, opts.user);
      const signInTimeout = opts.signInTimeoutMs ?? 60_000;
      signingIn = true;
      await page.goto(`${opts.base}${cfg.signInPath}?__clerk_ticket=${ticket}`, {
        waitUntil: 'domcontentloaded',
      });
      await page
        .waitForURL((u) => !u.pathname.startsWith(cfg.signInPath!), { timeout: signInTimeout })
        .catch(() => {
          const blocked = writes.length
            ? ` — blocked during sign-in: ${[...new Set(writes)].join(', ')}`
            : '';
          throw new CannotMeasure(
            `still on ${cfg.signInPath} after ${Math.round(signInTimeout / 1000)} s — the sign-in did not finish${blocked}`
          );
        });
      signingIn = false;
    } else {
      await page.goto(`${opts.base}${cfg.routes[0]}`, { waitUntil: 'domcontentloaded' });
    }
    await page.waitForSelector(`${cfg.navSelector} >> visible=true`, { timeout }).catch(() => {
      throw new CannotMeasure(
        `navSelector ${cfg.navSelector} never appeared on ${page.url()} — signed out, or the selector is wrong`
      );
    });
    assertNoWrites();

    const click = async (href: string): Promise<void> => {
      await page
        .click(`${cfg.navSelector} a[href="${href}"] >> visible=true`, { timeout })
        .catch(() => {
          throw new CannotMeasure(`no link a[href="${href}"] inside ${cfg.navSelector}`);
        });
    };
    /** Until the prefetch has landed (measured: a 250 ms wait timed the cold path as steady state). */
    const settle = async (): Promise<void> => {
      await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
      await page.waitForTimeout(400);
      // Hidden pages do not count, here and below: only what a person can see.
      await page
        .waitForFunction(skeletonsGone, cfg.skeletonSelector, { timeout: 5_000 })
        .catch(() => {});
    };
    type Timed = { s: number; c: number; trips: number; soft: boolean; arrival: Arrival };
    /** One timed click on `route` from the page that is open now; null when it ended somewhere else (a 307). */
    const timedClick = async (route: string): Promise<Timed | null> => {
      rsc = 0;
      // A marker on the current document: still there on arrival ⇒ a soft navigation; gone ⇒ the browser loaded
      // a whole new page (the link is not a Next <Link>, or the app forced it). Timed on Node's clock, because
      // the page's own performance.now() restarts on a full load (measured: a -835 ms "result").
      await page.evaluate(() => {
        (window as unknown as { __instantNav?: number }).__instantNav = 1;
      });
      await page.evaluate(noteShells, cfg.shellSelector);
      const t0 = performance.now();
      // Any navigation of the main frame, soft (history) or full: a redirect may land back where it came from, so
      // "wait until the URL changes" could hang for the whole timeout (measured: 72 s for 4 runs).
      const navigated = page
        .waitForEvent('framenavigated', { predicate: (f) => f === page.mainFrame(), timeout })
        .catch(() => {});
      await click(route);
      await navigated;
      await page.waitForURL((u) => u.pathname === route, { timeout: 1_000 }).catch(() => {});
      if (new URL(page.url()).pathname !== route) return null;
      await page.waitForFunction(shellVisible, [cfg.shellSelector, cfg.skeletonSelector], {
        timeout,
      });
      const s = Math.round(performance.now() - t0);
      await page.waitForFunction(skeletonsGone, cfg.skeletonSelector, { timeout });
      const c = Math.round(performance.now() - t0);
      const trips = rsc;
      assertNoWrites();
      const soft = await page.evaluate(
        () => (window as unknown as { __instantNav?: number }).__instantNav === 1
      );
      const arrival = await page.evaluate(classify, [cfg.shellSelector, route] as const);
      await page.evaluate(remember, [cfg.shellSelector, route] as const);
      return { s, c, trips, soft, arrival };
    };
    // The page that is open now can come back as a kept one, so it is marked like every other.
    await settle();
    await page.evaluate(remember, [cfg.shellSelector, new URL(page.url()).pathname] as const);
    for (const route of cfg.routes) {
      const from = route === cfg.routes[0] ? cfg.routes[1]! : cfg.routes[0]!;
      const warm: Timed[] = [];
      let cold: RouteResult['cold'] = null;
      let redirected = 0;
      let hardNavigations = 0;
      for (let i = 0; i <= opts.runs; i++) {
        await click(from);
        await page.waitForURL((u) => u.pathname === from, { timeout }).catch(() => {});
        await settle();
        await page.evaluate(remember, [cfg.shellSelector, from] as const);
        const r = await timedClick(route);
        if (!r) {
          redirected++; // excluded, never timed
          continue;
        }
        if (!r.soft) hardNavigations++;
        if (i === 0) cold = { shellMs: r.s, contentMs: r.c, arrival: r.arrival };
        else warm.push(r);
      }
      // First openings: a full page load of `from` before each click empties what the browser kept of earlier pages.
      const first: Timed[] = [];
      let firstRedirected = 0;
      for (let i = 0; i < opts.runs; i++) {
        await page.goto(`${opts.base}${from}`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(`${cfg.navSelector} >> visible=true`, { timeout }).catch(() => {
          throw new CannotMeasure(
            `navSelector ${cfg.navSelector} never appeared on ${from} after a full page load`
          );
        });
        await settle();
        const r = await timedClick(route);
        if (r) first.push(r);
        else firstRedirected++;
      }
      const count = (a: Arrival): number => warm.filter((r) => r.arrival === a).length;
      report.results.push({
        route,
        cold,
        firstOpening: {
          shell: summarize(first.map((r) => r.s)),
          content: summarize(first.map((r) => r.c)),
          roundTrips: summarize(first.map((r) => r.trips))?.median ?? null,
          redirected: firstRedirected,
          hardNavigations: first.filter((r) => !r.soft).length,
        },
        arrivals: { first: count('first'), return: count('return'), unknown: count('unknown') },
        shell: summarize(warm.map((r) => r.s)),
        content: summarize(warm.map((r) => r.c)),
        roundTrips: summarize(warm.map((r) => r.trips))?.median ?? null,
        redirected,
        hardNavigations,
      });
    }
    report.completed = true;
    return report;
  } finally {
    await browser.close();
  }
}

/** Per route, a first opening and a return, each with shell and content: never one number for both. */
export function renderMeasure(r: MeasureReport): string {
  const ms = (x: { median: number; min: number; max: number } | null) =>
    x ? `${String(x.median).padStart(5)} ms (${x.min}–${x.max})` : '   n/a';
  const extra = (x: { redirected: number; hardNavigations: number }) =>
    (x.redirected ? `   ${x.redirected} redirected (excluded)` : '') +
    (x.hardNavigations ? `   ${x.hardNavigations} FULL page loads (not soft navigations)` : '');
  const kind = (a: Arrival) =>
    a === 'return' ? ' (a return)' : a === 'unknown' ? ' (cannot tell first from return)' : '';
  const lines = r.results.flatMap((x) => {
    const n = x.arrivals;
    const warm =
      [
        n.return ? `${n.return} kept pages shown again` : '',
        n.first ? `${n.first} drawn again` : '',
        n.unknown ? `${n.unknown} cannot tell (no shell marker of its own on the page)` : '',
      ]
        .filter(Boolean)
        .join(', ') || 'none timed';
    const f = x.firstOpening;
    return [
      `  ${x.route}`,
      `    first opening  shell ${ms(f.shell)}   content ${ms(f.content)}   trips ${f.roundTrips ?? 'n/a'}${extra(f)}`,
      `    return         shell ${ms(x.shell)}   content ${ms(x.content)}   trips ${x.roundTrips ?? 'n/a'}   [${warm}]${extra(x)}`,
      ...(x.cold
        ? [`    first click    ${x.cold.shellMs}/${x.cold.contentMs} ms${kind(x.cold.arrival)}`]
        : []),
    ];
  });
  return [
    `measure "${r.label}" on ${r.base} — ${r.runs} runs of each kind per route`,
    ...lines,
  ].join('\n');
}

const value = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function envValue(file: string, key: string): string | undefined {
  if (!existsSync(file)) throw new CannotMeasure(`env file ${file} does not exist`);
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (line.startsWith(`${key}=`))
      return line
        .slice(key.length + 1)
        .replace(/^["']|["']$/g, '')
        .trim();
  }
  return undefined;
}

/**
 * `instant-nav measure --base <url> [--runs 5] [--label x] [--user <email>] [--env <file>] [--channel chrome]
 *  [--root <dir>] [--json]` — writes `standards/perf/measure-<label>.json`. Exit 0 measured · 3 cannot measure.
 */
export async function runMeasure(args: string[]): Promise<ExitCode> {
  const root = value(args, '--root') ?? process.cwd();
  const base = value(args, '--base');
  if (!base) {
    process.stderr.write('instant-nav measure: --base <url> is required\n');
    return EXIT.USAGE;
  }
  const runs = Number(value(args, '--runs') ?? 5);
  if (!Number.isInteger(runs) || runs < 3) {
    process.stderr.write(
      'instant-nav measure: --runs must be an integer >= 3 (one run is never a result)\n'
    );
    return EXIT.USAGE;
  }
  const label = value(args, '--label') ?? 'run';
  const envFile = value(args, '--env');
  const secretKey = envFile ? envValue(join(root, envFile), 'CLERK_SECRET_KEY') : undefined;
  const user = value(args, '--user');
  const channel = value(args, '--channel');
  const report = await measure(loadMeasureConfig(root), {
    base: base.replace(/\/$/, ''),
    runs,
    label,
    ...(user ? { user } : {}),
    ...(secretKey ? { secretKey } : {}),
    ...(channel ? { channel } : {}),
  });
  const dir = join(root, 'standards', 'perf');
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `measure-${label.replace(/[^\w.-]/g, '_')}.json`);
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(
    args.includes('--json')
      ? `${JSON.stringify(report, null, 2)}\n`
      : `${renderMeasure(report)}\nwrote ${out}\n`
  );
  return EXIT.PASS;
}
