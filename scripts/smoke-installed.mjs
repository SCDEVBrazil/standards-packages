#!/usr/bin/env node
// scripts/smoke-installed.mjs <path to an INSTALLED instant-nav dist/cli.js> [expected version]
//
// Proves a package as an adopter gets it (from a packed tarball or from npm), not as the workspace builds it:
// the installed CLI must PASS a compliant app (exit 0), FAIL a page with no loading boundary (exit 1) and say
// CANNOT MEASURE for a folder that is not an app (exit 3). Run on a clean runner by ci.yml (packed tarball) and by
// publish.yml (the version just published). Exit: 0 all three behave · 1 one misbehaves · 3 cannot measure.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const [cli, expectVersion] = process.argv.slice(2);
if (!cli || !existsSync(cli)) {
  console.error(`CANNOT MEASURE: installed CLI not found: ${cli ?? '(no path given)'}`);
  process.exit(3);
}
const run = (args, cwd) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });

if (expectVersion) {
  const v = run(['--version'], process.cwd()).stdout.trim();
  if (v !== expectVersion) {
    console.error(`FAIL: installed CLI reports ${v || '(nothing)'}, expected ${expectVersion}`);
    process.exit(1);
  }
}

const PAGE = `import { Suspense } from 'react';
async function Orders() { const rows = await getOrders(); return <ul>{rows.map((r) => <li key={r}>{r}</li>)}</ul>; }
export default function Page() {
  return (<main><h1 data-shell>Orders</h1><Suspense fallback={<p>…</p>}><Orders /></Suspense></main>);
}
`;
const LAYOUT = `export default function Layout({ children }: { children: React.ReactNode }) { return <section>{children}</section>; }\n`;
const AWAITS = `export default async function Page() { const r = await fetch('https://example.com', { cache: 'no-store' }); return <main>{r.status}</main>; }\n`;
const STANDARDS = JSON.stringify({
  $schema: 'standards/v1',
  status: 'active',
  areas: { 'perf-instant-nav': { version: '1.0', mode: 'full', since: '2026-10-24', minRoutes: 1 } },
  remodel: null,
});

function app(files) {
  const root = mkdtempSync(join(tmpdir(), 'inav-smoke-'));
  const all = { 'node_modules/next/package.json': '{"name":"next","version":"16.4.3"}', 'standards.json': STANDARDS, ...files };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const cases = [
  { name: 'compliant app passes', want: 0, root: app({ 'src/app/layout.tsx': LAYOUT, 'src/app/page.tsx': PAGE }) },
  {
    name: 'page without a loading boundary fails',
    want: 1,
    // A crash also exits 1 in Node, so exit 1 alone would pass a CLI that throws on exactly the pages it exists to
    // flag (audit 2026-12-18). Require the finding itself, naming the page.
    mustSay: /LOADING_MISSING\s+src\/app\/slow\/page\.tsx/,
    root: app({ 'src/app/layout.tsx': LAYOUT, 'src/app/page.tsx': PAGE, 'src/app/slow/page.tsx': AWAITS }),
  },
  { name: 'not an app is cannot-measure', want: 3, root: app({}) },
];
let bad = 0;
for (const c of cases) {
  const r = run(['check', '--root', c.root], c.root);
  // No case may end in a stack trace: that is the CLI crashing, not measuring.
  const crashed = /^\s+at\s/m.test(r.stderr || '');
  const said = c.mustSay ? c.mustSay.test(`${r.stdout}${r.stderr}`) : true;
  const ok = r.status === c.want && !crashed && said;
  if (!ok) bad++;
  const why = `${crashed ? ' — CRASHED (stack trace)' : ''}${said ? '' : ' — the expected finding was not reported'}`;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name}: exit ${r.status} (want ${c.want})${why}${ok ? '' : `\n${r.stdout}${r.stderr}`}`);
  rmSync(c.root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
