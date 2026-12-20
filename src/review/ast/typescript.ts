import type tsType from "typescript";
import { loadTypescript } from "./load-typescript.js";
import type { Declaration, ParsedSource } from "./types.js";

export function parseTypeScript(path: string, content: string): ParsedSource | undefined {
  const ts = loadTypescript();
  if (!ts) return undefined;

  const file = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  const topLevel: Declaration[] = [];
  const nested: Declaration[] = [];
  const visit = (node: tsType.Node) => {
    if (
      ts.isImportDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      (ts.isExportDeclaration(node) && node.moduleSpecifier)
    ) {
      imports.push(node.getText(file));
      return;
    }
    if (ts.isVariableStatement(node) && ts.isSourceFile(node.parent)) {
      const { flags, declarations } = node.declarationList;
      const kind = flags & ts.NodeFlags.Const ? "const" : flags & ts.NodeFlags.Let ? "let" : "var";
      const sharedPrefix =
        declarations.length > 1
          ? { from: node.getStart(file), to: declarations[0]!.getStart(file) }
          : undefined;
      for (const declaration of declarations) {
        // A shared statement has no separate statement span for each declarator.
        const span = declarations.length === 1 ? node : declaration;
        topLevel.push({
          name: declaration.name.getText(file),
          kind,
          from: span.getStart(file),
          to: span.getEnd(),
          ...(sharedPrefix && { sharedPrefix }),
        });
      }
    } else {
      const named = namedDeclaration(ts, node);
      if (named) {
        const declarations = ts.isSourceFile(node.parent) ? topLevel : nested;
        declarations.push({ ...named, from: node.getStart(file), to: node.getEnd() });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  // Methods in one class must not consume the excerpt budget before later module exports.
  return { imports, declarations: topLevel.concat(nested) };
}

function namedDeclaration(ts: typeof tsType, node: tsType.Node) {
  const named = (kind: string, name: tsType.DeclarationName | undefined) =>
    name && ts.isIdentifier(name) ? { name: name.text, kind } : undefined;
  if (ts.isFunctionDeclaration(node)) return named("function", node.name);
  if (ts.isClassDeclaration(node)) return named("class", node.name);
  if (ts.isInterfaceDeclaration(node)) return named("interface", node.name);
  if (ts.isTypeAliasDeclaration(node)) return named("type", node.name);
  if (ts.isEnumDeclaration(node)) return named("enum", node.name);
  if (ts.isMethodDeclaration(node)) return named("method", node.name);
  if (ts.isPropertyDeclaration(node)) return named("property", node.name);
  return undefined;
}
