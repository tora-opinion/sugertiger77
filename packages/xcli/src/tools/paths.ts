import { realpath } from "node:fs/promises";
import path from "node:path";

export function isInsidePath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function outsideWorkspace(tool: string): Error {
  return new Error(`${tool}: path is outside the workspace.`);
}

export async function resolveWorkspacePath(cwd: string, input: string, tool: string): Promise<string> {
  const lexicalRoot = path.resolve(cwd);
  const lexicalTarget = path.resolve(lexicalRoot, input);
  let rootReal = lexicalRoot;
  try {
    rootReal = await realpath(lexicalRoot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  const realRootTarget = path.resolve(rootReal, input);
  const insideLexical = isInsidePath(lexicalRoot, lexicalTarget);
  if (!insideLexical && !isInsidePath(rootReal, realRootTarget)) throw outsideWorkspace(tool);

  const missing: string[] = [];
  let existing = insideLexical ? lexicalTarget : realRootTarget;
  for (;;) {
    let realExisting: string;
    try {
      realExisting = await realpath(existing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      missing.unshift(path.basename(existing));
      existing = parent;
      continue;
    }
    const resolved = path.resolve(realExisting, ...missing);
    if (!isInsidePath(rootReal, resolved)) throw outsideWorkspace(tool);
    return resolved;
  }
}
