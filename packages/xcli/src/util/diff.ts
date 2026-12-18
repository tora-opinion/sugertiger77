import { createTwoFilesPatch } from "diff";
import { stripTerminalControls, t } from "../theme.js";

export function coloredDiff(path: string, before: string, after: string): string {
  const patch = createTwoFilesPatch(path, path, before, after, "before", "after");
  // drop the "Index:" / "===" / "---" / "+++" header; show our own
  // Headers (Index / === / --- / +++) only occur before the first hunk; slicing there keeps
  // content lines such as a removed "-- SQL comment" that would otherwise look like "--- ".
  const all = patch.split("\n");
  const firstHunk = all.findIndex((l) => l.startsWith("@@"));
  const body = firstHunk === -1 ? [] : all.slice(firstHunk);
  const clipped = body.length > 200 ? [...body.slice(0, 199), "… diff truncated after 200 lines"] : body;
  const added = body.filter((l) => l.startsWith("+")).length;
  const removed = body.filter((l) => l.startsWith("-")).length;
  const header = t.bold(stripTerminalControls(path)) + "  " + t.ok(`+${added}`) + " " + t.err(`-${removed}`);
  return [header, ...clipped.map((line) => {
    const clean = stripTerminalControls(line);
    if (clean.startsWith("+")) return t.ok(clean);
    if (clean.startsWith("-")) return t.err(clean);
    if (clean.startsWith("@@")) return t.deep(clean);
    return t.muted(clean);
  })].join("\n");
}
