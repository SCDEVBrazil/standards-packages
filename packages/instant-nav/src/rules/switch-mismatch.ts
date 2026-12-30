import ts from 'typescript';
import { CannotMeasure } from '../exit-codes';
import { lineOf, unwrap, type ParsedFile } from '../scan/ast';
import type { Rule } from './context';

const WRAPPER = 'withInstantNav';
const KEY = 'cacheComponents';

/** A setting read from next.config: `null` when only running the file would tell. */
interface Setting {
  on: boolean | null;
  file: string;
  line: number;
  what: string;
}

const nameOf = (n: ts.PropertyName | ts.BindingName): string | null =>
  ts.isIdentifier(n) || ts.isStringLiteralLike(n) ? n.text : null;

/** Top-level `const x = …` values. A `let` may change later, so it is not followed. */
function constants(sf: ts.SourceFile): Map<string, ts.Expression> {
  const out = new Map<string, ts.Expression>();
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const d of st.declarationList.declarations)
      if (ts.isIdentifier(d.name) && d.initializer) out.set(d.name.text, d.initializer);
  }
  return out;
}

/** The names `withInstantNav` goes by in this file: an import or a require may rename it. */
function wrapperNames(sf: ts.SourceFile): Set<string> {
  const names = new Set([WRAPPER]);
  const visit = (n: ts.Node): void => {
    if (
      (ts.isImportSpecifier(n) || ts.isBindingElement(n)) &&
      n.propertyName &&
      ts.isIdentifier(n.name) &&
      nameOf(n.propertyName as ts.PropertyName) === WRAPPER
    )
      names.add(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return names;
}

/** Every place in one file that turns Cache Components on or off. */
function settings({ sf, file }: ParsedFile): Setting[] {
  const consts = constants(sf);
  const wrappers = wrapperNames(sf);
  const value = (e: ts.Expression | undefined, depth = 0): ts.Expression | undefined => {
    const x = e && unwrap(e);
    return x && ts.isIdentifier(x) && depth < 5 && consts.has(x.text)
      ? value(consts.get(x.text), depth + 1)
      : x;
  };
  const bool = (e: ts.Expression | undefined): boolean | null => {
    const x = value(e);
    if (x?.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (x?.kind === ts.SyntaxKind.FalseKeyword) return false;
    return null;
  };
  const out: Setting[] = [];
  const add = (n: ts.Node, on: boolean | null, what: string): void => {
    out.push({ on, file, line: lineOf(sf, n), what });
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression);
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee) && callee.name.text === WRAPPER
          ? WRAPPER
          : '';
      if (wrappers.has(name)) {
        const opts = value(n.arguments[1]);
        const prop =
          opts && ts.isObjectLiteralExpression(opts)
            ? opts.properties.find((p) => p.name && nameOf(p.name as ts.PropertyName) === 'switch')
            : undefined;
        const init = prop && ts.isPropertyAssignment(prop) ? prop.initializer : undefined;
        add(n, bool(init), `the switch option of ${WRAPPER}()`);
      }
    } else if (ts.isPropertyAssignment(n) && nameOf(n.name) === KEY) {
      add(n, bool(n.initializer), KEY);
    } else if (ts.isShorthandPropertyAssignment(n) && n.name.text === KEY) {
      add(n, bool(n.name), KEY);
    } else if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(n.left) &&
      n.left.name.text === KEY
    ) {
      add(n, bool(n.right), KEY);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * SWITCH_MISMATCH: standards.json and next.config must agree on whether the SWITCH is on. Several rules run only when
 * standards.json says it is, so an app that is on in next.config alone passes a check that never looked, and one that
 * is on in standards.json alone is held to rules for something it does not have.
 * Read from the source, without running it: a value that only exists at run time is CANNOT MEASURE. Files that
 * next.config imports by a relative path are read too; a package or a path alias is not followed.
 */
export const switchMismatch: Rule = ({ config, nextConfig, nextConfigImports }) => {
  const found = nextConfig ? [nextConfig, ...nextConfigImports].flatMap(settings) : [];
  const on = found.find((s) => s.on === true);
  const unread = found.find((s) => s.on === null);
  if (!on && unread) {
    throw new CannotMeasure(
      `${unread.file}:${unread.line} ${unread.what} is not a plain true or false, so the check cannot tell whether ` +
        'the switch is on; write the value itself (or a const in the same file)'
    );
  }
  if (Boolean(on) === config.switch) return [];
  return [
    on
      ? {
          rule: 'SWITCH_MISMATCH',
          file: on.file,
          line: on.line,
          message:
            'Cache Components are on here, but standards.json does not say "switch": true, so the rules for a switched-on app did not run',
          fix: 'set "switch": true for this area in standards.json and run the check again; or, if the app should not be switched on yet, turn it off here',
        }
      : {
          rule: 'SWITCH_MISMATCH',
          file: found[0]?.file ?? nextConfig?.file ?? 'standards.json',
          line: found[0]?.line ?? 1,
          message: `standards.json says "switch": true, but ${nextConfig ? 'next.config does not turn Cache Components on' : 'there is no next.config'}`,
          fix: 'wrap the config in withInstantNav(config, { switch: true }); or, if the app is not switched on, set "switch": false in standards.json',
        },
  ];
};
