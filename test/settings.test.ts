import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { loadSettings } from "../src/extension.ts";

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** Global + project settings files in throwaway dirs, with the agent dir pointed at the global one. */
async function workspace(global: Record<string, unknown>, project: Record<string, unknown> = {}) {
  const agentDir = await tempDir("pi-undo-redo-agent-");
  const cwd = await tempDir("pi-undo-redo-cwd-");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify(global));
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify(project));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const restore = () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  };
  return { cwd, restore };
}

describe("diffConfirm settings", () => {
  it("accepts 0 context lines instead of falling back to the default", async () => {
    const { cwd, restore } = await workspace({ undoRedo: { diffConfirmContextLines: 0 } });
    try {
      const settings = await loadSettings(cwd);
      assert.equal(settings.diffConfirmContextLines, 0);
    } finally {
      restore();
    }
  });

  it("still rejects 0 for the line limit and non-integers", async () => {
    const { cwd, restore } = await workspace({
      undoRedo: { diffConfirmMaxLines: 0, diffConfirmContextLines: 1.5 },
    });
    try {
      const settings = await loadSettings(cwd);
      assert.equal(settings.diffConfirmMaxLines, 1200, "0 would mean 'never preview'");
      assert.equal(settings.diffConfirmContextLines, 3);
    } finally {
      restore();
    }
  });

  it("lets project settings override global ones", async () => {
    const { cwd, restore } = await workspace(
      { undoRedo: { diffConfirm: false, diffConfirmContextLines: 8 } },
      { undoRedo: { diffConfirmContextLines: 0 } },
    );
    try {
      const settings = await loadSettings(cwd);
      assert.equal(settings.diffConfirm, false, "untouched keys keep the global value");
      assert.equal(settings.diffConfirmContextLines, 0);
    } finally {
      restore();
    }
  });
});
