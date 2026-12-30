import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { CannotMeasure, scan } from '../src/index';
import { GOOD_LAYOUT, makeProject } from './helpers';

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((f) => f());
});

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const PAGE = 'src/app/a/page.tsx';
const WRAPPERS = ['@/lib/access#page'];
/** Two faults: the page waits for data, so it has no shell, and it has no loading file. */
const BODY = `async ({ searchParams }) => {
  const { q } = await searchParams;
  const rows = await listOrders(q);
  return (<main><h1 data-shell>Orders</h1><Suspense fallback={<p>…</p>}><Table rows={rows} /></Suspense></main>);
}`;
const FAULTS = ['LOADING_MISSING', 'SHELL_AWAITS'];
const IMPORT = "import { page } from '@/lib/access';\n";
const wrapped = `${IMPORT}export default page({ needs: 'orders.see' }, ${BODY});\n`;

const project = (page: string, wrappers?: unknown, files: Record<string, string> = {}) => {
  const p = makeProject({
    files: { 'src/app/layout.tsx': GOOD_LAYOUT, [PAGE]: page, ...files },
    area: { switch: true, ...(wrappers === undefined ? {} : { wrappers }) },
  });
  cleanups.push(p.done);
  return p.root;
};
const rules = (...a: Parameters<typeof project>) => scan(project(...a)).findings.map((f) => f.rule);
const refusal = (...a: Parameters<typeof project>): string => {
  const root = project(...a);
  try {
    scan(root);
  } catch (e) {
    expect(e).toBeInstanceOf(CannotMeasure);
    return (e as Error).message;
  }
  throw new Error('the check answered, although it could not read the page');
};

describe('a page the check cannot read', () => {
  it('the plain page has both faults', () => {
    expect(rules(`export default ${BODY};\n`).sort()).toEqual(FAULTS);
  });

  it('🔴 the same page in an unlisted wrapper is not a pass: file, line and wrapper are named', () => {
    expect(refusal(wrapped)).toContain(`${PAGE}:2 cannot be read: its component is wrapped in page()`);
  });

  it.runIf(existsSync(CLI))(
    '🔴 the built command exits 3 naming the file, and 1 once the wrapper is listed',
    () => {
      const run = (root: string) =>
        spawnSync(process.execPath, [CLI, 'check', '--root', root], { encoding: 'utf8' });
      const unread = run(project(wrapped));
      expect(unread.status).toBe(3);
      expect(unread.stderr).toContain(`CANNOT MEASURE: ${PAGE}:2 cannot be read`);
      expect(unread.stdout).not.toContain('PASS');
      expect(run(project(wrapped, WRAPPERS)).status).toBe(1);
    }
  );

  it('🔴 looks through a listed wrapper and finds the same faults', () => {
    const forms = [
      wrapped,
      `import { page as guard } from '@/lib/access';\nexport default guard({}, ${BODY});`,
      `import * as access from '@/lib/access';\nexport default access.page({}, ${BODY});`,
      `${IMPORT}const Orders = ${BODY};\nexport default page({}, Orders);`,
      `${IMPORT}const options = { needs: 'x' };\nconst Orders = page(options, ${BODY});\nexport default Orders;`,
      `${IMPORT}const Orders = page({}, ${BODY});\nexport { Orders as default };`,
      `${IMPORT}export default page({}, page({}, ${BODY}));`,
    ];
    for (const f of forms) expect(rules(f, WRAPPERS).sort(), f).toEqual(FAULTS);
  });

  it('a wrapped page without a fault passes', () => {
    const good = `${IMPORT}export default page({}, () => (<main><h1 data-shell>Orders</h1><Suspense fallback={<p>…</p>}><Table /></Suspense></main>));`;
    expect(rules(good, WRAPPERS)).toEqual([]);
  });

  it('a relative import is compared by its path in the project', () => {
    const rel = `import { page } from '../../lib/access';\nexport default page({}, ${BODY});`;
    expect(rules(rel, ['src/lib/access#page']).sort()).toEqual(FAULTS);
  });

  it('🔴 the same name from another module, or a local function of that name, is not the wrapper', () => {
    refusal(`import { page } from '@/lib/other';\nexport default page({}, ${BODY});`, WRAPPERS);
    refusal(`const page = (o, c) => c;\nexport default page({}, ${BODY});`, WRAPPERS);
    refusal(`import { other as page } from '@/lib/access';\nexport default page({}, ${BODY});`, WRAPPERS);
  });

  it('🔴 every other form it cannot follow is refused with its line', () => {
    const forms: [string, number][] = [
      ["export { default } from './view';", 1],
      ["import View from './view';\nexport default View;", 2],
      ['\nexport default class extends Component {}', 2],
      ['export const Page = () => null;', 1],
      ['export default { a: 1 };', 1],
      ['const a = b;\nconst b = a;\nexport default a;', 1],
      [`${IMPORT}export default page({});`, 2],
      [`${IMPORT}export default page(() => null, () => null);`, 2],
      [`${IMPORT}export default page(...parts);`, 2],
    ];
    for (const [f, line] of forms)
      expect(refusal(f, WRAPPERS), f).toContain(`${PAGE}:${line} cannot be read:`);
  });

  it('🔴 layouts and defaults count too, and every unread file is named at once', () => {
    const m = refusal(wrapped, undefined, {
      'src/app/a/layout.tsx': wrapped,
      'src/app/a/@side/default.tsx': "export { default } from '../page';",
    });
    for (const f of [PAGE, 'src/app/a/layout.tsx', 'src/app/a/@side/default.tsx'])
      expect(m).toContain(`${f}:`);
  });

  it('finds the fault of a wrapped layout', () => {
    const good = `export default function Page() { return <h1>Orders</h1>; }`;
    const layout = `${IMPORT}export default page({}, async ({ children }) => { await load(); return children; });`;
    expect(rules(good, WRAPPERS, { 'src/app/a/layout.tsx': layout })).toEqual(['LAYOUT_AWAITS_DATA']);
  });

  it('a wrappers list that is not a list of module#export is refused', () => {
    for (const w of ['@/lib/access#page', ['page'], ['@/lib/access'], [1], { a: 1 }])
      expect(refusal(wrapped, w)).toMatch(/wrappers must be a list/);
  });
});
