import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatPermissionRequest } from "../permissions.js";
import { Session } from "../session.js";
import { editTool } from "../tools/edit.js";
import { globTool } from "../tools/glob.js";
import { grepJsFallback, grepTool } from "../tools/grep.js";
import { readTool } from "../tools/read.js";
import { writeTool } from "../tools/write.js";
import type { ToolContext } from "../types.js";

function context(cwd: string): ToolContext {
  return { cwd, signal: new AbortController().signal, askPermission: async () => true };
}

async function workspaceFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "xcli-security-"));
  const cwd = path.join(root, "work");
  const outside = path.join(root, "secret.txt");
  await mkdir(cwd, { recursive: true });
  await writeFile(outside, "outside-secret\n", "utf8");
  return { root, cwd, outside };
}

test("Read rejects relative and absolute paths outside the workspace", async () => {
  const { root, cwd, outside } = await workspaceFixture();
  try {
    await assert.rejects(readTool.run({ file_path: "../secret.txt" }, context(cwd)), /outside the workspace/);
    await assert.rejects(readTool.run({ file_path: outside }, context(cwd)), /outside the workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Glob and Grep reject search roots outside the workspace", async () => {
  const { root, cwd } = await workspaceFixture();
  try {
    await assert.rejects(globTool.run({ pattern: "*.txt", path: ".." }, context(cwd)), /outside the workspace/);
    await assert.rejects(grepJsFallback({ pattern: "outside-secret", path: ".." }, cwd), /outside the workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Glob rejects patterns that escape the search root", async () => {
  const { root, cwd, outside } = await workspaceFixture();
  try {
    await assert.rejects(globTool.run({ pattern: "../secret.txt" }, context(cwd)), /outside the workspace/);
    await assert.rejects(globTool.run({ pattern: outside.split(path.sep).join("/") }, context(cwd)), /outside the workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Glob accepts numeric ranges and follows only in-workspace directory links", async (t) => {
  const { root, cwd } = await workspaceFixture();
  try {
    for (const n of [1, 2, 3]) await writeFile(path.join(cwd, `migration-${n}.sql`), `${n}\n`, "utf8");
    const ranged = await globTool.run({ pattern: "migration-{1..3}.sql" }, context(cwd));
    assert.deepEqual(new Set(ranged.split("\n")), new Set(["migration-1.sql", "migration-2.sql", "migration-3.sql"]));

    const docs = path.join(cwd, "docs");
    const versioned = path.join(docs, "v2");
    await mkdir(versioned, { recursive: true });
    await writeFile(path.join(versioned, "guide.md"), "guide\n", "utf8");
    try {
      await symlink(versioned, path.join(docs, "current"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      t.skip(`symlink unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const linked = await globTool.run({ pattern: "**/current/*.md" }, context(cwd));
    assert.equal(linked, path.join("docs", "current", "guide.md"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Write and Edit reject files outside the workspace", async () => {
  const { root, cwd } = await workspaceFixture();
  try {
    await assert.rejects(writeTool.run({ file_path: "../created.txt", content: "x" }, context(cwd)), /outside the workspace/);
    await assert.rejects(editTool.run({ file_path: "../secret.txt", old_string: "outside", new_string: "changed" }, context(cwd)), /outside the workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Write rejects a dangling symlink before it can create a file outside the workspace", async (t) => {
  const { root, cwd } = await workspaceFixture();
  const outsideTarget = path.join(root, "outside-new.txt");
  try {
    try {
      await symlink(outsideTarget, path.join(cwd, "linked.txt"), "file");
    } catch (error) {
      t.skip(`file symlink unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    await assert.rejects(writeTool.run({ file_path: "linked.txt", content: "outside" }, context(cwd)), /outside the workspace/);
    await assert.rejects(readFile(outsideTarget), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Grep searches the canonical validated path instead of a symlink plus parent traversal", async () => {
  const { root, cwd } = await workspaceFixture();
  try {
    const outsideDir = path.join(root, "nested");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(cwd, "secret.txt"), "inside-safe\n", "utf8");
    try {
      await symlink(outsideDir, path.join(cwd, "jump"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      return;
    }
    const result = await grepTool.run({ pattern: "inside-safe|outside-secret", path: "jump/../secret.txt", output_mode: "content" }, context(cwd));
    assert.match(result, /inside-safe/);
    assert.doesNotMatch(result, /outside-secret/);
    assert.equal(result.includes(root), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace paths work below a symlink when the workspace directory is new", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "xcli-security-cwd-link-"));
  const actual = path.join(root, "actual");
  const alias = path.join(root, "alias");
  const cwd = path.join(alias, "new-workspace");
  try {
    await mkdir(actual, { recursive: true });
    await symlink(actual, alias, process.platform === "win32" ? "junction" : "dir");
    await writeTool.run({ file_path: "nested/file.txt", content: "inside" }, context(cwd));
    assert.equal(await readFile(path.join(actual, "new-workspace", "nested", "file.txt"), "utf8"), "inside");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Read rejects a symlink that escapes the workspace", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "xcli-security-link-"));
  const cwd = path.join(root, "work");
  const outsideDir = path.join(root, "outside");
  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "secret.txt"), "outside-secret\n", "utf8");
    try {
      await symlink(outsideDir, path.join(cwd, "linked-outside"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      t.skip(`symlink unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    await assert.rejects(readTool.run({ file_path: "linked-outside/secret.txt" }, context(cwd)), /outside the workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("permission rendering neutralizes terminal control characters from tool input", () => {
  const rendered = formatPermissionRequest({ tool: "Bash", summary: "Bash: echo ok\x1b[2J\x07\r\nrm -rf" });
  assert.equal(rendered.includes("\x1b"), false);
  assert.equal(rendered.includes("\x07"), false);
  assert.equal(rendered.includes("\r"), false);
  assert.match(rendered, /\\x1b\[2J/);
  assert.match(rendered, /\\x07/);
  assert.match(rendered, /\\x0d/);
  assert.match(rendered, /\\x0a/);
  assert.match(rendered, /echo ok/);
  assert.match(rendered, /rm -rf/);
});

test("Session rejects ids that escape the sessions directory", async () => {
  const previousHome = process.env.XCLI_HOME;
  const home = await mkdtemp(path.join(os.tmpdir(), "xcli-session-security-"));
  try {
    process.env.XCLI_HOME = home;
    await mkdir(path.join(home, "sessions"), { recursive: true });
    const meta = { type: "meta", model: "test-model", cwd: "/", createdAt: new Date().toISOString() };
    await writeFile(path.join(home, "escape.jsonl"), `${JSON.stringify(meta)}\n`, "utf8");
    await assert.rejects(Session.load("../escape"), /invalid session id/i);
  } finally {
    if (previousHome === undefined) delete process.env.XCLI_HOME;
    else process.env.XCLI_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
