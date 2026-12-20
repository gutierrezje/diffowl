import { posix } from "node:path";

const codeLanguages = new Map([
  [".ts", "ts"],
  [".tsx", "ts"],
  [".mts", "ts"],
  [".cts", "ts"],
  [".js", "js"],
  [".jsx", "js"],
  [".mjs", "js"],
  [".cjs", "js"],
  [".py", "python"],
  [".pyi", "python"],
  [".go", "go"],
  [".rs", "rust"],
  [".java", "java"],
  [".rb", "ruby"],
  [".kt", "kotlin"],
  [".php", "php"],
  [".swift", "swift"],
  [".c", "c"],
  [".h", "c"],
  [".cc", "cpp"],
  [".cpp", "cpp"],
  [".hpp", "cpp"],
  [".cs", "csharp"],
]);

const otherLanguages = new Map([
  [".vue", "vue"],
  [".svelte", "svelte"],
  [".md", "md"],
  [".json", "json"],
  [".yml", "yaml"],
  [".yaml", "yaml"],
]);

export function codeLanguageForPath(path: string): string | undefined {
  return codeLanguages.get(posix.extname(path).toLowerCase());
}

export function languageForPath(path: string): string {
  const ext = posix.extname(path).toLowerCase();
  return codeLanguages.get(ext) ?? otherLanguages.get(ext) ?? "";
}
