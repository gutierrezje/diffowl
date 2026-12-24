import { posix } from "node:path";
import { languageForPath } from "./language.js";

const TEST_DIRECTORIES = new Set(["__tests__", "test", "tests", "spec", "specs"]);

/** Whether a filename uses the `.test.` or `.spec.` convention. */
export function isTestFile(path: string): boolean {
  return /\.(?:test|spec)\.[^/]*$/.test(path);
}

/** Return a small set of conventional test paths for a repo-relative Git path. */
export function testCandidates(path: string): string[] {
  const parts = path.split("/");
  const filename = posix.basename(path);
  const ext = posix.extname(filename);
  const base = posix.basename(filename, ext);
  const dir = posix.dirname(path);
  if (!ext || parts.slice(0, -1).some((part) => TEST_DIRECTORIES.has(part))) return [];
  if (isTestFile(path) || /\.(?:test|spec)-d$/.test(base)) return [];

  switch (languageForPath(path)) {
    case "python": {
      if (
        ext === ".pyi" ||
        base === "__init__" ||
        base === "conftest" ||
        /^test_|_test$/.test(base)
      ) {
        return [];
      }
      const src = parts.lastIndexOf("src");
      // A src layout puts the package below src while tests live beside it.
      const root = src < 0 ? "." : posix.join(...parts.slice(0, src));
      const packageDir = posix.join(...parts.slice(src < 0 ? 0 : src + 1, -1));
      return [
        ...new Set([
          posix.join(dir, `test_${base}${ext}`),
          posix.join(dir, `${base}_test${ext}`),
          posix.join(dir, "tests", `test_${base}${ext}`),
          posix.join(root, "tests", packageDir, `test_${base}${ext}`),
          posix.join(root, "tests", `test_${base}${ext}`),
        ]),
      ];
    }
    case "go":
      return base.endsWith("_test") ? [] : [posix.join(dir, `${base}_test${ext}`)];
    case "rust": {
      if (base === "tests" || /_tests?$/.test(base)) return [];
      const src = parts.lastIndexOf("src");
      const root = src < 0 ? "." : posix.join(...parts.slice(0, src));
      const module = base === "mod" ? posix.basename(dir) : base;
      return [
        posix.join(root, "tests", `${module}${ext}`),
        posix.join(root, "tests", `${module}_test${ext}`),
      ];
    }
    case "java":
    case "kotlin": {
      if (/(?:Test(?:s|Case)?|Specs?|IT)$|^Test[A-Z]/.test(base)) return [];
      const main = parts.findIndex((part, index) => part === "src" && parts[index + 1] === "main");
      if (main >= 0) parts[main + 1] = "test";
      const testDir = main >= 0 ? posix.dirname(parts.join("/")) : dir;
      return [
        ...["Test", "Tests", "Spec"].map((suffix) => posix.join(testDir, `${base}${suffix}${ext}`)),
        posix.join(testDir, `Test${base}${ext}`),
      ];
    }
    case "ruby": {
      if (/^(?:test|spec)_|_(?:test|spec)$/.test(base)) return [];
      const source = Math.max(parts.lastIndexOf("lib"), parts.lastIndexOf("app"));
      const root = source < 0 ? "." : posix.join(...parts.slice(0, source));
      const packageDir = posix.join(...parts.slice(source < 0 ? 0 : source + 1, -1));
      return [
        ...new Set([
          posix.join(dir, `${base}_spec${ext}`),
          posix.join(dir, `${base}_test${ext}`),
          posix.join(root, "spec", packageDir, `${base}_spec${ext}`),
          posix.join(root, "test", packageDir, `${base}_test${ext}`),
        ]),
      ];
    }
    default:
      if (/^(?:test|spec)_|_(?:test|spec)$/.test(base)) return [];
      return [
        posix.join(dir, `${base}.test${ext}`),
        posix.join(dir, `${base}.spec${ext}`),
        posix.join(dir, "__tests__", `${base}.test${ext}`),
        posix.join(dir, "__tests__", `${base}.spec${ext}`),
      ];
  }
}
