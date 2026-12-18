import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

export function isInsidePath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function outsideWorkspace(tool: string): Error {
  return new Error(`${tool}: path is outside the workspace.`);
}

async function realpathAllowMissing(target: string, tool: string): Promise<string> {
  const missing: string[] = [];
  let existing = target;
  for (;;) {
    try {
      return path.resolve(await realpath(existing), ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      try {
        if ((await lstat(existing)).isSymbolicLink()) throw outsideWorkspace(tool);
      } catch (statError) {
        const statCode = (statError as NodeJS.ErrnoException).code;
        if (statCode !== "ENOENT" && statCode !== "ENOTDIR") throw statError;
      }
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

export async function resolveWorkspacePath(cwd: string, input: string, tool: string): Promise<string> {
  const lexicalRoot = path.resolve(cwd);
  const lexicalTarget = path.resolve(lexicalRoot, input);
  const rootReal = await realpathAllowMissing(lexicalRoot, tool);
  const targetReal = await realpathAllowMissing(lexicalTarget, tool);
  if (!isInsidePath(rootReal, targetReal)) throw outsideWorkspace(tool);
  return targetReal;
}
