import { describe, expect, it } from "vitest";
import { testCandidates } from "./related-tests.js";

describe("testCandidates", () => {
  it("preserves sibling and __tests__ conventions for JavaScript and TypeScript", () => {
    expect(testCandidates("src/widget.tsx")).toEqual([
      "src/widget.test.tsx",
      "src/widget.spec.tsx",
      "src/__tests__/widget.test.tsx",
      "src/__tests__/widget.spec.tsx",
    ]);
    expect(testCandidates("widget.mjs")).toContain("widget.test.mjs");
  });

  it.each([
    [
      "src/acme/widget.py",
      [
        "src/acme/test_widget.py",
        "src/acme/widget_test.py",
        "src/acme/tests/test_widget.py",
        "tests/acme/test_widget.py",
        "tests/test_widget.py",
      ],
    ],
    [
      "acme/widget.py",
      [
        "acme/test_widget.py",
        "acme/widget_test.py",
        "acme/tests/test_widget.py",
        "tests/acme/test_widget.py",
        "tests/test_widget.py",
      ],
    ],
    [
      "packages/api/src/acme/widget.py",
      ["packages/api/tests/acme/test_widget.py", "packages/api/tests/test_widget.py"],
    ],
    ["README.md", ["README.test.md", "README.spec.md"]],
    ["pkg/widget.go", ["pkg/widget_test.go"]],
    ["crates/api/src/widget.rs", ["crates/api/tests/widget.rs", "crates/api/tests/widget_test.rs"]],
    [
      "src/main/java/acme/Widget.java",
      [
        "src/test/java/acme/WidgetTest.java",
        "src/test/java/acme/WidgetTests.java",
        "src/test/java/acme/TestWidget.java",
      ],
    ],
    [
      "app/src/main/kotlin/acme/Widget.kt",
      ["app/src/test/kotlin/acme/WidgetTest.kt", "app/src/test/kotlin/acme/WidgetSpec.kt"],
    ],
    ["lib/acme/widget.rb", ["spec/acme/widget_spec.rb", "test/acme/widget_test.rb"]],
    ["app/models/widget.rb", ["spec/models/widget_spec.rb", "test/models/widget_test.rb"]],
  ])("finds conventional tests for %s", (source, expected) => {
    const candidates = testCandidates(source);
    expect(candidates).toEqual(expect.arrayContaining(expected));
    expect(new Set(candidates).size).toBe(candidates.length);
    expect(candidates.length).toBeLessThanOrEqual(5);
  });

  it.each([
    "src/widget.test.ts",
    "src/widget_test.ts",
    "src/widget.test-d.ts",
    "src/__snapshots__/widget.test.ts.snap",
    "src/__tests__/widget.spec.ts",
    "src/acme/test_widget.py",
    "src/acme/widget_test.py",
    "tests/acme/test_widget.py",
    "pkg/widget_test.go",
    "crates/api/tests/widget.rs",
    "src/test/java/acme/WidgetTest.java",
    "src/main/kotlin/acme/WidgetSpec.kt",
    "spec/acme/widget_spec.rb",
    "lib/acme/widget_test.rb",
  ])("does not look for tests of %s", (path) => {
    expect(testCandidates(path)).toEqual([]);
  });
});
