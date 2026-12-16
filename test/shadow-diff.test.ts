import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";
import { ShadowGit, type Settings } from "../src/extension.ts";

const run = promisify(execFile);
const roots: string[] = [];

after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function settings(storageDir: string): Settings {
  return {
    enabled: true,
    storageDir,
    largeFileLimitBytes: 2 * 1024 * 1024,
    gitTimeoutMs: 30_000,
    diffConfirm: true,
    diffConfirmContextLines: 3,
    diffConfirmMaxLines: 1200,
  };
}

/** A git workspace plus a shadow store outside it, so the store never shows up in a diff. */
async function gitWorkspace(): Promise<{ root: string; shadow: ShadowGit }> {
  const root = await tempDir("pi-undo-redo-repo-");
  await run("git", ["init", "-q"], { cwd: root });
  await run("git", ["config", "user.name", "test"], { cwd: root });
  await run("git", ["config", "user.email", "test@example.com"], { cwd: root });
  const storageDir = join(await tempDir("pi-undo-redo-store-"), "store");
  return { root, shadow: new ShadowGit(root, "session-git", settings(storageDir)) };
}

describe("diffAgainstSnapshot in a git workspace", () => {
  it("reverses a modified file so the patch shows what restore writes", async () => {
    const { root, shadow } = await gitWorkspace();
    await writeFile(join(root, "a.txt"), "one\n");
    const before = await shadow.track();

    await writeFile(join(root, "a.txt"), "one\ntwo\n");
    const diff = await shadow.diffAgainstSnapshot(before);

    assert.equal(diff.skipped, false);
    assert.deepEqual(diff.files, [{ path: "a.txt", additions: 0, deletions: 1, binary: false }]);
    assert.match(diff.patch, /^-two$/m);
    assert.doesNotMatch(diff.patch, /^\+two$/m);
    assert.equal(diff.additions, 0);
    assert.equal(diff.deletions, 1);
  });

  it("honours zero context lines", async () => {
    const { root, shadow } = await gitWorkspace();
    await writeFile(join(root, "a.txt"), "one\n");
    const before = await shadow.track();
    await writeFile(join(root, "a.txt"), "one\ntwo\n");

    const diff = await shadow.diffAgainstSnapshot(before, undefined, { contextLines: 0 });

    assert.match(diff.patch, /^-two$/m);
    assert.doesNotMatch(diff.patch, /^ one$/m, "0 context lines must not include the neighbouring line");
  });

  it("reports a file created after the snapshot as one the restore deletes", async () => {
    const { root, shadow } = await gitWorkspace();
    await writeFile(join(root, "a.txt"), "one\n");
    const before = await shadow.track();

    await writeFile(join(root, "fresh.txt"), "new\nline\n");
    const diff = await shadow.diffAgainstSnapshot(before);

    assert.deepEqual(diff.files, [{ path: "fresh.txt", additions: 0, deletions: 2, binary: false }]);
    assert.match(diff.patch, /^deleted file mode 100644$/m);
    assert.match(diff.patch, /^-new$/m);
  });

  it("reports a file deleted after the snapshot as one the restore recreates", async () => {
    const { root, shadow } = await gitWorkspace();
    await writeFile(join(root, "gone.txt"), "keep\nme\n");
    const before = await shadow.track();

    await rm(join(root, "gone.txt"));
    const diff = await shadow.diffAgainstSnapshot(before);

    assert.deepEqual(diff.files, [{ path: "gone.txt", additions: 2, deletions: 0, binary: false }]);
    assert.match(diff.patch, /^new file mode 100644$/m);
    assert.match(diff.patch, /^\+keep$/m);
  });

  it("returns an empty file list when the workspace already matches the snapshot", async () => {
    const { root, shadow } = await gitWorkspace();
    await writeFile(join(root, "a.txt"), "one\n");
    const before = await shadow.track();

    const diff = await shadow.diffAgainstSnapshot(before);

    assert.deepEqual(diff.files, []);
    assert.equal(diff.patch, "");
    assert.equal(diff.additions + diff.deletions, 0);
  });

  it("leaves the shadow index clean so the dirty guard still sees the workspace", async () => {
    const { root, shadow } = await gitWorkspace();
    await writeFile(join(root, "a.txt"), "one\n");
    const before = await shadow.track();
    await writeFile(join(root, "a.txt"), "one\ntwo\n");

    const diff = await shadow.diffAgainstSnapshot(before);
    assert.equal(diff.files.length, 1, "the preview still sees the pending change");
    assert.deepEqual(await shadow.dirtyFiles(["a.txt"]), ["a.txt"], "the preview must not stage into the persistent index");
    const leftovers = await readdir(join(shadow.getShadowGitDir()!, "preview")).catch(() => []);
    assert.deepEqual(leftovers, [], "the scratch index is removed after the preview");
  });

  it("flags binary files without line counts", async () => {
    const { root, shadow } = await gitWorkspace();
    await writeFile(join(root, "a.txt"), "one\n");
    const before = await shadow.track();

    await writeFile(join(root, "asset.bin"), Buffer.from([0, 1, 2, 3]));
    const diff = await shadow.diffAgainstSnapshot(before);

    assert.deepEqual(diff.files, [{ path: "asset.bin", additions: 0, deletions: 0, binary: true }]);
    assert.match(diff.patch, /Binary files /);
  });

  it("skips the patch above the configured line limit", async () => {
    const { root, shadow } = await gitWorkspace();
    await writeFile(join(root, "a.txt"), Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n"));
    const before = await shadow.track();

    await writeFile(join(root, "a.txt"), Array.from({ length: 10 }, (_, index) => `changed ${index}`).join("\n"));
    const diff = await shadow.diffAgainstSnapshot(before, undefined, { maxLines: 4 });

    assert.equal(diff.skipped, true);
    assert.equal(diff.patch, "");
    assert.equal(diff.files.length, 1);
    assert.equal(diff.additions, 10);
    assert.equal(diff.deletions, 10);
  });
});

describe("diffAgainstSnapshot in a non-git workspace", () => {
  it("diffs only the explicit paths it was given", async () => {
    const root = await tempDir("pi-undo-redo-fs-");
    const storageDir = join(await tempDir("pi-undo-redo-store-"), "store");
    const shadow = new ShadowGit(root, "session-fs", settings(storageDir));
    await writeFile(join(root, "a.txt"), "one\n");
    const before = await shadow.track(["a.txt"]);

    await writeFile(join(root, "a.txt"), "one\ntwo\n");
    await writeFile(join(root, "fresh.txt"), "new\n");
    const diff = await shadow.diffAgainstSnapshot(before, ["a.txt", "fresh.txt"]);

    assert.deepEqual(diff.files, [
      { path: "a.txt", additions: 0, deletions: 1, binary: false },
      { path: "fresh.txt", additions: 0, deletions: 1, binary: false },
    ]);
    assert.match(diff.patch, /^-two$/m);
    assert.match(diff.patch, /^deleted file mode 100644$/m);
  });

  it("reports a file deleted after the snapshot as one the restore recreates", async () => {
    const root = await tempDir("pi-undo-redo-fs-");
    const storageDir = join(await tempDir("pi-undo-redo-store-"), "store");
    const shadow = new ShadowGit(root, "session-fs", settings(storageDir));
    await writeFile(join(root, "gone.txt"), "keep\nme\n");
    const before = await shadow.track(["gone.txt"]);

    await rm(join(root, "gone.txt"));
    const diff = await shadow.diffAgainstSnapshot(before, ["gone.txt"]);

    assert.deepEqual(diff.files, [{ path: "gone.txt", additions: 2, deletions: 0, binary: false }]);
    assert.match(diff.patch, /^new file mode 100644$/m);
    assert.match(diff.patch, /^\+keep$/m);
  });

  it("returns nothing when no explicit paths are known", async () => {
    const root = await tempDir("pi-undo-redo-fs-");
    const storageDir = join(await tempDir("pi-undo-redo-store-"), "store");
    const shadow = new ShadowGit(root, "session-fs", settings(storageDir));
    await writeFile(join(root, "a.txt"), "one\n");
    const before = await shadow.track(["a.txt"]);

    const diff = await shadow.diffAgainstSnapshot(before);

    assert.deepEqual(diff.files, []);
    assert.equal(diff.patch, "");
  });

  it("leaves the shadow index untouched when previewing an explicit path", async () => {
    const root = await tempDir("pi-undo-redo-fs-");
    const storageDir = join(await tempDir("pi-undo-redo-store-"), "store");
    const shadow = new ShadowGit(root, "session-fs", settings(storageDir));
    await writeFile(join(root, "a.txt"), "one\n");
    const before = await shadow.track(["a.txt"]);
    await writeFile(join(root, "fresh.txt"), "new\n");

    const diff = await shadow.diffAgainstSnapshot(before, ["fresh.txt"]);
    assert.equal(diff.files.length, 1, "the preview still sees the new file");
    assert.deepEqual(await shadow.dirtyFiles(["fresh.txt"]), ["fresh.txt"], "the preview must not stage into the persistent index");
  });
});
