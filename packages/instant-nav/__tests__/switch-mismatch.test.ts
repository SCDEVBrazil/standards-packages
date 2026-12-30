import { afterEach, describe, expect, it } from 'vitest';
import { CannotMeasure, judge, scan } from '../src/index';
import { GOOD_LAYOUT, GOOD_PAGE, makeProject, type ProjectSpec } from './helpers';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));

const project = (
  config: string | null,
  area: Record<string, unknown>,
  name = 'next.config.ts',
  extra: ProjectSpec['files'] = {}
) => {
  const files: ProjectSpec['files'] = {
    'src/app/layout.tsx': GOOD_LAYOUT,
    'src/app/a/page.tsx': GOOD_PAGE,
    ...(config === null ? {} : { [name]: config }),
    ...extra,
  };
  const p = makeProject({ files, area, matchingConfig: false });
  cleanups.push(p.done);
  return p.root;
};
const findings = (config: string | null, area: Record<string, unknown>, name?: string) =>
  scan(project(config, area, name)).findings;
const rules = (...a: Parameters<typeof findings>) => findings(...a).map((f) => f.rule);

const wrap = (opts: string, inner = '{}') =>
  `import { withInstantNav } from '@scdevbrazil/instant-nav';\nexport default withInstantNav(${inner}, ${opts});\n`;
const ON = { switch: true };
const OFF = { switch: false };

describe('SWITCH_MISMATCH', () => {
  it('quiet when both say on, and when both say off', () => {
    expect(rules(wrap('{ switch: true }'), ON)).toEqual([]);
    expect(rules(wrap('{ switch: false }'), OFF)).toEqual([]);
    expect(rules(wrap('{ switch: false }'), {})).toEqual([]);
    expect(rules(null, {})).toEqual([]);
  });

  it('🔴 on in next.config, not in standards.json: the rules that need the switch never ran', () => {
    const [f, ...rest] = findings(wrap('{ switch: true }'), OFF);
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ rule: 'SWITCH_MISMATCH', file: 'next.config.ts', line: 2 });
    expect(f!.fix).toMatch(/standards\.json/);
    expect(rules(wrap('{ switch: true }'), {})).toEqual(['SWITCH_MISMATCH']);
  });

  it('🔴 on in standards.json, off in next.config', () => {
    expect(rules(wrap('{ switch: false }'), ON)).toEqual(['SWITCH_MISMATCH']);
    expect(rules('export default {};', ON)).toEqual(['SWITCH_MISMATCH']);
    expect(findings(null, ON)).toMatchObject([
      { rule: 'SWITCH_MISMATCH', file: 'standards.json', line: 1 },
    ]);
  });

  it('🔴 "true" as text in standards.json is not on', () => {
    expect(rules(wrap('{ switch: true }'), { switch: 'true' })).toEqual(['SWITCH_MISMATCH']);
  });

  it('cacheComponents set by hand counts as on, with or without the wrapper', () => {
    expect(rules('export default { cacheComponents: true };', OFF)).toEqual(['SWITCH_MISMATCH']);
    expect(rules(wrap('{ switch: false }', '{ cacheComponents: true }'), OFF)).toEqual([
      'SWITCH_MISMATCH',
    ]);
    expect(rules('export default { cacheComponents: true };', ON)).toEqual([]);
    expect(rules('export default { cacheComponents: false };', OFF)).toEqual([]);
  });

  it('reads the usual ways to write it', () => {
    const renamed = `import { withInstantNav as wrap } from '@scdevbrazil/instant-nav';\nexport default wrap({}, { 'switch': true } as const);`;
    const space = `import * as nav from '@scdevbrazil/instant-nav';\nexport default nav.withInstantNav({}, ({ switch: true }));`;
    const named = `import { withInstantNav } from '@scdevbrazil/instant-nav';\nconst on = true;\nconst options = { switch: on };\nexport default withInstantNav({}, options);`;
    for (const cfg of [renamed, space, named]) {
      expect(rules(cfg, ON)).toEqual([]);
      expect(rules(cfg, OFF)).toEqual(['SWITCH_MISMATCH']);
    }
    const cjs = `const { withInstantNav } = require('@scdevbrazil/instant-nav');\nmodule.exports = withInstantNav({}, { switch: true });`;
    expect(rules(cjs, OFF, 'next.config.js')).toEqual(['SWITCH_MISMATCH']);
    expect(rules(wrap('{ switch: true }'), ON, 'next.config.mts')).toEqual([]);
  });

  it('🔴 the wrapper may sit in a file that next.config imports, directly or through another one', () => {
    const layer = `import { withInstantNav } from '@scdevbrazil/instant-nav';\nexport default (_phase, config) =>\n  withInstantNav(config, { switch: true });`;
    const direct = `import layer from './scripts/layer.mjs';\nexport default (phase) => layer(phase, {});`;
    const through = `import { layers } from './scripts/layers';\nexport default (phase) => layers.reduce((c, l) => l(phase, c), {});`;
    const extra = {
      'scripts/layer.mjs': layer,
      'scripts/layers.ts': `import '../next.config';\nexport { default as one } from './layer.mjs';\nexport const layers = [];`,
    };
    for (const cfg of [direct, through]) {
      expect(scan(project(cfg, ON, 'next.config.ts', extra)).findings).toEqual([]);
      expect(scan(project(cfg, OFF, 'next.config.ts', extra)).findings).toMatchObject([
        { rule: 'SWITCH_MISMATCH', file: 'scripts/layer.mjs', line: 3 },
      ]);
    }
  });

  it('a comment or a text that mentions it is not a setting', () => {
    const cfg = `// withInstantNav(config, { switch: true })\nconst note = 'cacheComponents: true';\nexport default { env: { note } };`;
    expect(rules(cfg, OFF)).toEqual([]);
  });

  it('🔴 a setting that only exists when it runs is CANNOT MEASURE, named with its line', () => {
    for (const cfg of [
      wrap("{ switch: process.env.FAST === '1' }"),
      wrap('options()'),
      wrap('{ ...shared }'),
      `export default { cacheComponents: process.env.FAST === '1' };`,
      `import { withInstantNav } from '@scdevbrazil/instant-nav';\nlet on = false;\non = true;\nexport default withInstantNav({}, { switch: on });`,
    ]) {
      const root = project(cfg, OFF);
      expect(() => scan(root)).toThrow(CannotMeasure);
      expect(() => scan(root)).toThrow(/next\.config\.ts:\d+/);
    }
  });

  it('blocks in ratchet mode too, unless it was on the debt list', () => {
    const root = project(wrap('{ switch: true }'), OFF);
    expect(judge(root, scan(root)).code).toBe(1);
  });
});
