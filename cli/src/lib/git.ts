import { spawnSync } from "node:child_process";

export interface GitResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run `git -C <cwd> ...args` synchronously. Never throws for a non-zero exit:
 * callers branch on `ok`. A missing git binary surfaces as `ok: false`.
 * GIT_EDITOR is pinned to `true` so a rebase --continue can never open an
 * editor and hang a non-interactive sync.
 */
export function git(cwd: string, args: string[], input?: string): GitResult {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    input,
    env: { ...process.env, GIT_EDITOR: "true", GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    ok: r.status === 0,
    code: r.status ?? -1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? (r.error ? r.error.message : ""),
  };
}

export function isGitWorkTree(cwd: string): boolean {
  const r = git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  return r.ok && r.stdout.trim() === "true";
}

/**
 * Subset of `relPaths` (relative to `cwd`) that git ignores. Empty when `cwd`
 * isn't a work tree — ignore rules only exist inside a repo.
 */
export function gitIgnored(cwd: string, relPaths: string[]): Set<string> {
  if (relPaths.length === 0 || !isGitWorkTree(cwd)) return new Set();
  // check-ignore exits 1 when nothing matches — that is not an error.
  const r = git(cwd, ["check-ignore", "--stdin"], `${relPaths.join("\n")}\n`);
  return new Set(
    r.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
}
