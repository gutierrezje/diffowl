import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { execa } from "execa";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadConfigFromRoot } from "../config.js";
import { getBranchDiff } from "../git/diff.js";
import { ALL_FILES_EXCLUDED, reviewPolicySha256 } from "../review/coverage.js";
import { getReadiness, verifyPreExistingFinding } from "../review/readiness.js";
import type { ReviewBackend } from "../review/backend-selection.js";
import type { ReviewFinding } from "../review/types.js";
import { closeStateDatabase, openStateDatabase } from "../state/db.js";
import { deferFinding, dismissFinding, fixFinding } from "../state/lifecycle.js";
import { computeDiffHash } from "../state/persist.js";
import { persistTestReview } from "../state/test-helpers.js";
import { removeTempDir } from "../test/helpers.js";
import { autoUpdateComment, type AutoUpdateOptions } from "./auto-update.js";
import { COMMENT_MARKER } from "./comment.js";
import { publishBranchReview, type PublishIo, type PublishOptions } from "./publish.js";

const fakeGhPath = join(import.meta.dirname, "fixtures/fake-gh.mjs");
const USER_ID = 42;

const CommentSchema = z.object({
  id: z.number(),
  body: z.string(),
  user: z.object({ id: z.number() }).nullable(),
});
type Comment = z.output<typeof CommentSchema>;

interface FakeGitHub {
  userId: number;
  private: boolean;
  branches: Record<string, string>;
  pullRequests: {
    number: number;
    state: string;
    url: string;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    author?: { login: string };
  }[];
  comments: Comment[];
  failure?: { message: string; code: number };
  writeFailure?: string;
  afterListingComments?: Partial<FakeGitHub>;
}

// The fake is an extensionless script on PATH, which Windows does not run.
// Each test starts dozens of git and gh processes, which can pass the default limit on a busy machine.
describe.skipIf(process.platform === "win32")(
  "publishing a branch review",
  { timeout: 30_000 },
  () => {
    let template: string;
    let initialBase: string;
    let initialHead: string;
    let scratch: string;
    let root: string;
    let statePath: string;
    let base: string;
    let head: string;

    const git = async (...args: string[]) =>
      (await execa("git", ["-c", "commit.gpgsign=false", ...args], { cwd: root })).stdout;

    async function commit(content: string): Promise<string> {
      await writeFile(join(root, "price.ts"), content);
      await git("add", ".");
      await git("commit", "-m", "change price");
      return git("rev-parse", "HEAD");
    }

    beforeAll(async () => {
      template = await mkdtemp(join(tmpdir(), "diffowl-publish-template-"));
      root = join(template, "repo");
      const bin = join(template, "bin");
      await mkdir(root);
      await mkdir(bin);
      await copyFile(fakeGhPath, join(bin, "gh"));
      await chmod(join(bin, "gh"), 0o755);

      await git("init", "-b", "main");
      await git("config", "user.email", "test@example.com");
      await git("config", "user.name", "Publish Test");
      await writeFile(join(root, ".gitignore"), ".diffowl/\n");
      initialBase = await commit("export const price = 10;\n");
      await git("checkout", "-b", "feature");
      initialHead = await commit("export const price = 12;\n");
    });

    afterAll(() => removeTempDir(template));

    beforeEach(async () => {
      scratch = await mkdtemp(join(tmpdir(), "diffowl-publish-"));
      await cp(template, scratch, { recursive: true });
      root = join(scratch, "repo");
      statePath = join(scratch, "github.json");
      base = initialBase;
      head = initialHead;
      vi.stubEnv("PATH", `${join(scratch, "bin")}${delimiter}${process.env["PATH"] ?? ""}`);
      vi.stubEnv("FAKE_GH_STATE", statePath);
      await updateGitHub();
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      await removeTempDir(scratch);
    });

    function pullRequest(overrides: Partial<FakeGitHub["pullRequests"][number]> = {}) {
      return {
        number: 7,
        state: "OPEN",
        url: "https://github.com/acme/shop/pull/7",
        headRefName: "feature",
        headRefOid: head,
        baseRefName: "main",
        ...overrides,
      };
    }

    async function updateGitHub(overrides: Partial<FakeGitHub> = {}): Promise<void> {
      const state: FakeGitHub = {
        userId: USER_ID,
        private: false,
        branches: { main: base },
        pullRequests: [pullRequest()],
        comments: [],
        ...overrides,
      };
      await writeFile(statePath, JSON.stringify(state));
    }

    async function comments(): Promise<Comment[]> {
      const state = z
        .object({ comments: z.array(CommentSchema) })
        .parse(JSON.parse(await readFile(statePath, "utf8")));
      return state.comments;
    }

    /** Reviews the branch with one finding and attests that the base branch has the same bug. */
    async function reviewWithPreExistingFinding(deferral?: string): Promise<string> {
      const [id] = await reviewBranch([finding("merged bug")]);
      if (deferral !== undefined) {
        const state = await openStateDatabase(join(root, ".diffowl"));
        deferFinding(state.db, id!, { actor: "user", reason: deferral });
        closeStateDatabase(state);
      }
      const { blocking_findings } = await getReadiness({ projectRoot: root, base });
      await verifyPreExistingFinding(
        { projectRoot: root, base },
        id!,
        {
          finding_id: id!,
          review_id: blocking_findings[0]!.review_id,
          issue: "https://github.com/acme/shop/issues/1",
          verified_by: "node check.js",
          expected: "The price is right.",
          baseline: { commit: base, observed: "The price is wrong." },
          head: { commit: head, observed: "The price is wrong." },
        },
        "user",
      );
      return id!;
    }

    async function reviewBranch(
      findings: ReviewFinding[] = [],
      overrides: {
        from?: string;
        targetKind?: "commit";
        skippedReason?: string;
        backend?: ReviewBackend;
        model?: string;
        effectiveModel?: string;
        depth?: "shallow";
      } = {},
    ): Promise<string[]> {
      const { from = base, ...rest } = overrides;
      const stateDir = join(root, ".diffowl");
      const persisted = await persistTestReview(stateDir, {
        targetKind: "base",
        targetRef: "main",
        baseCommit: from,
        ...(rest.targetKind === undefined && { mergeBaseCommit: from }),
        targetCommit: head,
        diffHash: computeDiffHash((await getBranchDiff("main", root)).diff.raw),
        model: "test/model",
        reasoning: null,
        depth: "default",
        sessionId: "test",
        summary: "Reviewed",
        findings,
        ...rest,
        coverage: {
          policySha256: reviewPolicySha256(await loadConfigFromRoot(root), rest.depth ?? "default"),
          inputVerified: true,
        },
      });
      return persisted.reconcile.observations.map((observation) => observation.finding.id);
    }

    function finding(name: string, overrides: Partial<ReviewFinding> = {}): ReviewFinding {
      return {
        file: "src/secret-path.ts",
        line: 3,
        severity: "error",
        confidence: "high",
        title: `Title of ${name}`,
        body: `Body of ${name}`,
        evidence: `evidence for ${name}`,
        ...overrides,
      };
    }

    function publish(options: Partial<PublishOptions> = {}, io: Partial<PublishIo> = {}) {
      return publishBranchReview(
        { projectRoot: root, includeFindings: false, dryRun: false, ...options },
        { interactive: false, confirm: () => Promise.reject(new Error("must not ask")), ...io },
      );
    }

    it("posts one comment and updates it when published again", async () => {
      await updateGitHub({ comments: [{ id: 1, body: "Looks good", user: { id: USER_ID } }] });
      expect(await publish()).toMatchObject({ kind: "created" });
      const [, first] = await comments();
      expect(first?.body).toContain(
        `**DiffOwl** has no finished review of this whole branch at \`${head.slice(0, 7)}\`.`,
      );

      await reviewBranch();
      expect(await publish()).toMatchObject({ kind: "updated" });
      const after = await comments();
      expect(after).toHaveLength(2);
      expect(after[0]?.body).toBe("Looks good");
      expect(after[1]?.body).toBe(
        [
          COMMENT_MARKER,
          `**DiffOwl** reviewed this branch at \`${head.slice(0, 7)}\`: no warnings or errors. Reviewer: \` opencode:test/model \`.`,
          "",
          "<sub>Checked locally with [DiffOwl](https://github.com/gutierrezje/diffowl)</sub>",
        ].join("\n"),
      );
    });

    it("never edits a comment by someone else or one that only quotes the marker", async () => {
      const others: Comment[] = [
        { id: 1, body: `${COMMENT_MARKER}\nfrom a teammate`, user: { id: USER_ID + 1 } },
        { id: 2, body: `${COMMENT_MARKER}\nfrom a deleted account`, user: null },
        { id: 3, body: `> ${COMMENT_MARKER}\nmy reply`, user: { id: USER_ID } },
      ];
      await updateGitHub({ comments: others });
      expect(await publish()).toMatchObject({ kind: "created" });
      expect((await comments()).slice(0, 3)).toEqual(others);
      expect(await comments()).toHaveLength(4);
    });

    it("counts the branch's actionable findings and keeps their content out of the comment", async () => {
      const ids = await reviewBranch([
        finding("fixed"),
        finding("dismissed"),
        finding("deferred"),
        finding("open"),
        finding("informational", { severity: "info" }),
      ]);
      const state = await openStateDatabase(join(root, ".diffowl"));
      fixFinding(state.db, ids[0]!, {
        actor: "user",
        note: "private note",
        verifiedBy: ["private command"],
      });
      dismissFinding(state.db, ids[1]!, { actor: "user", reason: "private reason" });
      deferFinding(state.db, ids[2]!, { actor: "user", reason: "private reason" });
      closeStateDatabase(state);

      await publish();
      const [comment] = await comments();
      expect(comment?.body).toContain(
        `reviewed this branch at \`${head.slice(0, 7)}\`: 4 findings, 1 fixed, 1 dismissed, 1 deferred, 1 open. Reviewer: \` opencode:test/model \`.\n`,
      );
      expect(comment?.body).not.toMatch(/Title of|Body of|evidence|secret-path|private/);

      await publish({ includeFindings: true });
      const [detailed] = await comments();
      expect(detailed?.body.split("\n").filter((line) => line.startsWith("- "))).toEqual([
        "- **Open** error: ` Title of open ` in ` src/secret-path.ts:3 `",
        "- **Deferred** error: ` Title of deferred ` in ` src/secret-path.ts:3 `<br>Reason: ` private reason `",
        "- **Dismissed** error: ` Title of dismissed ` in ` src/secret-path.ts:3 `<br>Reason: ` private reason `",
      ]);
      expect(detailed?.body).not.toMatch(/private note|private command|Body of/);
    });

    describe("a review that is no longer current", () => {
      it("still says the branch was reviewed after the base moves", async () => {
        await reviewBranch();
        await git("checkout", "main");
        base = await commit("export const price = 10;\nexport const tax = 1;\n");
        await git("checkout", "feature");
        await updateGitHub();
        await publish();
        expect((await comments())[0]?.body).toContain(
          `reviewed this branch at \`${head.slice(0, 7)}\`: no warnings or errors. The review was not against the latest \` main \`.`,
        );
      });

      it("says when a stacked branch was reviewed against another base", async () => {
        const parentTip = head;
        head = await commit("export const price = 13;\n");
        await reviewBranch();
        head = await commit("export const price = 14;\n");
        await updateGitHub({
          branches: { main: base, parent: parentTip },
          pullRequests: [pullRequest({ baseRefName: "parent" })],
        });
        await publish();
        expect((await comments())[0]?.body).toContain(
          `except 1 commit: no warnings or errors. No current review covers \`${head.slice(0, 7)}\`. The review was not against the latest \` parent \`.`,
        );
      });

      it("accepts an older base once the branch has merged the current one", async () => {
        await reviewBranch();
        await git("checkout", "main");
        await writeFile(join(root, "tax.ts"), "export const tax = 1;\n");
        await git("add", ".");
        await git("commit", "-m", "base work");
        base = await git("rev-parse", "HEAD");
        await git("checkout", "feature");
        await git("merge", "--no-edit", "main");
        await writeFile(join(root, ".diffowl.yml"), "min_confidence: high\n");
        head = await commit("export const price = 13;\n");
        await updateGitHub();
        await publish();
        expect((await comments())[0]?.body).toContain(
          `except 1 commit: no warnings or errors. No current review covers \`${head.slice(0, 7)}\`. DiffOwl's settings`,
        );
      });

      it("does not present a review of the last commit as one of the branch", async () => {
        const from = head;
        head = await commit("export const price = 13;\n");
        await updateGitHub();
        await reviewBranch([], { from });
        await publish();
        expect((await comments())[0]?.body).toContain("no finished review of this whole branch");
      });

      it("does not count a merge of another branch as one commit", async () => {
        await reviewBranch();
        await git("checkout", "-b", "other", base);
        await writeFile(join(root, "other.ts"), "export const other = 1;\n");
        await git("add", ".");
        await git("commit", "-m", "other work");
        await git("checkout", "feature");
        await git("merge", "--no-edit", "other");
        head = await git("rev-parse", "HEAD");
        await updateGitHub();
        await publish();
        expect((await comments())[0]?.body).toContain("no finished review of this whole branch");
      });

      it("does not count a review that read no files under other settings", async () => {
        await reviewBranch([], { skippedReason: ALL_FILES_EXCLUDED });
        await writeFile(join(root, ".diffowl.yml"), "min_confidence: high\n");
        head = await commit("export const price = 13;\n");
        await updateGitHub();
        await publish();
        expect((await comments())[0]?.body).toContain("no finished review of this whole branch");
      });

      it("does not count a commit whose review read no files under other settings", async () => {
        await reviewBranch();
        const from = head;
        head = await commit("export const price = 13;\n");
        await reviewBranch([], { from, targetKind: "commit", skippedReason: ALL_FILES_EXCLUDED });
        await writeFile(join(root, ".diffowl.yml"), "min_confidence: high\n");
        head = await commit("export const price = 14;\n");
        await updateGitHub();
        await publish();
        expect((await comments())[0]?.body).toContain("except 2 commits: no warnings or errors.");
      });

      it("says when the settings excluded every changed file", async () => {
        await reviewBranch([], { skippedReason: ALL_FILES_EXCLUDED });
        await publish();
        expect((await comments())[0]?.body).toContain(
          `**DiffOwl** found no files to review on this branch at \`${head.slice(0, 7)}\`, because its settings exclude them.`,
        );
        expect((await comments())[0]?.body).not.toContain("Reviewer");
      });

      it("names the commits that no review covers, oldest first", async () => {
        await reviewBranch();
        const first = await commit("export const price = 13;\n");
        head = await commit("export const price = 14;\n");
        await updateGitHub();
        await publish();
        expect((await comments())[0]?.body).toContain(
          `reviewed this branch at \`${head.slice(0, 7)}\`, except 2 commits: no warnings or errors. No current review covers \`${first.slice(0, 7)}\`, \`${head.slice(0, 7)}\`.`,
        );
      });

      it("does not count a commit reviewed at another depth, even after the base moves", async () => {
        await reviewBranch([], { model: "acme/branch" });
        const from = head;
        head = await commit("export const price = 13;\n");
        await reviewBranch([], {
          from,
          targetKind: "commit",
          depth: "shallow",
          model: "acme/shallow",
        });
        const uncovered = `except 1 commit: no warnings or errors. No current review covers \`${head.slice(0, 7)}\`.`;
        const reviewer = "Reviewer: ` opencode:acme/branch `.";
        await updateGitHub();
        await publish();
        expect((await comments())[0]?.body).toContain(`${uncovered} ${reviewer}`);

        await git("checkout", "main");
        base = await commit("export const price = 10;\nexport const tax = 1;\n");
        await git("checkout", "feature");
        await updateGitHub();
        await publish();
        expect((await comments())[0]?.body).toContain(
          `${uncovered} The review was not against the latest \` main \`. ${reviewer}`,
        );
      });

      it("shortens a long list of commits that no review covers", async () => {
        await reviewBranch();
        const missing: string[] = [];
        for (let price = 13; price < 20; price++) {
          missing.push((await commit(`export const price = ${price};\n`)).slice(0, 7));
        }
        head = await git("rev-parse", "HEAD");
        await updateGitHub();
        await publish();
        const body = (await comments())[0]?.body;
        expect(body).toContain("except 7 commits");
        expect(body).toContain(
          `No current review covers ${missing
            .slice(0, 5)
            .map((sha) => `\`${sha}\``)
            .join(", ")} and 2 more.`,
        );
      });

      it("names each reviewer whose review covers the branch, and no other", async () => {
        await reviewBranch([], { model: "acme/first" });
        const from = head;
        head = await commit("export const price = 13;\n");
        await reviewBranch([], { from, targetKind: "commit", model: "acme/second" });
        await updateGitHub();
        await publish();
        expect((await comments())[0]?.body).toContain(
          "no warnings or errors. Reviewers: ` opencode:acme/first `, ` opencode:acme/second `.",
        );

        await reviewBranch([], { model: "latest", effectiveModel: "acme/third" });
        await publish();
        expect((await comments())[0]?.body).toContain("Reviewer: ` opencode:acme/third `.");
      });

      it("counts a review stored as cursor and names it Grok Build", async () => {
        await reviewBranch([], { backend: "cursor", model: "grok-4.7" });
        await publish();
        expect((await comments())[0]?.body).toContain(
          `reviewed this branch at \`${head.slice(0, 7)}\`: no warnings or errors. Reviewer: \` grok-build:grok-4.7 \`.`,
        );
      });

      it("says when the review settings changed after it", async () => {
        await reviewBranch();
        await writeFile(join(root, ".diffowl.yml"), "min_confidence: high\n");
        head = await commit("export const price = 13;\n");
        await updateGitHub();
        await publish();
        expect((await comments())[0]?.body).toContain(
          `except 1 commit: no warnings or errors. No current review covers \`${head.slice(0, 7)}\`. DiffOwl's settings or review rules have changed since the review.`,
        );
      });
    });

    describe("--include-findings", () => {
      const hostile = "x` @octocat <!-- fixes #12\n\n# Heading ``` <img src=x>";

      it("renders model text as one inert code span on a private repository", async () => {
        await updateGitHub({ private: true });
        await reviewBranch([finding("hostile", { title: hostile })]);
        expect(await publish({ includeFindings: true })).toMatchObject({ kind: "created" });
        const [comment] = await comments();
        expect(comment?.body.split("\n")).toContain(
          "- **Open** error: ```` x` @octocat <!-- fixes #12 # Heading ``` <img src=x> ```` in ` src/secret-path.ts:3 `",
        );
        expect(comment?.body).not.toContain("Body of");
      });

      it("needs a person to confirm a pre-existing finding on a public repository", async () => {
        await reviewWithPreExistingFinding();
        expect(await publish({ includeFindings: true })).toEqual({ kind: "not-interactive" });
        const declined = vi.fn<PublishIo["confirm"]>().mockResolvedValue(false);
        expect(
          await publish({ includeFindings: true }, { interactive: true, confirm: declined }),
        ).toEqual({ kind: "declined" });
        expect(await comments()).toEqual([]);

        const accepted = vi.fn<PublishIo["confirm"]>().mockResolvedValue(true);
        await publish({ includeFindings: true }, { interactive: true, confirm: accepted });
        const [comment] = await comments();
        expect(comment?.body).toContain("- **Pre-existing** error: ` Title of merged bug `");
        expect(accepted.mock.calls[0]?.[0].body).toBe(comment?.body);
      });

      it("still needs confirmation for a pre-existing finding after a new commit", async () => {
        await reviewWithPreExistingFinding();
        head = await commit("export const price = 13;\n");
        await updateGitHub();
        const dryRun = await publish({ includeFindings: true, dryRun: true });
        // Readiness no longer treats the finding as pre-existing.
        expect(dryRun).toMatchObject({ body: expect.stringContaining("- **Open** error") });
        expect(await publish({ includeFindings: true })).toEqual({ kind: "not-interactive" });
      });

      it("does not ask about a fixed pre-existing finding, because it is only counted", async () => {
        const id = await reviewWithPreExistingFinding();
        const state = await openStateDatabase(join(root, ".diffowl"));
        fixFinding(state.db, id, { actor: "user", note: "fixed", verifiedBy: ["test"] });
        closeStateDatabase(state);
        expect(await publish({ includeFindings: true })).toMatchObject({ kind: "created" });
        const [comment] = await comments();
        expect(comment?.body).toContain("1 finding, 1 fixed, none open");
        expect(comment?.body).not.toContain("merged bug");
      });

      it("keeps the deferral reason of a pre-existing finding", async () => {
        await updateGitHub({ private: true });
        await reviewWithPreExistingFinding("tracked for the next release");
        await publish({ includeFindings: true });
        expect((await comments())[0]?.body).toMatch(
          /- \*\*Pre-existing\*\* .*<br>Reason: ` tracked for the next release `\n/,
        );
      });

      it("renders a dismissal reason as inert text", async () => {
        const [id] = await reviewBranch([finding("dismissed")]);
        const state = await openStateDatabase(join(root, ".diffowl"));
        dismissFinding(state.db, id!, { actor: "user", reason: hostile });
        closeStateDatabase(state);
        await publish({ includeFindings: true });
        expect((await comments())[0]?.body).toContain(
          "<br>Reason: ```` x` @octocat <!-- fixes #12 # Heading ``` <img src=x> ````\n",
        );
      });

      it.each([
        ["gets a push", () => ({ pullRequests: [pullRequest({ headRefOid: "3".repeat(40) })] })],
        ["is merged", () => ({ pullRequests: [pullRequest({ state: "MERGED" })] })],
        ["is retargeted", () => ({ pullRequests: [pullRequest({ baseRefName: "release" })] })],
        ["has a moved base", () => ({ branches: { main: "4".repeat(40) } })],
      ])("posts nothing when the pull request %s while a person is deciding", async (_, change) => {
        await reviewWithPreExistingFinding();
        const confirm = async () => {
          await updateGitHub(change());
          return true;
        };
        await expect(
          publish({ includeFindings: true }, { interactive: true, confirm }),
        ).rejects.toThrow("changed before the comment was posted");
        expect(await comments()).toEqual([]);
      });

      it("posts nothing when the base moves during a publish that asks nothing", async () => {
        await reviewBranch();
        await updateGitHub({ afterListingComments: { branches: { main: "4".repeat(40) } } });
        await expect(publish()).rejects.toThrow("changed before the comment was posted");
        expect(await comments()).toEqual([]);
      });

      it("keeps the code fence within the length GitHub accepts", async () => {
        await reviewBranch([finding("ticks", { title: `${"`".repeat(1000)} @octocat` })]);
        await publish({ includeFindings: true });
        const [comment] = await comments();
        const fence = "`".repeat(10);
        expect(comment?.body).toContain(`${fence} ${"`".repeat(9)} @octocat ${fence} in`);
      });

      it("does not ask on a public repository about findings in unmerged code", async () => {
        await reviewBranch([finding("open")]);
        expect(await publish({ includeFindings: true })).toMatchObject({ kind: "created" });
        expect((await comments())[0]?.body).toContain("Title of open");
      });

      it("does not ask about a pre-existing finding when the comment has only counts or the repository is private", async () => {
        await reviewWithPreExistingFinding();
        expect(await publish()).toMatchObject({ kind: "created" });
        expect((await comments())[0]?.body).toContain("1 pre-existing");
        expect((await comments())[0]?.body).not.toContain("merged bug");
        await updateGitHub({ private: true });
        expect(await publish({ includeFindings: true })).toMatchObject({ kind: "created" });
      });

      it("keeps a long list within GitHub's comment limit and says what it left out", async () => {
        await updateGitHub({ private: true });
        await reviewBranch(
          Array.from({ length: 40 }, (_, index) =>
            finding(String(index), { title: `${index} ${"long ".repeat(500)}` }),
          ),
        );
        await publish({ includeFindings: true });
        const [comment] = await comments();
        expect(comment!.body.length).toBeLessThan(65_536);
        expect(comment?.body).toMatch(/- \d+ more not shown/);
      });
    });

    it("prints exactly what it would post on a dry run, and posts nothing", async () => {
      await reviewBranch([finding("open")]);
      const dryRun = await publish({ dryRun: true, includeFindings: true });
      expect(await comments()).toEqual([]);
      await publish({ includeFindings: true });
      const [comment] = await comments();
      expect(dryRun).toMatchObject({ kind: "dry-run", body: comment?.body });
    });

    it("omits the attribution when configuration turns it off", async () => {
      await git("checkout", "main");
      await writeFile(join(root, ".diffowl.yml"), "publish:\n  attribution: false\n");
      base = await commit("export const price = 11;\n");
      await git("checkout", "-B", "feature");
      head = await commit("export const price = 13;\n");
      await updateGitHub();
      await publish();
      expect((await comments())[0]?.body).not.toContain("<sub>");
    });

    describe("choosing the pull request", () => {
      it.each([
        { name: "none", numbers: [], message: /No open pull request has the head branch feature/ },
        { name: "several", numbers: [7, 8], message: /Several open pull requests.*7, 8/ },
      ])("refuses when $name match the branch", async ({ numbers, message }) => {
        await updateGitHub({ pullRequests: numbers.map((number) => pullRequest({ number })) });
        await expect(publish()).rejects.toThrow(message);
        expect(await comments()).toEqual([]);
      });

      it("uses the named pull request when several match", async () => {
        await updateGitHub({ pullRequests: [pullRequest(), pullRequest({ number: 8 })] });
        expect(await publish({ pullRequest: 7 })).toMatchObject({ kind: "created" });
      });

      it("finds the pull request when a tag has the branch's name", async () => {
        await reviewBranch();
        await git("tag", "feature");
        expect(await publish()).toMatchObject({ kind: "created" });
      });

      it("refuses a detached HEAD without a number, and a merged pull request", async () => {
        await updateGitHub({ pullRequests: [pullRequest({ state: "MERGED" })] });
        await expect(publish({ pullRequest: 7 })).rejects.toThrow(/7 is merged/);
        await git("checkout", "--detach");
        await expect(publish()).rejects.toThrow(/--pr <number>/);
      });
    });

    describe("matching the pull request's commits", () => {
      it("evaluates readiness against the pull request's own base branch", async () => {
        await reviewBranch();
        const stackedBase = head;
        await git("branch", "stack/one");
        head = await commit("export const price = 14;\n");
        await updateGitHub({
          branches: { main: base, "stack/one": stackedBase },
          pullRequests: [pullRequest({ baseRefName: "stack/one" })],
        });
        await publish();
        // Against main, the review would cover all but one commit.
        expect((await comments())[0]?.body).toContain("no finished review of this whole branch");
      });

      it("asks for a fetch when the base tip is not in the checkout", async () => {
        await updateGitHub({ branches: { main: "1".repeat(40) } });
        await expect(publish()).rejects.toThrow(/base branch main.*git fetch/);
      });

      it.each([
        { name: "ahead", advice: /Push your local commits/ },
        { name: "behind", advice: /Pull the newer commits/ },
        { name: "diverged", advice: /have diverged/ },
        { name: "missing", advice: /does not have that commit/ },
      ])("refuses when the checkout is $name", async ({ name, advice }) => {
        if (name === "ahead") await commit("export const price = 15;\n");
        if (name === "missing") head = "2".repeat(40);
        if (name === "behind" || name === "diverged") {
          head = await commit("export const price = 16;\n");
          await git("reset", "--hard", "HEAD~1");
        }
        if (name === "diverged") await commit("export const price = 17;\n");
        await updateGitHub();
        await expect(publish()).rejects.toThrow(advice);
        expect(await comments()).toEqual([]);
      });
    });

    it.each([
      {
        name: "no login",
        state: { failure: { message: "To get started", code: 4 } },
        text: "gh auth login",
      },
      {
        name: "no network",
        state: { failure: { message: "error connecting to api.github.com", code: 1 } },
        text: "error connecting to api.github.com",
      },
      {
        name: "no permission",
        state: { writeFailure: "gh: Resource not accessible (HTTP 403)" },
        text: "GitHub refused the request",
      },
    ])("explains $name and leaves local state unchanged", async ({ state, text }) => {
      await reviewBranch();
      await updateGitHub(state);
      const database = await readFile(join(root, ".diffowl", "state.db"));
      await expect(publish()).rejects.toThrow(text);
      expect(await readFile(join(root, ".diffowl", "state.db"))).toEqual(database);
      expect(await comments()).toEqual([]);
    });

    describe("automatic updates", () => {
      const autoUpdate = (options: Partial<AutoUpdateOptions> = {}) =>
        autoUpdateComment({
          projectRoot: root,
          includeFindings: false,
          ...options,
        });

      async function dismiss(id: string): Promise<void> {
        const state = await openStateDatabase(join(root, ".diffowl"));
        dismissFinding(state.db, id, { actor: "user", reason: "private reason", commitRef: head });
        closeStateDatabase(state);
      }

      /** Changes GitHub without discarding the posted comments. */
      async function changeGitHub(overrides: Partial<FakeGitHub>): Promise<void> {
        await updateGitHub({ comments: await comments(), ...overrides });
      }

      async function countWrites(): Promise<number> {
        return (await readFile(`${statePath}.log`, "utf8"))
          .split("\n")
          .filter((line) => line.includes("--method")).length;
      }

      it("brings the comment up to date and writes nothing when it already is", async () => {
        const [id] = await reviewBranch([finding("bug")]);
        await publish();
        await dismiss(id!);
        expect(await autoUpdate()).toMatchObject({ kind: "updated" });
        expect((await comments())[0]?.body).toContain("1 finding, 1 dismissed, none open");
        expect(await comments()).toHaveLength(1);

        const writes = await countWrites();
        expect(await autoUpdate()).toMatchObject({ kind: "unchanged" });
        expect(await countWrites()).toBe(writes);
      });

      it("posts a first comment with counts only, once the branch has a finished review", async () => {
        expect(await autoUpdate()).toMatchObject({ kind: "skipped" });
        expect(await comments()).toEqual([]);

        await reviewBranch([finding("bug")]);
        expect(await autoUpdate({ includeFindings: true })).toMatchObject({ kind: "created" });
        const [comment] = await comments();
        expect(comment?.body).toContain("1 finding, 1 open");
        expect(comment?.body).not.toContain("Title of");
      });

      it("never starts a comment on someone else's pull request, but updates one posted there", async () => {
        await updateGitHub({ pullRequests: [pullRequest({ author: { login: "octocat" } })] });
        const [id] = await reviewBranch([finding("bug")]);
        expect(await autoUpdate()).toMatchObject({ kind: "skipped" });
        expect(await comments()).toEqual([]);

        await publish();
        await dismiss(id!);
        expect(await autoUpdate()).toMatchObject({ kind: "updated" });
      });

      it("changes nothing while HEAD is not pushed", async () => {
        await reviewBranch();
        await publish();
        const posted = await comments();
        await commit("export const price = 13;\n");
        expect(await autoUpdate()).toMatchObject({ kind: "no-pull-request" });
        expect(await comments()).toEqual(posted);
      });

      it("picks its own pull request over one from a fork's branch of the same name", async () => {
        const fork = pullRequest({ number: 8, headRefOid: "3".repeat(40) });
        await updateGitHub({ pullRequests: [fork, pullRequest()] });
        await reviewBranch();
        expect(await autoUpdate()).toMatchObject({ kind: "created" });
      });

      it("fails without a change when gh does", async () => {
        const [id] = await reviewBranch([finding("bug")]);
        await publish();
        const posted = await comments();
        await dismiss(id!);
        await changeGitHub({ failure: { message: "error connecting to api.github.com", code: 1 } });
        await expect(autoUpdate()).rejects.toThrow("error connecting");
        expect(await comments()).toEqual(posted);
      });

      it("keeps a posted findings list, dated to its commit, when only counts are allowed", async () => {
        // The title quotes the marker that ends the list.
        const [id] = await reviewBranch([
          finding("bug", { title: "Ends <!-- /diffowl:findings --> early" }),
          finding("other"),
        ]);
        await publish({ includeFindings: true });
        const before = (await comments())[0]!.body.split("\n");
        const list = before.slice(before.indexOf("<!-- diffowl:findings -->"));
        expect(list[1]).toBe(`Findings as of \`${head.slice(0, 7)}\`:`);

        await dismiss(id!);
        await autoUpdate();
        const after = (await comments())[0]!.body.split("\n");
        expect(after[1]).toContain("2 findings, 1 dismissed, 1 open");
        expect(after.slice(after.indexOf("<!-- diffowl:findings -->"))).toEqual(list);
        expect(after.join("\n")).not.toContain("private reason");
      });

      it("refreshes the findings list when the user always includes findings", async () => {
        const [id] = await reviewBranch([finding("bug")]);
        await publish();
        await dismiss(id!);
        await autoUpdate({ includeFindings: true });
        expect((await comments())[0]?.body).toContain("- **Dismissed** error: ` Title of bug `");
      });

      it("does not list a pre-existing finding on a public repository", async () => {
        await publish();
        await reviewWithPreExistingFinding();
        await autoUpdate({ includeFindings: true });
        const [counted] = await comments();
        expect(counted?.body).toContain("1 pre-existing, none open");
        expect(counted?.body).not.toContain("merged bug");

        await changeGitHub({ private: true });
        await autoUpdate({ includeFindings: true });
        expect((await comments())[0]?.body).toContain("Title of merged bug");
      });

      it("leaves a findings list that an earlier version posted", async () => {
        const body = `${COMMENT_MARKER}\n**DiffOwl** reviewed this branch.\n\n- **Open** error: \` Old \` in \` a.ts:1 \``;
        await updateGitHub({ comments: [{ id: 1, body, user: { id: USER_ID } }] });
        await reviewBranch();
        expect(await autoUpdate()).toMatchObject({ kind: "skipped" });
        expect((await comments())[0]?.body).toBe(body);
        expect(await autoUpdate({ includeFindings: true })).toMatchObject({ kind: "updated" });
      });

      it("does not call a finding fixed while the fix may be uncommitted", async () => {
        const [id] = await reviewBranch([finding("bug")]);
        await publish();
        await writeFile(join(root, "price.ts"), "export const price = 10;\n");
        await dismiss(id!);
        expect(await autoUpdate()).toMatchObject({ kind: "skipped" });

        // Unrelated edits do not hold back the fix once it is in a commit on the pull request.
        const fixed = await commit("export const price = 11;\n");
        await changeGitHub({ pullRequests: [pullRequest({ headRefOid: fixed })] });
        await writeFile(join(root, "price.ts"), "export const price = 9;\n");
        expect(await autoUpdate()).toMatchObject({ kind: "updated" });
      });

      it("holds back a decision about a finding from a rewritten commit too", async () => {
        const [id] = await reviewBranch([finding("bug")]);
        await publish();
        await git("commit", "--amend", "-m", "reworded");
        head = await git("rev-parse", "HEAD");
        await changeGitHub({ pullRequests: [pullRequest()] });
        await writeFile(join(root, "price.ts"), "export const price = 10;\n");
        await dismiss(id!);
        expect(await autoUpdate()).toMatchObject({ kind: "skipped" });
      });

      it("does not post a second first comment when a manual publish overlaps", async () => {
        await reviewBranch([finding("bug")]);
        const results = await Promise.allSettled([publish(), autoUpdate(), publish()]);
        const created = results.filter(
          (result) => result.status === "fulfilled" && result.value.kind === "created",
        );
        expect(created).toHaveLength(1);
        expect(await comments()).toHaveLength(1);
      });

      it("does not undo a comment that someone publishes meanwhile", async () => {
        const [id] = await reviewBranch([finding("bug")]);
        await publish();
        const [posted] = await comments();
        await dismiss(id!);
        const newer = { ...posted!, body: `${COMMENT_MARKER}\nPublished by hand` };
        await changeGitHub({ afterListingComments: { comments: [newer] } });
        await expect(autoUpdate()).rejects.toThrow("comment changed");
        expect(await comments()).toEqual([newer]);
      });

      it("fetches a moved base without moving any branch", async () => {
        const remote = join(scratch, "acme", "shop.git");
        const other = join(scratch, "other");
        await git("clone", "--bare", root, remote);
        await git("remote", "add", "origin", remote);
        await git("fetch", "origin");
        await git("clone", "--branch", "main", remote, other);
        await writeFile(join(other, "tax.ts"), "export const tax = 1;\n");
        await git("-C", other, "add", ".");
        await git("-C", other, "commit", "-m", "move main");
        await git("-C", other, "push", "origin", "main");
        const movedBase = await git("-C", other, "rev-parse", "HEAD");
        const refs = await git("for-each-ref");
        await reviewBranch();
        await updateGitHub({ branches: { main: movedBase } });

        expect(await autoUpdate()).toMatchObject({ kind: "created" });
        expect((await comments())[0]?.body).toContain("not against the latest ` main `");
        expect(await git("for-each-ref")).toBe(refs);
      });
    });

    it("explains a missing gh", async () => {
      const { stdout: gitPath } = await execa("which", ["git"]);
      const bin = join(scratch, "git-only");
      await mkdir(bin);
      await execa("ln", ["-s", gitPath, join(bin, "git")]);
      vi.stubEnv("PATH", bin);
      await expect(publish()).rejects.toThrow("https://cli.github.com");
    });
  },
);
