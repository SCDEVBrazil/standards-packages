import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCommand } from '../src/commands';
import { CannotMeasure, judge, scan } from '../src/index';
import { GOOD_LAYOUT, GOOD_PAGE, makeProject } from './helpers';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));

const WIDE = `import { Suspense } from 'react';\nexport default function Page() { return (<Suspense fallback={null}><X /></Suspense>); }`;
const BASELINE = 'standards/baseline/perf-instant-nav.json';

/**
 * An npm-workspaces monorepo: `next` is hoisted to <repo>/node_modules, the app lives in <repo>/apps/tms
 * with its own standards.json and src/, and git's root is <repo> (reported 2026-12-18, Dar-Us move rehearsal 1.6).
 */
function monorepo(mode: 'full' | 'ratchet', extra: Record<string, string> = {}) {
  const p = makeProject({
    files: { 'src/app/layout.tsx': GOOD_LAYOUT, 'src/app/page.tsx': GOOD_PAGE, ...extra },
    area: { mode },
  });
  cleanups.push(p.done);
  const app = join(p.root, 'apps', 'tms');
  mkdirSync(app, { recursive: true });
  renameSync(join(p.root, 'src'), join(app, 'src'));
  renameSync(join(p.root, 'standards.json'), join(app, 'standards.json'));
  return { repo: p.root, app };
}

describe('npm-workspaces monorepo (next hoisted to the repo root)', () => {
  it('finds the hoisted next by walking up from the app folder', () => {
    const { app } = monorepo('full');
    const v = judge(app, scan(app));
    expect(v.code).toBe(0);
  });

  it('is still CANNOT MEASURE when next is installed nowhere above the app', () => {
    const { repo, app } = monorepo('full');
    rmSync(join(repo, 'node_modules'), { recursive: true, force: true });
    expect(() => scan(app)).toThrow(CannotMeasure);
  });

  it('stops at the repository root: a next installed ABOVE the repo is not used (1.0.3)', () => {
    const { repo, app } = monorepo('full');
    // The "repo" is now apps/ (it has .git); next sits one level above it, outside the repo.
    mkdirSync(join(repo, 'apps', '.git'));
    expect(() => scan(app)).toThrow(CannotMeasure);
  });

  it('--staged-baseline reads the app baseline when git\'s root is the repo, not the app', async () => {
    const { repo, app } = monorepo('ratchet', { 'src/app/a/page.tsx': WIDE });
    expect(await runCommand('baseline', ['--root', app], () => {})).toBe(0);
    const git = (...a: string[]) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' });
    git('init', '-q');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base');
    const b = JSON.parse(readFileSync(join(app, BASELINE), 'utf8'));
    b.entries.push({ rule: 'SHELL_LESS', file: 'src/app/zzz/page.tsx' });
    b.count = b.entries.length;
    writeFileSync(join(app, BASELINE), JSON.stringify(b));
    git('add', join('apps', 'tms', BASELINE).replace(/\\/g, '/'));
    const v = judge(app, scan(app), { stagedBaseline: true });
    expect(v.handAdded).toEqual([{ rule: 'SHELL_LESS', file: 'src/app/zzz/page.tsx' }]);
    expect(v.code).toBe(1);
  });
});
