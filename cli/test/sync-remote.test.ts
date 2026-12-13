import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSync, syncRemote } from "../src/commands/sync.js";
import { SKDD_HOME_ENV } from "../src/lib/global.js";
import { parseJsonRegistry, parseMarkdownRegistry } from "../src/lib/registry.js";
import { planRegistryRebuild, writeRegistryRebuild } from "../src/lib/registry-rebuild.js";

// Real git across three repos: generous budgets so a loaded machine never flakes.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const ENV_KEYS = [
  SKDD_HOME_ENV,
  "HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
];

let base: string;
let anvil: string;
let rasmakina: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];
let origLog: typeof console.log;
let origWarn: typeof console.warn;
let origError: typeof console.error;

function git(cwd: string, args: string[]): string {
  const r = spawnSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "init.defaultBranch=main",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8", env: process.env },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} (${cwd}): ${r.stderr}`);
  return r.stdout.trim();
}

function writeSkill(repo: string, name: string, description: string, body = ""): void {
  mkdirSync(join(repo, "skills", name), { recursive: true });
  writeFileSync(
    join(repo, "skills", name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n${body}`,
  );
}

function regenerateAndCommit(repo: string, message: string): string {
  writeRegistryRebuild(repo, planRegistryRebuild(repo));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function setRegistryRow(repo: string, name: string, lastUsed: string, uses: number): void {
  const p = join(repo, ".skills-registry.md");
  const lines = readFileSync(p, "utf8").split("\n");
  const i = lines.findIndex((l) => l.startsWith(`| ${name} |`));
  const cells = lines[i]!.split(" | ");
  cells[2] = lastUsed;
  cells[3] = String(uses);
  lines[i] = cells.join(" | ");
  writeFileSync(p, lines.join("\n"));
}

function editColony(repo: string, edit: (m: Record<string, unknown>) => void): void {
  const p = join(repo, ".colony.json");
  const m = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  edit(m);
  writeFileSync(p, `${JSON.stringify(m, null, 2)}\n`);
}

function registryRows(repo: string) {
  return parseMarkdownRegistry(readFileSync(join(repo, ".skills-registry.md"), "utf8")).skills;
}

function head(repo: string): string {
  return git(repo, ["rev-parse", "HEAD"]);
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  base = mkdtempSync(join(tmpdir(), "skdd-sync-remote-"));
  const home = join(base, "home");
  mkdirSync(home);
  process.env.HOME = home;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_AUTHOR_NAME = "t";
  process.env.GIT_AUTHOR_EMAIL = "t@t";
  process.env.GIT_COMMITTER_NAME = "t";
  process.env.GIT_COMMITTER_EMAIL = "t@t";

  const origin = join(base, "origin.git");
  git(base, ["init", "-q", "--bare", origin]);
  const seed = join(base, "seed");
  git(base, ["init", "-q", seed]);
  writeSkill(seed, "hello", "Say hi. Use when greeting.");
  writeFileSync(join(seed, "notes.txt"), "seed notes\n");
  writeFileSync(
    join(seed, ".colony.json"),
    `${JSON.stringify({ name: "colony", version: "1", skills: [], skillRegistry: [] }, null, 2)}\n`,
  );
  regenerateAndCommit(seed, "seed");
  git(seed, ["remote", "add", "origin", origin]);
  git(seed, ["push", "-q", "-u", "origin", "main"]);

  anvil = join(base, "anvil");
  rasmakina = join(base, "rasmakina");
  git(base, ["clone", "-q", origin, anvil]);
  git(base, ["clone", "-q", origin, rasmakina]);
  process.env[SKDD_HOME_ENV] = rasmakina;

  logs = [];
  origLog = console.log;
  origWarn = console.warn;
  origError = console.error;
  const push = (...args: unknown[]) => {
    logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  console.log = push as typeof console.log;
  console.warn = push as typeof console.warn;
  console.error = push as typeof console.error;
});

afterEach(() => {
  console.log = origLog;
  console.warn = origWarn;
  console.error = origError;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(base, { recursive: true, force: true });
});

describe("sync --remote: registry conflicts regenerate", () => {
  it("rebases both machines' new skills with a merged, sorted registry", async () => {
    writeSkill(anvil, "kilo", "Kilo skill. Use when kilo.");
    const anvilSha = regenerateAndCommit(anvil, "anvil: add kilo");
    git(anvil, ["push", "-q"]);
    writeSkill(rasmakina, "lima", "Lima skill. Use when lima.");
    regenerateAndCommit(rasmakina, "rasmakina: add lima");

    const code = await runSync({ global: true, remote: true, apply: true, json: true });
    expect(code).toBe(0);
    const payload = JSON.parse(logs.at(-1)!);
    expect(payload.remote.ok).toBe(true);
    expect(payload.remote.pulled).toBe(true);
    expect(payload.remote.regenerated).toBeGreaterThanOrEqual(1);

    // Linear history: anvil's commit underneath, rasmakina's replayed on top.
    expect(git(rasmakina, ["rev-parse", "HEAD~1"])).toBe(anvilSha);
    expect(git(rasmakina, ["log", "-1", "--format=%s"])).toBe("rasmakina: add lima");
    expect(git(rasmakina, ["status", "--porcelain", "--untracked-files=no"])).toBe("");
    expect(existsSync(join(rasmakina, ".git", "rebase-merge"))).toBe(false);

    for (const f of [".skills-registry.md", ".colony.json"]) {
      expect(readFileSync(join(rasmakina, f), "utf8")).not.toMatch(/^(<{7}|={7}|>{7})/m);
    }
    expect(registryRows(rasmakina).map((s) => s.name)).toEqual(["hello", "kilo", "lima"]);
    const colony = JSON.parse(readFileSync(join(rasmakina, ".colony.json"), "utf8"));
    expect(colony.skills.map((s: { name: string }) => s.name)).toEqual(["hello", "kilo", "lima"]);
    // Committed result is already in deterministic form.
    expect(planRegistryRebuild(rasmakina).changed).toBe(false);
  });

  it("syncRemote reports the regenerated commit count", () => {
    writeSkill(anvil, "kilo", "Kilo.");
    regenerateAndCommit(anvil, "anvil: add kilo");
    git(anvil, ["push", "-q"]);
    writeSkill(rasmakina, "lima", "Lima.");
    regenerateAndCommit(rasmakina, "rasmakina: add lima");

    const report = syncRemote(rasmakina, true);
    expect(report.ok).toBe(true);
    expect(report.pulled).toBe(true);
    expect(report.behind).toBe(1);
    expect(report.ahead).toBe(1);
    expect(report.regenerated).toBe(1);
    expect(report.upstream).toBe("origin/main");
  });

  it("merges usage stats: max Uses and latest Last Used across both sides", () => {
    setRegistryRow(anvil, "hello", "2026-11-01", 8);
    regenerateAndCommit(anvil, "anvil: bump hello");
    git(anvil, ["push", "-q"]);
    setRegistryRow(rasmakina, "hello", "2026-12-01", 3);
    regenerateAndCommit(rasmakina, "rasmakina: bump hello");

    const report = syncRemote(rasmakina, true);
    expect(report.ok).toBe(true);
    expect(report.regenerated).toBe(1);
    const hello = registryRows(rasmakina).find((s) => s.name === "hello")!;
    expect(hello.uses).toBe(8);
    expect(hello.lastUsed).toBe("2026-12-01");
    expect(readFileSync(join(rasmakina, ".skills-registry.md"), "utf8")).not.toContain("<<<<<<<");
  });
});

describe("sync --remote: non-registry conflicts abort", () => {
  it("aborts on a SKILL.md conflict, leaving HEAD and working tree untouched", () => {
    writeSkill(anvil, "hello", "Anvil wording. Use when greeting.");
    regenerateAndCommit(anvil, "anvil: reword hello");
    git(anvil, ["push", "-q"]);
    writeSkill(rasmakina, "hello", "Rasmakina wording. Use when greeting.");
    regenerateAndCommit(rasmakina, "rasmakina: reword hello");
    writeFileSync(join(rasmakina, "notes.txt"), "uncommitted local notes\n");

    const before = {
      head: head(rasmakina),
      status: git(rasmakina, ["status", "--porcelain"]),
      skill: readFileSync(join(rasmakina, "skills", "hello", "SKILL.md"), "utf8"),
      registry: readFileSync(join(rasmakina, ".skills-registry.md"), "utf8"),
    };
    const report = syncRemote(rasmakina, true);
    expect(report.ok).toBe(false);
    expect(report.pulled).toBe(false);
    expect(report.conflicts).toEqual(["skills/hello/SKILL.md"]);
    expect(report.message).toMatch(/aborted/);

    expect(head(rasmakina)).toBe(before.head);
    expect(git(rasmakina, ["status", "--porcelain"])).toBe(before.status);
    expect(readFileSync(join(rasmakina, "skills", "hello", "SKILL.md"), "utf8")).toBe(before.skill);
    expect(readFileSync(join(rasmakina, ".skills-registry.md"), "utf8")).toBe(before.registry);
    expect(readFileSync(join(rasmakina, "notes.txt"), "utf8")).toBe("uncommitted local notes\n");
    expect(existsSync(join(rasmakina, ".git", "rebase-merge"))).toBe(false);
    expect(existsSync(join(rasmakina, ".git", "rebase-apply"))).toBe(false);
    expect(git(rasmakina, ["stash", "list"])).toBe("");
  });

  it("runSync exits 1 and prints the remote report as JSON on abort", async () => {
    writeSkill(anvil, "hello", "Anvil wording.");
    regenerateAndCommit(anvil, "anvil");
    git(anvil, ["push", "-q"]);
    writeSkill(rasmakina, "hello", "Rasmakina wording.");
    const localSha = regenerateAndCommit(rasmakina, "rasmakina");

    const code = await runSync({ global: true, remote: true, apply: true, json: true });
    expect(code).toBe(1);
    const payload = JSON.parse(logs.at(-1)!);
    expect(payload.remote.ok).toBe(false);
    expect(payload.remote.conflicts).toEqual(["skills/hello/SKILL.md"]);
    expect(head(rasmakina)).toBe(localSha);
  });
});

describe("sync --remote: dry run, preconditions, autostash", () => {
  it("dry run fetches but does not move HEAD", async () => {
    writeSkill(anvil, "kilo", "Kilo.");
    const anvilSha = regenerateAndCommit(anvil, "anvil: add kilo");
    git(anvil, ["push", "-q"]);
    const before = head(rasmakina);

    const report = syncRemote(rasmakina, false);
    expect(report.ok).toBe(true);
    expect(report.pulled).toBe(false);
    expect(report.behind).toBe(1);
    expect(report.message).toMatch(/would rebase/);
    expect(head(rasmakina)).toBe(before);
    expect(git(rasmakina, ["rev-parse", "origin/main"])).toBe(anvilSha);
    expect(existsSync(join(rasmakina, "skills", "kilo"))).toBe(false);

    expect(await runSync({ global: true, remote: true })).toBe(0);
    expect(head(rasmakina)).toBe(before);
  });

  it("reports up to date when nothing is incoming", () => {
    const report = syncRemote(rasmakina, true);
    expect(report.ok).toBe(true);
    expect(report.pulled).toBe(false);
    expect(report.behind).toBe(0);
    expect(report.message).toMatch(/up to date/);
  });

  it("fails clearly outside a git repository", async () => {
    const plain = join(base, "plain");
    mkdirSync(join(plain, "skills"), { recursive: true });
    const report = syncRemote(plain, true);
    expect(report.ok).toBe(false);
    expect(report.message).toMatch(/not a git repository/);

    process.env[SKDD_HOME_ENV] = plain;
    expect(await runSync({ global: true, remote: true, apply: true })).toBe(1);
  });

  it("fails clearly when the branch has no upstream", () => {
    const lone = join(base, "lone");
    git(base, ["init", "-q", lone]);
    writeSkill(lone, "hello", "Hi.");
    regenerateAndCommit(lone, "init");
    const report = syncRemote(lone, true);
    expect(report.ok).toBe(false);
    expect(report.message).toMatch(/no upstream/);
  });

  it("keeps an uncommitted local edit across the rebase (autostash)", () => {
    writeSkill(anvil, "kilo", "Kilo.");
    const anvilSha = regenerateAndCommit(anvil, "anvil: add kilo");
    git(anvil, ["push", "-q"]);
    writeSkill(rasmakina, "hello", "Say hi. Use when greeting.", "\nLocal draft step.\n");
    const edited = readFileSync(join(rasmakina, "skills", "hello", "SKILL.md"), "utf8");

    const report = syncRemote(rasmakina, true);
    expect(report.ok).toBe(true);
    expect(report.pulled).toBe(true);
    expect(head(rasmakina)).toBe(anvilSha);
    expect(readFileSync(join(rasmakina, "skills", "hello", "SKILL.md"), "utf8")).toBe(edited);
    expect(git(rasmakina, ["status", "--porcelain", "--untracked-files=no"])).toBe(
      "M skills/hello/SKILL.md",
    );
    expect(git(rasmakina, ["stash", "list"])).toBe("");
    expect(existsSync(join(rasmakina, "skills", "kilo", "SKILL.md"))).toBe(true);
  });
});

describe("sync --remote: safety regressions", () => {
  it("aborts when .colony.json sides differ in a hand-authored key", () => {
    editColony(anvil, (m) => {
      m.version = "2";
    });
    regenerateAndCommit(anvil, "anvil: version 2");
    git(anvil, ["push", "-q"]);
    editColony(rasmakina, (m) => {
      m.version = "3";
    });
    const localSha = regenerateAndCommit(rasmakina, "rasmakina: version 3");
    const colonyBefore = readFileSync(join(rasmakina, ".colony.json"), "utf8");

    const report = syncRemote(rasmakina, true);
    expect(report.ok).toBe(false);
    expect(report.pulled).toBe(false);
    expect(report.conflicts).toContain(".colony.json");
    expect(report.message).toMatch(/aborted/);
    expect(head(rasmakina)).toBe(localSha);
    expect(git(rasmakina, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(join(rasmakina, ".colony.json"), "utf8")).toBe(colonyBefore);
    expect(git(rasmakina, ["show", "HEAD:.colony.json"])).not.toContain("<<<<<<<");
    expect(existsSync(join(rasmakina, ".git", "rebase-merge"))).toBe(false);
  });

  it("resolves a .colony.json conflict confined to skills[] / skillRegistry[]", () => {
    writeSkill(anvil, "kilo", "Kilo.");
    editColony(anvil, (m) => {
      (m.skillRegistry as unknown[]).push({ name: "kilo", forgedFrom: "anvil" });
    });
    const anvilSha = regenerateAndCommit(anvil, "anvil: forge kilo");
    git(anvil, ["push", "-q"]);
    writeSkill(rasmakina, "lima", "Lima.");
    editColony(rasmakina, (m) => {
      (m.skillRegistry as unknown[]).push({ name: "lima", forgedFrom: "rasmakina" });
    });
    regenerateAndCommit(rasmakina, "rasmakina: forge lima");

    const report = syncRemote(rasmakina, true);
    expect(report.ok).toBe(true);
    expect(report.pulled).toBe(true);
    expect(report.regenerated).toBe(1);
    expect(git(rasmakina, ["rev-parse", "HEAD~1"])).toBe(anvilSha);
    expect(git(rasmakina, ["status", "--porcelain", "--untracked-files=no"])).toBe("");

    const colony = JSON.parse(readFileSync(join(rasmakina, ".colony.json"), "utf8"));
    expect(colony.version).toBe("1");
    expect(colony.skillRegistry).toEqual([
      { name: "kilo", forgedFrom: "anvil" },
      { name: "lima", forgedFrom: "rasmakina" },
    ]);
    expect(colony.skills.map((s: { name: string }) => s.name)).toEqual(["hello", "kilo", "lima"]);
    const sources = Object.fromEntries(registryRows(rasmakina).map((s) => [s.name, s.source]));
    expect(sources).toEqual({ hello: "local", kilo: "anvil", lima: "rasmakina" });
    for (const f of [".skills-registry.md", ".colony.json"]) {
      expect(readFileSync(join(rasmakina, f), "utf8")).not.toMatch(/^(<{7}|={7}|>{7})/m);
      expect(git(rasmakina, ["show", `HEAD:${f}`])).not.toMatch(/^(<{7}|={7}|>{7})/m);
    }
  });

  for (const apply of [true, false]) {
    it(`refuses up front when an uncommitted edit touches an incoming file (apply=${apply})`, () => {
      writeSkill(anvil, "kilo", "Kilo.");
      const anvilSha = regenerateAndCommit(anvil, "anvil: add kilo");
      git(anvil, ["push", "-q"]);
      setRegistryRow(rasmakina, "hello", "2026-12-01", 5);
      const before = {
        head: head(rasmakina),
        status: git(rasmakina, ["status", "--porcelain"]),
        registry: readFileSync(join(rasmakina, ".skills-registry.md"), "utf8"),
      };

      const report = syncRemote(rasmakina, apply);
      expect(report.ok).toBe(false);
      expect(report.pulled).toBe(false);
      expect(report.conflicts).toEqual([".skills-registry.md"]);
      expect(head(rasmakina)).toBe(before.head);
      expect(git(rasmakina, ["status", "--porcelain"])).toBe(before.status);
      expect(readFileSync(join(rasmakina, ".skills-registry.md"), "utf8")).toBe(before.registry);
      expect(git(rasmakina, ["stash", "list"])).toBe("");
      expect(existsSync(join(rasmakina, "skills", "kilo"))).toBe(false);
      // The fetch itself still happened.
      expect(git(rasmakina, ["rev-parse", "origin/main"])).toBe(anvilSha);
    });
  }

  it("stages the rewritten .skills-registry.json when resolving a markdown conflict", () => {
    writeFileSync(
      join(anvil, ".skills-registry.json"),
      JSON.stringify({ colony: { name: "c", version: "1" }, skills: [], archived: [] }),
    );
    regenerateAndCommit(anvil, "anvil: add json registry");
    git(anvil, ["push", "-q"]);
    git(rasmakina, ["pull", "-q", "--ff-only"]);

    // Agents bump usage in the markdown only; the JSON is untouched on both sides.
    setRegistryRow(anvil, "hello", "2026-11-01", 8);
    git(anvil, ["commit", "-q", "-am", "anvil: bump hello"]);
    git(anvil, ["push", "-q"]);
    setRegistryRow(rasmakina, "hello", "2026-12-01", 3);
    git(rasmakina, ["commit", "-q", "-am", "rasmakina: bump hello"]);

    const report = syncRemote(rasmakina, true);
    expect(report.ok).toBe(true);
    expect(report.regenerated).toBe(1);
    expect(git(rasmakina, ["status", "--porcelain", "--untracked-files=no"])).toBe("");
    const committed = parseJsonRegistry(git(rasmakina, ["show", "HEAD:.skills-registry.json"]));
    const hello = committed.skills.find((s) => s.name === "hello");
    expect(hello?.uses).toBe(8);
    expect(hello?.lastUsed).toBe("2026-12-01");
    expect(committed.colony).toEqual({ name: "c", version: "1" });
  });
});
