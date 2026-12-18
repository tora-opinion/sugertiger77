import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import picomatch from "picomatch";
import type { Tool } from "../types.js";
import { isInsidePath, resolveWorkspacePath } from "./paths.js";

function assertGlobStaysInside(pattern: string): void {
  const normalized = pattern.replace(/\\/g, "/");
  if (/(?:^|[/{,])\.\.(?=\/|[,}]|$)/.test(normalized) || /(?:^|[{,])\//.test(normalized) || /[A-Za-z]:\//.test(normalized)) {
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
    const matches: Array<{ file: string; mtime: number }> = [];
    const matcher = picomatch(args.pattern.replace(/\\/g, "/"), { dot: true });
    async function visit(directory: string, ancestors: ReadonlySet<string>): Promise<void> {
      let realDirectory: string;
      try { realDirectory = await realpath(directory); } catch { return; }
      if (!isInsidePath(cwd, realDirectory) || ancestors.has(realDirectory)) return;
      const nextAncestors = new Set(ancestors).add(realDirectory);
      let entries;
      try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        const file = path.join(directory, entry.name);
        try {
          const real = await realpath(file);
          if (!isInsidePath(cwd, real)) continue;
          const info = await stat(real);
          if (info.isDirectory()) {
            await visit(file, nextAncestors);
          } else if (info.isFile()) {
            const relative = path.relative(cwd, file).split(path.sep).join("/");
            if (matcher(relative)) matches.push({ file, mtime: info.mtimeMs });
          }
        } catch { /* files can disappear while scanning */ }
      }
    }
    await visit(cwd, new Set());
    return matches.sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file)).slice(0, 500).map((item) => path.relative(workspaceRoot, item.file) || ".").join("\n");
  },
};
