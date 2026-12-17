import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import fg from "fast-glob";
import type { Tool } from "../types.js";
import { isInsidePath, resolveWorkspacePath } from "./paths.js";

function assertGlobStaysInside(pattern: string): void {
  const normalized = pattern.replace(/\\/g, "/");
  if (normalized.includes("..") || /(?:^|[{,])\//.test(normalized) || /[A-Za-z]:\//.test(normalized)) {
    throw new Error("Glob: pattern is outside the workspace.");
  }
}

export const globTool: Tool = {
  name: "Glob",
  description: "Find files matching a glob pattern.",
  parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } }, required: ["pattern"], additionalProperties: false },
  readOnly: true,
  async run(args, ctx) {
    if (typeof args.pattern !== "string" || !args.pattern) throw new Error("Glob: pattern is required.");
    assertGlobStaysInside(args.pattern);
    const workspaceRoot = await resolveWorkspacePath(ctx.cwd, ".", "Glob");
    const cwd = await resolveWorkspacePath(ctx.cwd, typeof args.path === "string" ? args.path : ".", "Glob");
    const matches = await fg(args.pattern, { cwd, onlyFiles: true, dot: true, ignore: ["**/node_modules/**", "**/.git/**"], absolute: true, followSymbolicLinks: false });
    const dated: Array<{ file: string; mtime: number }> = [];
    for (const file of matches) {
      try {
        const real = await realpath(file);
        if (!isInsidePath(cwd, real)) continue;
        dated.push({ file: real, mtime: (await stat(real)).mtimeMs });
      } catch { /* files can disappear while scanning */ }
    }
    return dated.sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file)).slice(0, 500).map((item) => path.relative(workspaceRoot, item.file) || ".").join("\n");
  },
};
