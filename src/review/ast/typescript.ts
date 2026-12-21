import type tsType from "typescript";
import { loadTypescript } from "./load-typescript.js";
import { declaredExports } from "./module-bindings.js";
import type { Declaration, ParsedSource } from "./types.js";

export function parseTypeScript(path: string, content: string): ParsedSource | undefined {
  const ts = loadTypescript();
  if (!ts) return undefined;

  const file = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  const exportTargets = new Map<string, string>();
  const imported = importedNames(ts, file);
  for (const statement of file.statements) {
    for (const binding of declaredExports(ts, statement)) {
      const name = binding.kind === "default" ? "default" : binding.name;
      exportTargets.set(name, JSON.stringify(["declaration", statement.kind, binding.name]));
    }
  }
  const topLevel: Declaration[] = [];
  const nested: Declaration[] = [];
  const visit = (node: tsType.Node) => {
    if (ts.isExportDeclaration(node) && ts.isSourceFile(node.parent)) {
      const source =
        node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
          ? node.moduleSpecifier.text
          : null;
      const clause = node.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          const original = element.propertyName?.text ?? element.name.text;
          exportTargets.set(
            element.name.text,
            JSON.stringify([
              "named",
              source === null ? (imported.get(original) ?? original) : original,
              source,
              node.isTypeOnly || element.isTypeOnly,
            ]),
          );
        }
      } else if (clause && ts.isNamespaceExport(clause)) {
        exportTargets.set(clause.name.text, JSON.stringify(["namespace", source, node.isTypeOnly]));
      }
    } else if (
      ts.isExportAssignment(node) &&
      !node.isExportEquals &&
      ts.isSourceFile(node.parent)
    ) {
      // A default expression captures the value. A named export alias stays live.
      exportTargets.set(
        "default",
        JSON.stringify([
          "expression",
          ts.isIdentifier(node.expression)
            ? (imported.get(node.expression.text) ?? node.expression.text)
            : node.expression.getText(file),
        ]),
      );
    }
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
      let sharedPrefix: Declaration["sharedPrefix"];
      if (declarations.length > 1) {
        const from = node.getStart(file);
        const to = declarations[0]!.getStart(file);
        sharedPrefix = { from, to, text: content.slice(from, to) };
      }
      for (const declaration of declarations) {
        // A shared statement has no separate statement span for each declarator.
        const span = declarations.length === 1 ? node : declaration;
        topLevel.push({
          name: declaration.name.getText(file),
          kind,
          from: span.getStart(file),
          to: span.getEnd(),
          moduleScope: true,
          ...(sharedPrefix ? { sharedPrefix } : { bindingFrom: declaration.getStart(file) }),
        });
      }
    } else {
      const named = namedDeclaration(ts, node);
      if (named) {
        const moduleScope = ts.isSourceFile(node.parent);
        const declarations = moduleScope ? topLevel : nested;
        declarations.push({
          ...named,
          from: node.getStart(file),
          to: node.getEnd(),
          ...(moduleScope && { moduleScope: true }),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  // Methods in one class must not consume the excerpt budget before later module exports.
  return { imports, declarations: topLevel.concat(nested), exportTargets };
}

// Imports may appear after a local export in the same module.
function importedNames(ts: typeof tsType, file: tsType.SourceFile) {
  const bindings = new Map<
    string,
    [string, string, boolean] | ["require", string, null, boolean]
  >();
  for (const statement of file.statements) {
    if (ts.isImportEqualsDeclaration(statement)) {
      const ref = statement.moduleReference;
      if (ts.isExternalModuleReference(ref) && ts.isStringLiteral(ref.expression)) {
        bindings.set(statement.name.text, [
          "require",
          ref.expression.text,
          null,
          statement.isTypeOnly,
        ]);
      }
      continue;
    }
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const clause = statement.importClause;
    if (!clause) continue;
    const source = statement.moduleSpecifier.text;
    if (clause.name) bindings.set(clause.name.text, [source, "default", clause.isTypeOnly]);
    const named = clause.namedBindings;
    if (!named) continue;
    if (ts.isNamespaceImport(named)) {
      bindings.set(named.name.text, [source, "*", clause.isTypeOnly]);
    } else {
      for (const item of named.elements) {
        bindings.set(item.name.text, [
          source,
          item.propertyName?.text ?? item.name.text,
          clause.isTypeOnly || item.isTypeOnly,
        ]);
      }
    }
  }
  return bindings;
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
