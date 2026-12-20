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
