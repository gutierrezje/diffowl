import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { captureRepositoryState, compareRepositoryStates } from "./repository-guard.js";

const TraceEvent = z.object({
  time: z.string().optional(),
  argv: z.array(z.string()).optional(),
  label: z.string().optional(),
});

const repositories: string[] = [];

describe("repository guard", () => {
  it("rejects an aborted snapshot without leaving Git work running", async () => {
    const directory = await repository();
    const controller = new AbortController();
    controller.abort(new Error("snapshot cancelled"));
    await expect(captureRepositoryState(directory, { signal: controller.signal })).rejects.toThrow(
      "snapshot cancelled",
    );
  });

  it("settles active Git reads before returning cancellation", async () => {
    const directory = await repository();
    const controller = new AbortController();
    const pending = captureRepositoryState(directory, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(Error);
    // Windows refuses this removal while a Git child still owns the cwd.
    await rm(directory, { recursive: true, force: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      repositories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  it("captures the checkout in the directory when the process is bound to another checkout", async () => {
    const author = await repository();
    const pinned = `${author}-pinned`;
    repositories.push(pinned);
    const { stdout: first } = await execa("git", ["rev-parse", "HEAD"], { cwd: author });
    await git(author, ["worktree", "add", "--detach", "-q", pinned, first]);
    await writeFile(join(author, "tracked.txt"), "tracked, then edited");
    await git(author, ["commit", "-q", "-am", "second"]);
    await writeFile(join(author, "tracked.txt"), "edited again during the review");
    // What `git commit` exports to its hooks from a linked worktree.
    vi.stubEnv("GIT_DIR", join(author, ".git"));
    vi.stubEnv("GIT_INDEX_FILE", join(author, ".git", "index"));

    const state = await captureRepositoryState(pinned, { disposable: true });

    expect(state.headSha).toBe(first);
    expect(state.paths).toEqual([]);
  });

  it("captures the index the reviewer can reach, not the one a commit handed its hooks", async () => {
    const directory = await repository();
    // `git commit -a` gives its hooks a temporary index; the reviewer process never sees it.
    vi.stubEnv("GIT_INDEX_FILE", join(directory, ".git", "next-index.lock"));

    const state = await captureRepositoryState(directory);

    expect(state.paths).toEqual([]);
  });

  it("captures identical consecutive snapshots across tracked, staged, unstaged, and untracked state", async () => {
    const directory = await mixedRepository();
    const first = await captureRepositoryState(directory);
    const second = await captureRepositoryState(directory);
    expect(second).toEqual(first);
    expect(first.paths).toEqual(["staged.txt", "unstaged.txt", "untracked.txt"]);
    expect(first.paths).not.toContain("tracked.txt");
    expect(first.entries.every((entry) => !Object.hasOwn(entry, "content"))).toBe(true);
  });

  // Windows denies opening the index while another Git process replaces it.
  it("never reads the index while a sibling Git process rewrites it", async () => {
    const directory = await repository();
    // Same content with a new time makes Git refresh the index.
    await utimes(join(directory, "tracked.txt"), 1, 1);
    const trace = await mkdtemp(join(tmpdir(), "codex-repository-guard-trace-"));
    repositories.push(trace);
    vi.stubEnv("GIT_TRACE2_EVENT", trace);

    const state = await captureRepositoryState(directory, { ignoredPaths: "metadata" });

    expect(state.paths).toEqual([]);
    const processes = await indexActivity(trace);
    expect(processes.some((process) => process.reads)).toBe(true);
    const overlaps = processes
      .filter((process) => process.writes)
      .flatMap((writer) =>
        processes
          .filter(
            (reader) =>
              reader !== writer &&
              reader.reads &&
              reader.start < writer.end &&
              writer.start < reader.end,
          )
          .map((reader) => `${reader.command} during ${writer.command}`),
      );
    expect(overlaps).toEqual([]);
  });

  it("ignores DiffOwl's own live state database files", async () => {
    const directory = await repository();
    await mkdir(join(directory, ".diffowl"));
    await writeFile(join(directory, ".diffowl", "state.db"), "before");
    await writeFile(join(directory, ".diffowl", "state.db-wal"), "before");
    await writeFile(join(directory, ".diffowl", "state.db-shm"), "before");
    const before = await captureRepositoryState(directory);

    await writeFile(join(directory, ".diffowl", "state.db"), "after");
    await writeFile(join(directory, ".diffowl", "state.db-wal"), "after");
    await writeFile(join(directory, ".diffowl", "state.db-shm"), "after");

    expect(compareRepositoryStates(before, await captureRepositoryState(directory))).toEqual({
      kind: "unchanged",
    });
    expect(before.paths).not.toEqual(
      expect.arrayContaining([
        ".diffowl/state.db",
        ".diffowl/state.db-wal",
        ".diffowl/state.db-shm",
      ]),
    );
  });

  it.each([undefined, "metadata", "content"] as const)(
    "ignores files DiffOwl writes while a review runs with ignored paths %s",
    async (ignoredPaths) => {
      const directory = await repository();
      const state = join(directory, ".diffowl");
      for (const name of ["pending-reviews", "pre-existing"])
        await mkdir(join(state, name), { recursive: true });
      await writeFile(join(state, "hook.log"), "before");
      const before = await captureRepositoryState(directory, { ignoredPaths });
      const capture = async () =>
        compareRepositoryStates(before, await captureRepositoryState(directory, { ignoredPaths }));

      for (const name of [
        "hook.log",
        "hook-review.lock",
        "active-hook-review.json",
        "last-hook-status.json",
        "pending-reviews/0123abcd",
        "server.pid",
        "server.lock",
        "policy-acknowledgements.json",
        "pre-existing/0123abcd.json",
      ])
        await writeFile(join(state, name), "after");
      expect(await capture()).toEqual({ kind: "unchanged" });

      await writeFile(join(state, "notes.md"), "not written by DiffOwl");
      expect(await capture()).toEqual({ kind: "changed", changedPaths: [".diffowl/notes.md"] });
    },
  );

  it("guards existing files when the project is below the Git root", async () => {
    vi.stubEnv("GIT_LITERAL_PATHSPECS", "1");
    const directory = await repository();
    const project = join(directory, "pkg");
    await mkdir(project);
    await writeFile(join(directory, ".gitignore"), "*.ignored\n.diffowl/\n");
    const files = ["local.ts", "../root.ts", "local.ignored", "../root.ignored"];
    for (const file of files) await writeFile(join(project, file), "before");
    const before = await captureRepositoryState(project, { ignoredPaths: "metadata" });
    await mkdir(join(directory, ".diffowl", "reviews"), { recursive: true });
    await writeFile(join(directory, ".diffowl", "reviews", "other.md"), "another review");
    await writeFile(join(directory, ".diffowl", "state.db"), "state");
    const sibling = join(directory, "other", ".diffowl");
    await mkdir(join(sibling, "reviews"), { recursive: true });
    await writeFile(join(sibling, "state.db"), "state");
    await writeFile(join(sibling, "reviews", "other.md"), "another review");
    for (const file of files) await writeFile(join(project, file), "after");
    const after = await captureRepositoryState(project, { ignoredPaths: "metadata" });
    expect(compareRepositoryStates(before, after)).toEqual({
      kind: "changed",
      changedPaths: files.sort(),
    });
  });

  it("excludes untracked server output but guards tracked files with runtime names", async () => {
    const directory = await repository();
    const state = join(directory, ".diffowl");
    await mkdir(state);
    await writeFile(join(state, "server.pid"), "1");
    await git(directory, ["add", ".diffowl/server.pid"]);
    await git(directory, ["commit", "-qm", "track server record"]);
    const before = await captureRepositoryState(directory, { ignoredPaths: "metadata" });
    await writeFile(join(state, "server.pid"), "2");
    await writeFile(join(state, "server.lock"), "");
    const after = await captureRepositoryState(directory, { ignoredPaths: "metadata" });
    expect(compareRepositoryStates(before, after)).toEqual({
      kind: "changed",
      changedPaths: [".diffowl/server.pid"],
    });
    await git(directory, ["rm", "--cached", ".diffowl/server.pid"]);
    await mkdir(join(directory, ".git", "info"), { recursive: true });
    for (const ignore of ["", ".diffowl/\n"]) {
      await writeFile(join(directory, ".git", "info", "exclude"), ignore);
      const removed = await captureRepositoryState(directory, { ignoredPaths: "metadata" });
      expect(compareRepositoryStates(before, removed)).toEqual({
        kind: "changed",
        changedPaths: [".diffowl/server.pid"],
      });
    }
  });

  it.skipIf(process.platform === "win32")(
    "does not open an ignored replacement after a staged rename",
    async () => {
      const directory = await repository();
      await git(directory, ["mv", "tracked.txt", "renamed.txt"]);
      await writeFile(join(directory, ".gitignore"), "tracked.txt\n");
      await writeFile(join(directory, "tracked.txt"), "private", { mode: 0 });
      const snapshot = await captureRepositoryState(directory, { ignoredPaths: "metadata" });
      expect(snapshot.entries).toContainEqual(
        expect.objectContaining({ path: "tracked.txt", status: "R " }),
      );
      await utimes(join(directory, "renamed.txt"), 1, 1);
      const touched = await captureRepositoryState(directory, { ignoredPaths: "metadata" });
      expect(compareRepositoryStates(snapshot, touched)).toEqual({ kind: "unchanged" });
    },
  );

  it("does not blame unchanged ignored paths for an index-only change", async () => {
    const directory = await repository();
    await writeFile(join(directory, ".gitignore"), "private\n");
    await writeFile(join(directory, "private"), "ignored");
    const snapshot = async (staged: string) => {
      await writeFile(join(directory, "tracked.txt"), staged);
      await git(directory, ["add", "tracked.txt"]);
      await writeFile(join(directory, "tracked.txt"), "working copy");
      return captureRepositoryState(directory, { ignoredPaths: "metadata" });
    };
    expect(compareRepositoryStates(await snapshot("first"), await snapshot("second"))).toEqual({
      kind: "changed",
      changedPaths: ["<Git diff>"],
    });
  });

  it("reports a commit-only mutation through the HEAD sentinel", async () => {
    const directory = await repository();
    const before = await captureRepositoryState(directory);
    await writeFile(join(directory, "tracked.txt"), "committed mutation\n");
    await git(directory, ["add", "tracked.txt"]);
    await git(directory, ["commit", "-qm", "mutation"]);
    expect(compareRepositoryStates(before, await captureRepositoryState(directory))).toEqual({
      kind: "changed",
      changedPaths: ["<HEAD>"],
    });
  });

  it.each([
    [
      "staged changes",
      async (directory: string) => {
        await writeFile(join(directory, "tracked.txt"), "staged mutation");
        await git(directory, ["add", "tracked.txt"]);
      },
      "tracked.txt",
    ],
    [
      "unstaged changes",
      async (directory: string) => {
        await writeFile(join(directory, "tracked.txt"), "unstaged mutation");
      },
      "tracked.txt",
    ],
    [
      "new untracked files",
      async (directory: string) => {
        await writeFile(join(directory, "new.txt"), "new");
      },
      "new.txt",
    ],
    [
      "deleted untracked files",
      async (directory: string) => {
        await rm(join(directory, "gone.txt"));
      },
      "gone.txt",
    ],
    [
      "changed content at one untracked path",
      async (directory: string) => {
        await writeFile(join(directory, "same.txt"), "after");
      },
      "same.txt",
    ],
  ])("reports %s with a useful literal path", async (_name, prepare, expectedPath) => {
    const directory = await repository();
    if (_name === "deleted untracked files") await writeFile(join(directory, "gone.txt"), "gone");
    if (_name === "changed content at one untracked path")
      await writeFile(join(directory, "same.txt"), "before");
    const before = await captureRepositoryState(directory);
    await prepare(directory);
    const comparison = compareRepositoryStates(before, await captureRepositoryState(directory));
    expect(comparison).toEqual({ kind: "changed", changedPaths: [expectedPath] });
  });

  // The extended prefix gives the path its own root, as a file on another drive has.
  it.runIf(process.platform === "win32")(
    "checks a preference file under another root",
    async () => {
      const directory = await repository();
      const outside = await mkdtemp(join(tmpdir(), "codex-guard-preferences-"));
      repositories.push(outside);
      const path = toNamespacedPath(join(outside, "preferences.yml"));
      await writeFile(path, "before");
      const options = { ignoredPaths: "metadata" as const, preferencePaths: [path] };
      const before = await captureRepositoryState(directory, options);
      await writeFile(path, "changed");
      expect(
        compareRepositoryStates(before, await captureRepositoryState(directory, options)),
      ).toEqual({
        kind: "changed",
        changedPaths: [path],
      });
    },
  );

  it.each([1, 2])("notices when a preference behind %i links becomes blocked", async (links) => {
    const directory = await repository();
    const outside = await mkdtemp(join(tmpdir(), "codex-guard-preferences-"));
    repositories.push(outside);
    const path = join(outside, "preferences");
    // Windows allows a junction without extra rights. Other platforms ignore the type.
    const last = links === 1 ? path : join(outside, "second");
    if (last !== path) await symlink(last, path, "junction");
    await symlink(join(outside, "parent", "target"), last, "junction");
    const options = { ignoredPaths: "metadata" as const, preferencePaths: [path] };
    const before = await captureRepositoryState(directory, options);
    await writeFile(join(outside, "parent"), "");
    const after = await captureRepositoryState(directory, options);
    expect(compareRepositoryStates(before, after).kind).toBe("changed");
  });

  it("notices when a preference below a link becomes blocked", async () => {
    const directory = await repository();
    const outside = await mkdtemp(join(tmpdir(), "codex-guard-preferences-"));
    repositories.push(outside);
    const link = join(outside, "link");
    await symlink(join(outside, "parent", "target"), link, "junction");
    const options = {
      ignoredPaths: "metadata" as const,
      preferencePaths: [join(link, "preferences")],
    };
    const before = await captureRepositoryState(directory, options);
    await writeFile(join(outside, "parent"), "");
    const after = await captureRepositoryState(directory, options);
    expect(compareRepositoryStates(before, after).kind).toBe("changed");
  });

  it("handles a preference below links that lead to each other", async () => {
    const directory = await repository();
    const outside = await mkdtemp(join(tmpdir(), "codex-guard-preferences-"));
    repositories.push(outside);
    await symlink(join(outside, "b", "x"), join(outside, "a"), "junction");
    await symlink(join(outside, "a", "x"), join(outside, "b"), "junction");
    const options = {
      ignoredPaths: "metadata" as const,
      preferencePaths: [join(outside, "a", "preferences")],
      signal: AbortSignal.timeout(10_000),
    };
    // Some systems reject such a loop and others call it missing. Neither may hang.
    await captureRepositoryState(directory, options).catch((error: NodeJS.ErrnoException) => {
      expect(error.code).toBe("ELOOP");
    });
  });

  // Windows needs extra rights for a relative link, and a junction cannot hold this target.
  it.skipIf(process.platform === "win32")(
    "handles a preference link that leads back to itself through a missing folder",
    async () => {
      const directory = await repository();
      const outside = await mkdtemp(join(tmpdir(), "codex-guard-preferences-"));
      repositories.push(outside);
      const path = join(outside, "preferences");
      await symlink("missing/../preferences", path);
      const options = {
        ignoredPaths: "metadata" as const,
        preferencePaths: [path],
        signal: AbortSignal.timeout(3_000),
      };
      const before = await captureRepositoryState(directory, options);
      const after = await captureRepositoryState(directory, options);
      expect(compareRepositoryStates(before, after).kind).toBe("unchanged");
    },
  );

  it("hashes symlink text without following an outside target", async () => {
    const directory = await repository();
    const outside = join(tmpdir(), `codex-guard-target-${Date.now()}`);
    await writeFile(outside, "outside");
    const link = join(directory, "link.txt");
    await symlink(outside, link);
    const before = await captureRepositoryState(directory);
    await rm(link);
    await symlink(`${outside}-other`, link);
    const after = await captureRepositoryState(directory);
    expect(compareRepositoryStates(before, after)).toEqual({
      kind: "changed",
      changedPaths: ["link.txt"],
    });
    await rm(outside, { force: true });
  });

  it("omits ignored files by default and includes stable ignored entries when requested", async () => {
    const directory = await repository();
    await writeFile(join(directory, ".gitignore"), "ignored.txt\n");
    await writeFile(join(directory, "ignored.txt"), "ignored\n");

    const omitted = await captureRepositoryState(directory);
    expect(omitted.paths).not.toContain("ignored.txt");

    const included = await captureRepositoryState(directory, { ignoredPaths: "content" });
    const includedAgain = await captureRepositoryState(directory, { ignoredPaths: "content" });
    expect(included).toEqual(includedAgain);
    expect(included.entries).toContainEqual({
      path: "ignored.txt",
      status: "!!",
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it.skipIf(process.platform === "win32")(
    "checks ignored permissions without opening private files or counting concurrent reports",
    async () => {
      const directory = await repository();
      await writeFile(join(directory, ".gitignore"), "tool\n.diffowl/\n");
      const tool = join(directory, "tool");
      await writeFile(tool, "exit 0\n", { mode: 0o100 });
      const before = await captureRepositoryState(directory, { ignoredPaths: "metadata" });
      await mkdir(join(directory, ".diffowl", "reviews"), { recursive: true });
      await writeFile(join(directory, ".diffowl", "reviews", "other.md"), "concurrent review");
      for (const output of [
        "active-hook-review.json.123.tmp",
        ".hook.log.70ed4e71-0b1c-48ee-8335-b7303388d51e.tmp",
        "server.lock",
        "server.pid",
        "server.pid.70ed4e71-0b1c-48ee-8335-b7303388d51e",
      ])
        await writeFile(join(directory, ".diffowl", output), "runtime state");
      await writeFile(join(directory, ".diffowl", "preferences.yml"), "backend: codex\n");
      await chmod(tool, 0o000);
      const after = await captureRepositoryState(directory, { ignoredPaths: "metadata" });
      expect(compareRepositoryStates(before, after)).toEqual({
        kind: "changed",
        changedPaths: [".diffowl/preferences.yml", "tool"],
      });
    },
  );

  it("ignores the ignore file DiffOwl adds to its directory until someone edits it", async () => {
    const directory = await repository();
    const before = await captureRepositoryState(directory, { ignoredPaths: "metadata" });
    await mkdir(join(directory, ".diffowl"));
    await writeFile(join(directory, ".diffowl", ".gitignore"), "*\n");
    const after = await captureRepositoryState(directory, { ignoredPaths: "metadata" });
    expect(compareRepositoryStates(before, after)).toEqual({ kind: "unchanged" });

    await writeFile(join(directory, ".diffowl", ".gitignore"), "*\n!notes.md\n");
    const edited = await captureRepositoryState(directory, { ignoredPaths: "metadata" });
    await rm(join(directory, ".diffowl", ".gitignore"));
    const removed = await captureRepositoryState(directory, { ignoredPaths: "metadata" });
    const changed = { kind: "changed", changedPaths: [".diffowl/.gitignore"] };
    expect(compareRepositoryStates(after, edited)).toEqual(changed);
    expect(compareRepositoryStates(edited, removed)).toEqual(changed);
  });

  it("detects content changes inside an explicitly included ignored directory", async () => {
    const directory = await repository();
    await writeFile(join(directory, ".gitignore"), "ignored/\n");
    await mkdir(join(directory, "ignored"));
    await writeFile(join(directory, "ignored", "child.txt"), "before");

    const before = await captureRepositoryState(directory, { ignoredPaths: "content" });
    await writeFile(join(directory, "ignored", "child.txt"), "after");
    const after = await captureRepositoryState(directory, { ignoredPaths: "content" });

    expect(compareRepositoryStates(before, after)).toEqual({
      kind: "changed",
      changedPaths: ["ignored/child.txt"],
    });
  });
});

async function repository(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "codex-repository-guard-"));
  repositories.push(directory);
  await git(directory, ["init", "-q"]);
  await git(directory, ["config", "user.email", "test@example.com"]);
  await git(directory, ["config", "user.name", "Test"]);
  await writeFile(join(directory, "tracked.txt"), "tracked");
  await git(directory, ["add", "tracked.txt"]);
  await git(directory, ["commit", "-q", "-m", "initial"]);
  return directory;
}

/** What each traced Git process did to the index, and when it ran. */
async function indexActivity(trace: string) {
  const files = await readdir(trace);
  return Promise.all(
    files.map(async (file) => {
      const lines = (await readFile(join(trace, file), "utf-8")).trim().split("\n");
      const events = lines.map((line) => TraceEvent.parse(JSON.parse(line)));
      const times = events.flatMap((event) => (event.time ? [event.time] : [])).sort();
      return {
        command: events
          .find((event) => event.argv)
          ?.argv?.slice(1)
          .join(" "),
        start: times[0]!,
        end: times.at(-1)!,
        reads: events.some((event) => event.label === "do_read_index"),
        writes: events.some((event) => event.label === "do_write_index"),
      };
    }),
  );
}

async function mixedRepository(): Promise<string> {
  const directory = await repository();
  await writeFile(join(directory, "staged.txt"), "staged");
  await git(directory, ["add", "staged.txt"]);
  await writeFile(join(directory, "unstaged.txt"), "unstaged");
  await writeFile(join(directory, "untracked.txt"), "untracked");
  return directory;
}

async function git(directory: string, args: readonly string[]): Promise<void> {
  await execa("git", [...args], { cwd: directory });
}
