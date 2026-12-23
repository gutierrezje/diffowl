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
  [".vue", "vue"],
  [".svelte", "svelte"],
]);

const otherLanguages = new Map([
  [".md", "md"],
  [".json", "json"],
  [".yml", "yaml"],
  [".yaml", "yaml"],
]);

/**
 * Formats with no text to review. Readiness exempts these, so omit any that can hold source text,
 * and any that can run: accepting unreviewed code takes an explicit `exclude` rule.
 */
const binaryExtensions = new Set(
  [
    "png jpg jpeg gif webp avif heic ico icns bmp tif tiff psd",
    "woff woff2 ttf otf eot",
    "mp3 m4a wav ogg flac mp4 m4v mov webm avi mkv",
    "pdf docx xlsx pptx",
    "zip gz tgz bz2 xz 7z zst tar",
    "sqlite sqlite3 parquet npy npz onnx",
  ].flatMap((group) => group.split(" ").map((extension) => `.${extension}`)),
);

export function isBinaryFormat(path: string): boolean {
  return binaryExtensions.has(posix.extname(path).toLowerCase());
}

export function codeLanguageForPath(path: string): string | undefined {
  return codeLanguages.get(posix.extname(path).toLowerCase());
}

export function languageForPath(path: string): string {
  const ext = posix.extname(path).toLowerCase();
  return codeLanguages.get(ext) ?? otherLanguages.get(ext) ?? "";
}
