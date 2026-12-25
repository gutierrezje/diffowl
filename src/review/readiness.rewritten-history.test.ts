import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deferFinding, fixFinding, reopenFinding } from "../state/lifecycle.js";
import { closeStateDatabase, openStateDatabase } from "../state/db.js";
import { getReadiness } from "./readiness.js";
import type { ReviewFinding } from "./types.js";
import {
  base,
  git,
  head,
  recordBase,
  recordHead,
  reviewBranch,
  reviewCommit,
  root,
  useReadinessRepository,
} from "./readiness.test-support.js";

const CART = `export function total(items: Item[], coupon?: Coupon) {
  const sum = items.reduce((value, item) => value + item.price, 0);
  if (coupon === undefined) return sum;
  return sum - coupon.amount;
}
`;
/** Drops the guard, so the unchanged last line can now throw. */
const UNGUARDED_CART = CART.replace("  if (coupon === undefined) return sum;\n", "");

const priceDefect = finding("price.ts", "export const price = 12;");
/** Quotes a line that main also has, because the defect is a line the branch removed. */
const guardDefect = finding("cart.ts", "return sum - coupon.amount;");

function finding(file: string, evidence?: string): ReviewFinding {
  return {
    file,
    line: 1,
    severity: "error",
    confidence: "high",
    title: "Known defect",
    body: "This is still wrong.",
    ...(evidence !== undefined && { evidence }),
  };
}

const readiness = () => getReadiness({ projectRoot: root, base: "main" });

async function commit(files: Record<string, string>, message: string, ...options: string[]) {
  for (const [path, content] of Object.entries(files)) await writeFile(join(root, path), content);
  await git("add", "--all");
  await git("commit", "-m", message, ...options);
  await recordHead();
}

/** Puts the guarded cart on main and starts the feature branch from there. */
async function startFromCart() {
  await git("checkout", "main");
  await commit({ "cart.ts": CART }, "add cart");
  await recordBase();
  await git("checkout", "-B", "feature");
}

/** Moves main forward in another file and rebases the feature branch onto it. */
async function rebaseOntoMovedMain() {
  await git("checkout", "main");
  await commit({ "notes.txt": "unrelated\n" }, "main moves");
  await recordBase();
  await git("checkout", "feature");
  await git("rebase", "main");
  await recordHead();
}

async function expectBlocked() {
  const result = await readiness();
  expect(result).toMatchObject({
    result: "not-ready",
    reason: "finding-blocked",
    blockers: { open: 1 },
    blocking_findings: [{ status: "open" }],
  });
  return result;
}

describe("review readiness", () => {
  useReadinessRepository();

  describe("findings from commits that left the branch's history", () => {
    it("keeps blocking when an amend changes only the message", async () => {
      const reviewId = await reviewBranch([priceDefect]);
      const reviewed = head;
      const before = await expectBlocked();
      expect(before.diagnostic).toBeNull();

      await git("commit", "--amend", "-m", "reworded only");
      await recordHead();
      await reviewBranch();

      const after = await expectBlocked();
      expect(after.blocking_findings).toEqual(before.blocking_findings);
      expect(after.blocking_findings[0]!.review_id).toBe(reviewId);
      expect(after.diagnostic).toContain(after.blocking_findings[0]!.id);
      expect(after.diagnostic).toContain(reviewed.slice(0, 12));
    });

    it("keeps blocking after a rebase onto a moved base, until the finding is fixed", async () => {
      await reviewBranch([priceDefect]);
      await rebaseOntoMovedMain();
      await reviewBranch();
      const { blocking_findings } = await expectBlocked();

      const state = await openStateDatabase(join(root, ".diffowl"));
      deferFinding(state.db, blocking_findings[0]!.id, { actor: "user", reason: "Later" });
      expect(await readiness()).toMatchObject({ blockers: { open: 0, deferred: 1 } });
      reopenFinding(state.db, blocking_findings[0]!.id, { actor: "user", reason: "Now" });
      fixFinding(state.db, blocking_findings[0]!.id, {
        actor: "user",
        note: "Verified",
        verifiedBy: ["fixture assertion"],
      });
      closeStateDatabase(state);
      expect(await readiness()).toMatchObject({ result: "ready", diagnostic: null });
    });

    it("keeps blocking when a new review misses the finding without a rewrite", async () => {
      await reviewBranch([priceDefect]);
      await reviewBranch();
      await expectBlocked();
      await commit({ "notes.txt": "more work\n" }, "an ordinary commit");
      await reviewBranch();
      await expectBlocked();
    });

    it("keeps blocking when only the replaced commit's review rated the finding as actionable", async () => {
      await reviewBranch([{ ...priceDefect, severity: "info" }]);
      await commit({ "notes.txt": "more work\n" }, "second");
      await reviewBranch([priceDefect]);
      await git("commit", "--amend", "-m", "reworded only");
      await recordHead();
      await reviewBranch();
      await expectBlocked();
      await reviewBranch([{ ...priceDefect, severity: "info" }]);
      expect(await readiness()).toMatchObject({ result: "ready" });
    });

    it("respects a later review that rated the finding informational on the replaced commit", async () => {
      await reviewBranch([priceDefect]);
      await reviewBranch([{ ...priceDefect, severity: "info" }]);
      expect(await readiness()).toMatchObject({ result: "ready" });
      await git("commit", "--amend", "-m", "reworded only");
      await recordHead();
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready" });
    });

    it("keeps blocking when a rewrite undoes only the rename in the reviewed change", async () => {
      await startFromCart();
      await git("mv", "cart.ts", "basket.ts");
      await commit({ "basket.ts": UNGUARDED_CART }, "rename and simplify");
      await reviewBranch([{ ...guardDefect, file: "basket.ts" }]);
      await git("mv", "basket.ts", "cart.ts");
      await commit({ "notes.txt": "more work\n" }, "simplify", "--amend");
      await reviewBranch();
      await expectBlocked();
    });

    it("counts each repeated line of the reviewed change", async () => {
      await startFromCart();
      const added = "  log(sum);\n  log(sum);\n  log(sum);\n  return sum -";
      await commit({ "cart.ts": CART.replace("  return sum -", added) }, "log");
      await reviewBranch([guardDefect]);
      await commit(
        { "cart.ts": CART.replace("  return sum -", "  log(sum);\n  return sum -") },
        "x",
        "--amend",
      );
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready" });
    });

    it("keeps counting a concern without a quote about a change that has no lines", async () => {
      await git("reset", "--hard", "main");
      await commit({ "empty.txt": "" }, "add an empty file");
      await reviewCommit(head, { untracked: 1 });
      await git("commit", "--amend", "-m", "reworded only");
      await recordHead();
      await reviewBranch();
      expect(await readiness()).toMatchObject({ blockers: { untracked: 1 } });
    });

    it("keeps blocking when the reviewed commits are squashed and Git deleted the old ones", async () => {
      await reviewBranch([priceDefect]);
      await commit({ "notes.txt": "more work\n" }, "second");
      await git("reset", "--soft", "main");
      await git("commit", "-m", "squashed");
      await recordHead();
      const reviewed = await git("rev-parse", "ORIG_HEAD");
      await git("update-ref", "-d", "ORIG_HEAD");
      await git("reflog", "expire", "--expire=now", "--all");
      await git("gc", "--prune=now", "--quiet");
      await expect(git("cat-file", "-e", reviewed)).rejects.toThrow();
      await reviewBranch();
      await expectBlocked();
    });

    it("keeps blocking when the flagged code was only reformatted", async () => {
      await commit({ "price.ts": "export const price = tax(net, rate);\n" }, "tax");
      await reviewBranch([finding("price.ts", "export const price = tax(net, rate);")]);
      await commit(
        { "price.ts": "export const price = tax(\n  net,\n  rate,\n);\n" },
        "tax, formatted",
        "--amend",
      );
      await reviewBranch();
      await expectBlocked();
    });

    it("keeps blocking when the flagged file was renamed", async () => {
      await reviewBranch([priceDefect]);
      await git("mv", "price.ts", "cost.ts");
      await commit({}, "renamed", "--amend");
      await reviewBranch();
      await expectBlocked();
    });

    it("stops blocking when the rewrite removed or edited the flagged code", async () => {
      await commit({ "cart.ts": CART }, "add cart");
      await reviewBranch([priceDefect]);
      await git("reset", "--soft", "main");
      await commit({ "price.ts": "export const price = 10;\n" }, "only the cart is left");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready", diagnostic: null });

      await commit({ "price.ts": "export const price = 11;\n" }, "another price", "--amend");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready" });
    });

    it.each([
      ["a line the branch did not change", guardDefect],
      ["the removed line", finding("cart.ts", "if (coupon === undefined) return sum;")],
      ["lines with an omission between them", finding("cart.ts", "const sum = ...\nreturn sum -")],
    ])("keeps blocking while the reviewed change remains, for a quote of %s", async (_, defect) => {
      await startFromCart();
      await commit({ "cart.ts": UNGUARDED_CART }, "simplify");
      await reviewBranch([defect]);
      await rebaseOntoMovedMain();
      await reviewBranch();
      await expectBlocked();

      // The guard is back, so nothing of the reviewed change is left in this file.
      await commit({ "cart.ts": CART, "price.ts": "export const price = 11;\n" }, "x", "--amend");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready" });
    });

    it("keeps blocking when a rewrite edits other lines of the reviewed change", async () => {
      const notes = "// note\n".repeat(5);
      await git("checkout", "main");
      await commit({ "cart.ts": `${CART}${notes}` }, "add cart");
      await recordBase();
      await git("checkout", "-B", "feature");
      const edit = (price: string, tail: string) =>
        UNGUARDED_CART.replace("item.price", price) + notes + tail;
      await commit({ "cart.ts": edit("item.net", "one();\ntwo();\nthree();\nfour();\n") }, "edit");
      await reviewBranch([guardDefect]);
      await commit({ "cart.ts": edit("item.gross", "five();\n") }, "edit", "--amend");
      await reviewBranch();
      await expectBlocked();
    });

    it.each([
      ["punctuation", "if (closed)\n{\n  report();\n  stop();\n}\n", /[{}]\n/g, ""],
      ["indentation", "if closed:\n    report()\n    stop()\n", /    stop/, "stop"],
    ])("keeps blocking when the reviewed change is only %s", async (_, code, pattern, value) => {
      await git("checkout", "main");
      await commit({ "stop.txt": code }, "add stop");
      await recordBase();
      await git("checkout", "-B", "feature");
      await commit({ "stop.txt": code.replace(pattern, value) }, "always stop");
      await reviewBranch([finding("stop.txt", "stop()")]);
      await rebaseOntoMovedMain();
      await reviewBranch();
      await expectBlocked();
    });

    it("does not follow code that main already has onto a branch that indents it", async () => {
      await startFromCart();
      const doubled = CART.replace("return sum -", "log(sum);\n  audit(sum);\n  return sum -");
      await commit({ "cart.ts": doubled }, "log totals");
      await reviewBranch([finding("cart.ts", "audit(sum);")]);
      await git("checkout", "main");
      await git("merge", "--squash", "feature");
      await commit({}, "log totals, squashed");
      await recordBase();
      await git("checkout", "-b", "later");
      const indented = doubled.replace(
        "  log(sum);\n  audit(sum);",
        "  {\n    log(sum);\n    audit(sum);\n  }",
      );
      await commit({ "cart.ts": indented }, "indent");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready" });
    });

    it("keeps blocking when an earlier commit with other edits is dropped", async () => {
      await startFromCart();
      const others = Array.from({ length: 6 }, (_, index) => `export const o${index} = 1;\n`);
      await commit({ "cart.ts": `${CART}${others.join("")}` }, "other edits");
      await commit({ "cart.ts": `${UNGUARDED_CART}${others.join("")}` }, "remove the guard");
      await reviewCommit(head, { findings: [guardDefect] });
      await git("reset", "--hard", "main");
      await commit({ "cart.ts": UNGUARDED_CART }, "remove the guard");
      await reviewBranch();
      await expectBlocked();
    });

    it("follows a rename when the flagged line is also on main", async () => {
      await startFromCart();
      await commit({ "cart.ts": UNGUARDED_CART }, "simplify");
      await reviewBranch([guardDefect]);
      await git("mv", "cart.ts", "basket.ts");
      await commit({}, "simplify and rename", "--amend");
      await reviewBranch();
      await expectBlocked();
    });

    it("does not follow a rename onto a branch without the flagged change", async () => {
      await startFromCart();
      await commit({ "cart.ts": UNGUARDED_CART }, "simplify");
      await reviewBranch([guardDefect]);
      await expectBlocked();

      // Another branch makes only the rename.
      await git("checkout", "-b", "renamed", "main");
      await git("mv", "cart.ts", "basket.ts");
      await commit({}, "only rename");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready" });

      // Main renames the file, and another branch edits it there.
      await git("checkout", "main");
      await git("mv", "cart.ts", "basket.ts");
      await commit({}, "rename on main");
      await recordBase();
      await git("checkout", "-b", "sibling");
      await commit({ "basket.ts": `${CART}\nexport const empty = [];\n` }, "add a line");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready" });
    });

    it("keeps blocking when the flagged change deletes the file", async () => {
      await startFromCart();
      await git("rm", "cart.ts");
      await commit({}, "remove cart");
      await reviewBranch([guardDefect]);
      await git("commit", "--amend", "-m", "reworded only");
      await recordHead();
      await reviewBranch();
      await expectBlocked();
    });

    it("does not leak onto a sibling branch that edits the same file", async () => {
      await startFromCart();
      await commit({ "cart.ts": UNGUARDED_CART }, "simplify");
      await reviewBranch([guardDefect, finding("cart.ts", "+ item.price, 0);\n  return")]);
      expect(await readiness()).toMatchObject({ blockers: { open: 2 } });

      await git("checkout", "-b", "sibling", "main");
      await commit({ "cart.ts": CART.replaceAll("sum", "subtotal") }, "rename a variable");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready", diagnostic: null });

      // Both branches add a line that any change could contain.
      await git("checkout", "feature");
      const counted = UNGUARDED_CART.replace("item.price", "item.price * item.count");
      await commit({ "cart.ts": `${counted}\nexport {};\n` }, "count items");
      await reviewBranch([guardDefect]);
      await git("checkout", "sibling");
      await commit(
        { "cart.ts": `${CART}\nexport {};\nexport const empty = [];\n` },
        "x",
        "--amend",
      );
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready", diagnostic: null });
    });

    it("does not follow code that main already has onto later branches", async () => {
      await reviewBranch([priceDefect]);
      await git("checkout", "main");
      await git("merge", "--squash", "feature");
      await commit({}, "feature, squashed");
      await recordBase();
      await git("checkout", "-b", "later");
      await commit({ "price.ts": "export const price = 12;\nexport const tax = 2;\n" }, "tax");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready", diagnostic: null });
    });

    it("keeps counting a concern without a quote until the reviewed change is edited", async () => {
      await reviewCommit(head, { untracked: 1 });
      await rebaseOntoMovedMain();
      await commit({ "notes.txt": "more work\n" }, "next");
      await reviewBranch();
      const blocked = await readiness();
      expect(blocked).toMatchObject({
        reason: "finding-blocked",
        blockers: { open: 0, untracked: 1 },
        blocking_findings: [],
      });
      expect(blocked.diagnostic).toContain("quoted no code");

      await git("reset", "--soft", "main");
      await commit({ "price.ts": "export const price = 13;\n" }, "edited");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready", diagnostic: null });
    });

    it("keeps counting a concern without a quote when later commits edit the same line", async () => {
      await commit({ "price.ts": "export const price = 13;\n" }, "edit the price again");
      await reviewCommit(head, { untracked: 1 });
      await git("commit", "--amend", "-m", "reworded only");
      await recordHead();
      await reviewBranch();
      expect(await readiness()).toMatchObject({ blockers: { untracked: 1 } });
    });

    it("matches a concern without a quote by file, and only in files the review read", async () => {
      await commit({ "a.ts": "export {};\n", "b.lock": "one\n" }, "add a module");
      await reviewCommit(head, { untracked: 1 });
      await commit({ "b.lock": "two\n" }, "regenerate the lockfile", "--amend");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ blockers: { untracked: 1 } });

      await git("checkout", "-b", "sibling", "main");
      await commit({ "z.ts": "export {};\n" }, "add another module");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready" });
    });

    it("reads repository paths when the project is a subdirectory", async () => {
      await mkdir(join(root, "app"));
      await commit({ "app/.diffowl.yml": "" }, "add project");
      await reviewBranch([priceDefect]);
      await git("commit", "--amend", "-m", "reworded only");
      await recordHead();
      await cp(join(root, ".diffowl"), join(root, "app", ".diffowl"), { recursive: true });
      expect(await getReadiness({ projectRoot: join(root, "app"), base })).toMatchObject({
        reason: "finding-blocked",
        blockers: { open: 1 },
      });
    });
  });
});
