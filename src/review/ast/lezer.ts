import type { Parser } from "@lezer/common";
import type { ParsedSource } from "./types.js";

interface Grammar {
  load(): Promise<{ parser: Parser }>;
  importNode: string;
  declarations: ReadonlyMap<string, [kind: string, nameNode: string]>;
}

export const grammars = new Map<string, Grammar>([
  [
    "python",
    {
      load: () => import("@lezer/python"),
      importNode: "ImportStatement",
      declarations: new Map([
        ["FunctionDefinition", ["function", "VariableName"]],
        ["ClassDefinition", ["class", "VariableName"]],
      ]),
    },
  ],
  [
    "go",
    {
      load: () => import("@lezer/go"),
      importNode: "ImportDecl",
      declarations: new Map([
        ["FunctionDecl", ["function", "DefName"]],
        ["MethodDecl", ["method", "FieldName"]],
        ["TypeSpec", ["type", "DefName"]],
      ]),
    },
  ],
  [
    "rust",
    {
      load: () => import("@lezer/rust"),
      importNode: "UseDeclaration",
      declarations: new Map([
        ["FunctionItem", ["function", "BoundIdentifier"]],
        ["StructItem", ["struct", "TypeIdentifier"]],
        ["EnumItem", ["enum", "TypeIdentifier"]],
        ["TraitItem", ["trait", "TypeIdentifier"]],
        ["TypeItem", ["type", "TypeIdentifier"]],
        ["ConstItem", ["const", "BoundIdentifier"]],
      ]),
    },
  ],
  [
    "java",
    {
      load: () => import("@lezer/java"),
      importNode: "ImportDeclaration",
      declarations: new Map([
        ["ClassDeclaration", ["class", "Definition"]],
        ["MethodDeclaration", ["method", "Definition"]],
        ["ConstructorDeclaration", ["constructor", "Definition"]],
        ["InterfaceDeclaration", ["interface", "Definition"]],
        ["EnumDeclaration", ["enum", "Definition"]],
        ["RecordDeclaration", ["record", "Definition"]],
      ]),
    },
  ],
]);

export async function parseWithGrammar(content: string, grammar: Grammar): Promise<ParsedSource> {
  const { parser } = await grammar.load();
  const result: ParsedSource = { imports: [], declarations: [] };
  parser.parse(content).iterate({
    enter(cursor) {
      if (cursor.name === grammar.importNode) {
        result.imports.push(content.slice(cursor.from, cursor.to));
        return;
      }
      const declaration = grammar.declarations.get(cursor.name);
      if (!declaration) return;
      const [kind, nameNode] = declaration;
      const node = cursor.node;
      const name = node.getChild(nameNode);
      if (!name) return;

      // Python decorators and the Go "type" keyword sit outside the named node.
      const parent = node.parent;
      const span =
        parent?.name === "DecoratedStatement" || parent?.name === "TypeDecl" ? parent : node;
      result.declarations.push({
        name: content.slice(name.from, name.to),
        kind,
        from: span.from,
        to: span.to,
      });
    },
  });
  return result;
}
