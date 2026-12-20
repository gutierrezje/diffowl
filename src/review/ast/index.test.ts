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

it("distinguishes a failed parser from a language without one", async () => {
  const loader = vi.spyOn(grammars.get("go")!, "load").mockRejectedValue(new Error("unavailable"));
  try {
    expect(await analyzeSource("main.go", "package main\nfunc main() {}", [2])).toMatchObject({
      degradationCode: "ast-parser-unavailable",
      astSymbols: [],
    });
  } finally {
    loader.mockRestore();
  }
});
