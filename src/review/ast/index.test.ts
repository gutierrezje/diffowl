import { expect, it, vi } from "vitest";
import { analyzeSource } from "./index.js";
import { grammars } from "./lezer.js";

it("ignores declarations in strings and keeps CRLF source locations in the reviewed file", async () => {
  const source = [
    'example = """',
    "from pretend import fake",
    "def fake(): pass",
    '"""',
    "def real():",
    "    return 2",
    "",
    "def untouched(): pass",
  ].join("\r\n");
  const analysis = await analyzeSource("prices.py", source, [6]);
  expect(analysis.imports).toEqual([]);
  expect(analysis.symbols).toEqual(["real", "untouched"]);
  expect(analysis.astSymbols).toMatchObject([{ name: "real", startLine: 5, endLine: 6 }]);
});

it("keeps a Python function when its removed decorator precedes a retained comment", async () => {
  const analysis = await analyzeSource(
    "api.py",
    "# retained explanation\ndef calculate():\n    return 1\n",
    [],
    new Map([[1, ["@obsolete"]]]),
  );
  expect(analysis.astSymbols).toMatchObject([
    { name: "calculate", text: "def calculate():\n    return 1", startLine: 2, endLine: 3 },
  ]);
});

it("includes only the edited type in a Go declaration group", async () => {
  const source = "package main\ntype (\n  Label string\n  Size int\n)\ntype Price int\n";
  const analysis = await analyzeSource("model.go", source, [4, 6]);
  expect(analysis.astSymbols).toMatchObject([
    { name: "Size", text: "Size int", startLine: 4, endLine: 4 },
    { name: "Price", text: "type Price int", startLine: 6, endLine: 6 },
  ]);
});

it("keeps TypeScript import-equals dependencies outside the changed lines", async () => {
  const statement = 'import fs = require("node:fs");';
  const analysis = await analyzeSource("io.cts", statement + "\nexport const limit = 1;", [2]);
  expect(analysis.imports).toEqual([statement]);
});

it("keeps each changed top-level TypeScript declarator at its own source span", async () => {
  const source = [
    "export const alpha = 1,",
    "  beta =",
    "    2,",
    "  gamma = 3;",
    "export const alone = 4;",
  ].join("\n");
  const analysis = await analyzeSource("values.ts", source, [1, 3, 4, 5]);
  expect(analysis.astSymbols).toMatchObject([
    { name: "alpha", text: "alpha = 1", startLine: 1, endLine: 1 },
    { name: "beta", text: "beta =\n    2", startLine: 2, endLine: 3 },
    { name: "gamma", text: "gamma = 3", startLine: 4, endLine: 4 },
    { name: "alone", text: "export const alone = 4;", startLine: 5, endLine: 5 },
  ]);
});

it("distinguishes a shared variable prefix from a single initializer", async () => {
  const source = "const\n  alpha = 1,\n  beta = 2;\n";
  const names = async (added: number[], removed?: Map<number, string[]>) =>
    (await analyzeSource("values.ts", source, added, removed)).astSymbols.map(
      (symbol) => symbol.name,
    );
  expect(await names([2])).toEqual(["alpha"]);
  expect(await names([1])).toEqual(["alpha", "beta"]);
  expect(await names([], new Map([[1, ["export"]]]))).toEqual(["alpha", "beta"]);
  const inline = await analyzeSource(
    "values.ts",
    "const alpha = 1,\n  beta = 2;\n",
    [1],
    new Map([[1, ["const alpha = 0,"]]]),
  );
  expect(inline.astSymbols.map((symbol) => symbol.name)).toEqual(["alpha"]);
});

it("attributes a removed shared modifier to the declaration it actually changes", async () => {
  const statement = "const a = 1, b = 2;\n";
  const inherited = await analyzeSource(
    "api.ts",
    statement + "// merged\n",
    [2],
    new Map([[1, []]]),
    [
      { added: new Set([2]), removed: new Map([[1, ["export"]]]) },
      { added: new Set([2]), removed: new Map() },
    ],
  );
  expect.soft(inherited.astSymbols).toEqual([]);

  const reassigned = await analyzeSource(
    "api.ts",
    "export\n" + statement,
    [1],
    new Map([[2, []]]),
    [
      { added: new Set([1]), removed: new Map() },
      { added: new Set<number>(), removed: new Map([[2, ["const previous = 0;"]]]) },
    ],
  );
  expect(reassigned.astSymbols.map((symbol) => symbol.name)).toEqual(["a", "b"]);
});

it("ignores a position-only deletion before an unchanged declaration list", async () => {
  const result = await analyzeSource("api.ts", "const a = 1, b = 2;\n", [], new Map([[1, []]]), []);
  expect(result.astSymbols).toEqual([]);
});

it.each(["", ";\n"])(
  "keeps the owner of a deleted initializer across declaration shapes with suffix %j",
  async (suffix) => {
    const created = await analyzeSource(
      "api.ts",
      "const\n  b = 1,\n  a = base\n" + suffix,
      [2],
      new Map([[4, ["    + adjustment"]]]),
    );
    expect(created.astSymbols.map((symbol) => symbol.name)).toEqual(["b", "a"]);
    const reduced = await analyzeSource(
      "api.ts",
      "const\n  a = base\n" + suffix,
      [],
      new Map([
        [2, ["  b = 1,"]],
        [3, ["    + adjustment"]],
      ]),
    );
    expect(reduced.astSymbols).toMatchObject([
      { name: "a", text: ("const\n  a = base\n" + suffix).trimEnd() },
    ]);
  },
);

it("accounts for original source beyond the size bound", async () => {
  const analysis = await analyzeSource(
    "api.py",
    "def calculate(): pass\n",
    [],
    new Map([[1, ["#".repeat(512 * 1024)]]]),
  );
  expect(analysis.symbols).toEqual(["calculate"]);
  expect(analysis.degradations).toEqual([{ code: "changed-file-truncated", count: 1 }]);
});

it("keeps coverage when an edited Python declaration already accounts for both parents' deletions", async () => {
  const grammar = grammars.get("python")!;
  const loader = vi
    .spyOn(grammar, "load")
    .mockResolvedValueOnce(await grammar.load())
    .mockRejectedValue(new Error("no original to parse"));
  try {
    const analysis = await analyzeSource(
      "api.py",
      "def before(): pass\n\ndef calculate():\n    return 2\n\ndef after(): pass\n",
      [4],
      new Map([[4, []]]),
      [0, 1].map((value) => ({
        added: new Set([4]),
        removed: new Map([[4, [`    return ${value}`]]]),
      })),
    );
    expect(analysis.astSymbols.map((symbol) => symbol.name)).toEqual(["calculate"]);
    expect(analysis.degradations).toEqual([]);
  } finally {
    loader.mockRestore();
  }
});

it("reports a failed original parse while keeping the current outline", async () => {
  const grammar = grammars.get("python")!;
  const loader = vi
    .spyOn(grammar, "load")
    .mockResolvedValueOnce(await grammar.load())
    .mockRejectedValueOnce(new Error("original unavailable"));
  try {
    const analysis = await analyzeSource(
      "api.py",
      "def calculate(): pass\n",
      [],
      new Map([[1, ["@cached"]]]),
    );
    expect(analysis.symbols).toEqual(["calculate"]);
    expect(analysis.degradations).toEqual([{ code: "ast-parser-unavailable", count: 1 }]);
  } finally {
    loader.mockRestore();
  }
});

it("distinguishes a failed parser from a language without one", async () => {
  const loader = vi.spyOn(grammars.get("go")!, "load").mockRejectedValue(new Error("unavailable"));
  try {
    expect(await analyzeSource("main.go", "package main\nfunc main() {}", [2])).toMatchObject({
      degradations: [{ code: "ast-parser-unavailable", count: 1 }],
      astSymbols: [],
    });
  } finally {
    loader.mockRestore();
  }
});
