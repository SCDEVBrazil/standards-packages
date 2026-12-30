import { statSync } from 'node:fs';
import { join, posix } from 'node:path';
import ts from 'typescript';
import { parseFile, type ParsedFile } from './ast';

const CODE = /\.[cm]?[jt]s$/;
const ENDINGS = [
  '',
  '.ts',
  '.mts',
  '.mjs',
  '.js',
  '.cjs',
  '.cts',
  '/index.ts',
  '/index.mjs',
  '/index.js',
];

/** Relative specifiers of `import`, `export … from`, `import()` and `require()`. */
function specifiers(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    const from =
      ts.isImportDeclaration(n) || ts.isExportDeclaration(n)
        ? n.moduleSpecifier
        : ts.isCallExpression(n) &&
            (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
              (ts.isIdentifier(n.expression) && n.expression.text === 'require'))
          ? n.arguments[0]
          : undefined;
    if (from && ts.isStringLiteralLike(from) && /^\.\.?\//.test(from.text)) out.push(from.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * The files a parsed file imports by a relative path, followed to the end, each once and without the file itself.
 * An import that resolves to nothing is left out: the build reports it better than this check could.
 * @param root project root
 * @param entry a file with a project-relative path
 */
export function relativeImports(root: string, entry: ParsedFile): ParsedFile[] {
  const seen = new Set([entry.file]);
  const out: ParsedFile[] = [];
  const follow = (p: ParsedFile): void => {
    for (const s of specifiers(p.sf)) {
      const base = posix.join(posix.dirname(p.file), s);
      const file = [...ENDINGS.map((e) => base + e), base.replace(/\.js$/, '.ts')].find(
        (f) => CODE.test(f) && statSync(join(root, f), { throwIfNoEntry: false })?.isFile()
      );
      if (!file || seen.has(file)) continue;
      seen.add(file);
      const next = parseFile(root, file);
      out.push(next);
      follow(next);
    }
  };
  follow(entry);
  return out;
}
