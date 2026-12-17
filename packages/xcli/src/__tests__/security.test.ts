import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatPermissionRequest } from "../permissions.js";
import { Session } from "../session.js";
import { editTool } from "../tools/edit.js";
import { globTool } from "../tools/glob.js";
import { grepJsFallback } from "../tools/grep.js";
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

test("Write and Edit reject files outside the workspace", async () => {
  const { root, cwd } = await workspaceFixture();
  try {
    await assert.rejects(writeTool.run({ file_path: "../created.txt", content: "x" }, context(cwd)), /outside the workspace/);
    await assert.rejects(editTool.run({ file_path: "../secret.txt", old_string: "outside", new_string: "changed" }, context(cwd)), /outside the workspace/);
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
  const rendered = formatPermissionRequest({ tool: "Bash", summary: "Bash: echo ok\x1b[2J\x07\rafter" });
  assert.equal(rendered.includes("\x1b[2J"), false);
  assert.equal(rendered.includes("\x07"), false);
  assert.equal(rendered.includes("\r"), false);
  assert.match(rendered, /echo ok/);
  assert.match(rendered, /after/);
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
