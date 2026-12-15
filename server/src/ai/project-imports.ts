import * as ts from 'typescript';
import { type ProjectFile } from './generation.types';

interface LocalReference { path: string; line: number }

// Parse source without executing it. Text inside comments, strings and child
// process scripts is not an import belonging to the containing source file.
export function localModuleReferences(file: ProjectFile): LocalReference[] {
  const references: LocalReference[] = [];
  const add = (path: string, position: number) => {
    if (path.startsWith('.')) references.push({ path, line: file.content.slice(0, position).split('\n').length });
  };
  const script = (content: string, offset: number, kind: ts.ScriptKind) => {
    const source = ts.createSourceFile(file.path, content, ts.ScriptTarget.Latest, true, kind);
    const literal = (node: ts.Node | undefined) => {
      if (node && ts.isStringLiteralLike(node)) add(node.text, offset + node.getStart(source));
    };
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal(node.moduleSpecifier);
      else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) literal(node.moduleReference.expression);
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) literal(node.argument.literal);
      else if (ts.isCallExpression(node)) {
        const expression = node.expression;
        if (expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(expression) && expression.text === 'require') ||
            (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression) &&
              expression.expression.text === 'require' && expression.name.text === 'resolve')) literal(node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  };
  const style = (content: string, offset: number) => {
    // Consume comments and ordinary strings as whole tokens before looking for
    // @import. A CSS content value containing example code is not an import.
    const tokens = /\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|@import\s+(?:url\(\s*)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;)]+))/gi;
    for (const match of content.matchAll(tokens)) {
      const path = match[1] ?? match[2] ?? match[3];
      if (path) add(path, offset + match.index!);
    }
  };
  if (file.path.endsWith('.vue')) {
    for (const match of file.content.matchAll(/<(script|style)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)) {
      const offset = match.index! + match[0].indexOf('>') + 1;
      if (match[1]!.toLowerCase() === 'style') style(match[3]!, offset);
      else {
        const lang = /\blang\s*=\s*['"]([jt]sx?)['"]/i.exec(match[2]!)?.[1]?.toLowerCase();
        const kinds: Record<string, ts.ScriptKind> = { ts: ts.ScriptKind.TS, tsx: ts.ScriptKind.TSX, js: ts.ScriptKind.JS, jsx: ts.ScriptKind.JSX };
        script(match[3]!, offset, kinds[lang ?? 'js']!);
      }
    }
  } else if (file.path.endsWith('.css')) style(file.content, 0);
  else if (/\.[cm]?[jt]sx?$/.test(file.path)) {
    const kind = /\.tsx$/.test(file.path) ? ts.ScriptKind.TSX : /\.jsx$/.test(file.path) ? ts.ScriptKind.JSX :
      /\.[cm]?js$/.test(file.path) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    script(file.content, 0, kind);
  }
  return references;
}
