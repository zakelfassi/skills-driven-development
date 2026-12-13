import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runLink } from "../src/commands/link.js";
import { SKDD_HOME_ENV } from "../src/lib/global.js";
import {
  listColonySkills,
  loadSyncConfig,
  MACHINE_ENV,
  resolveMachine,
  resolveTargets,
  type SyncConfig,
} from "../src/lib/sync-config.js";
import { loadState, type SyncState, saveState } from "../src/lib/sync-state.js";

const runUnix = platform() === "win32" ? it.skip : it;

let base: string;
let colony: string;
let home: string;
let prevSkddHome: string | undefined;
let prevHome: string | undefined;
let prevMachine: string | undefined;
const orig = { log: console.log, warn: console.warn, error: console.error };

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "skdd-sync-config-")));
  colony = join(base, "colony");
  home = join(base, "home");
  mkdirSync(join(colony, "skills"), { recursive: true });
  mkdirSync(home, { recursive: true });
  prevSkddHome = process.env[SKDD_HOME_ENV];
  prevHome = process.env.HOME;
  prevMachine = process.env[MACHINE_ENV];
  process.env[SKDD_HOME_ENV] = colony;
  process.env.HOME = home;
  delete process.env[MACHINE_ENV];
  const silent = () => {};
  console.log = silent;
  console.warn = silent;
  console.error = silent;
});

afterEach(() => {
  console.log = orig.log;
  console.warn = orig.warn;
  console.error = orig.error;
  restoreEnv(SKDD_HOME_ENV, prevSkddHome);
  restoreEnv("HOME", prevHome);
  restoreEnv(MACHINE_ENV, prevMachine);
  rmSync(base, { recursive: true, force: true });
});

function writeSkill(parent: string, name: string) {
  mkdirSync(join(parent, name), { recursive: true });
  writeFileSync(
    join(parent, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name}. Use when testing.\n---\n\n# ${name}\n`,
  );
}

function writeStateFile(dir: string, raw: unknown) {
  writeFileSync(join(dir, ".skdd-sync.json"), JSON.stringify(raw, null, 2));
}

const V2_CONFIG = {
  targets: [
    { id: "work-claude", path: "~/work/.claude/skills", label: "Work Claude" },
    { id: "local", path: "agent-skills" },
  ],
  exclude: ["mac-only", "beta-tool"],
  machine: "anvil",
};

// ── sync-state round trip ────────────────────────────────────────────────────

describe("loadState / saveState preserve v2 config", () => {
  it("round-trips targets, exclude and machine alongside mirrors and mcp", () => {
    const original: SyncState = {
      version: 2,
      canonical: "skills",
      mirrors: [{ target: ".claude/skills", mode: "symlink", createdAt: "2026-01-01T00:00:00Z" }],
      mcp: { hosts: { claude: { managed: ["fs"], lastSync: "2026-01-02T00:00:00Z" } } },
      ...V2_CONFIG,
    };
    saveState(base, original);
    const loaded = loadState(base)!;
    expect(loaded).toEqual(original);
    // and a second save/load cycle is stable
    saveState(base, loaded);
    expect(loadState(base)).toEqual(original);
  });

  it("drops malformed target / exclude entries but keeps the valid ones", () => {
    writeStateFile(base, {
      version: 2,
      canonical: "skills",
      mirrors: [],
      targets: [{ id: "ok", path: "~/ok" }, { id: 3, path: "x" }, null, { id: "nopath" }],
      exclude: ["keep", 7, null],
      machine: "",
    });
    const s = loadState(base)!;
    expect(s.targets).toEqual([{ id: "ok", path: "~/ok" }]);
    expect(s.exclude).toEqual(["keep"]);
    expect(s.machine).toBeUndefined();
  });

  runUnix("`skdd link -g` rewriting the state file keeps the v2 keys", async () => {
    writeSkill(join(colony, "skills"), "alpha");
    writeStateFile(colony, { version: 2, canonical: "skills", mirrors: [], ...V2_CONFIG });
    mkdirSync(join(home, ".factory"), { recursive: true });
    expect(await runLink({ global: true, harnesses: ["droid"], quiet: true })).toBe(0);
    const raw = JSON.parse(readFileSync(join(colony, ".skdd-sync.json"), "utf8"));
    expect(raw.mirrors).toHaveLength(1);
    expect(raw.targets).toEqual(V2_CONFIG.targets);
    expect(raw.exclude).toEqual(V2_CONFIG.exclude);
    expect(raw.machine).toBe("anvil");
  });
});

// ── loadSyncConfig ───────────────────────────────────────────────────────────

describe("loadSyncConfig", () => {
  it("defaults when the file is missing or malformed", () => {
    expect(loadSyncConfig(colony)).toEqual({ targets: [], exclude: [] });
    writeFileSync(join(colony, ".skdd-sync.json"), "{ not json");
    expect(loadSyncConfig(colony)).toEqual({ targets: [], exclude: [] });
  });

  it("reads v2 keys leniently, independent of mirror bookkeeping", () => {
    // no version/canonical/mirrors — loadState would reject this, sync config must not
    writeStateFile(colony, {
      targets: [
        { id: "a", path: "~/a", label: "A" },
        { id: "", path: "~/empty-id" },
        { id: "b", path: "" },
        { id: "c", path: "rel", label: 5 },
      ],
      exclude: ["x", 1],
      machine: "  anvil  ",
    });
    expect(loadSyncConfig(colony)).toEqual({
      targets: [
        { id: "a", path: "~/a", label: "A" },
        { id: "c", path: "rel" },
      ],
      exclude: ["x"],
      machine: "anvil",
    });
  });
});

// ── resolveMachine ───────────────────────────────────────────────────────────

describe("resolveMachine", () => {
  const empty: SyncConfig = { targets: [], exclude: [] };

  function writeExclude(name: string, body: string) {
    mkdirSync(join(colony, "machines"), { recursive: true });
    writeFileSync(join(colony, "machines", `${name}.exclude`), body);
  }

  it("prefers SKDD_MACHINE, then config.machine, then the short hostname", () => {
    process.env[MACHINE_ENV] = "laptop";
    expect(resolveMachine(colony, { ...empty, machine: "anvil" })).toMatchObject({
      name: "laptop",
      from: "env",
    });
    process.env[MACHINE_ENV] = "   ";
    expect(resolveMachine(colony, { ...empty, machine: "anvil" })).toMatchObject({
      name: "anvil",
      from: "config",
    });
    delete process.env[MACHINE_ENV];
    expect(resolveMachine(colony, empty)).toMatchObject({
      name: hostname().split(".")[0]?.toLowerCase(),
      from: "hostname",
      excludeFile: null,
    });
  });

  it("reads machines/<name>.exclude with comments, blanks and CRLF, merged with config", () => {
    writeExclude(
      "anvil",
      "# macOS-only skills\r\nmac-only\r\n\r\n  osascript-tool   # needs AppleScript\r\n#all-commented\r\n",
    );
    const m = resolveMachine(colony, { ...empty, machine: "anvil", exclude: ["from-config"] });
    expect(m.excludeFile).toBe(join(colony, "machines", "anvil.exclude"));
    expect([...m.excluded].sort()).toEqual(["from-config", "mac-only", "osascript-tool"]);
  });

  it("another machine's exclude file is not applied", () => {
    writeExclude("anvil", "mac-only\n");
    process.env[MACHINE_ENV] = "laptop";
    const m = resolveMachine(colony, empty);
    expect(m.excludeFile).toBeNull();
    expect(m.excluded.size).toBe(0);
  });
});

// ── listColonySkills ─────────────────────────────────────────────────────────

describe("listColonySkills", () => {
  runUnix("real skill dirs only, sorted by code point, with status", () => {
    const canonical = join(colony, "skills");
    for (const n of ["beta", "Zeta", "alpha", "off"]) writeSkill(canonical, n);
    mkdirSync(join(canonical, "no-skill-md"));
    writeFileSync(join(canonical, "README.md"), "x");
    writeSkill(join(base, "elsewhere"), "linked");
    symlinkSync(join(base, "elsewhere", "linked"), join(canonical, "linked"));
    const skills = listColonySkills(colony, canonical, new Set(["off"]));
    expect(skills).toEqual([
      { name: "Zeta", dir: join(canonical, "Zeta"), status: "active" },
      { name: "alpha", dir: join(canonical, "alpha"), status: "active" },
      { name: "beta", dir: join(canonical, "beta"), status: "active" },
      { name: "off", dir: join(canonical, "off"), status: "excluded" },
    ]);
  });

  it("marks git-ignored skills (dir pattern and glob) as ignored", () => {
    const canonical = join(colony, "skills");
    for (const n of ["keep", "vendor-a", "vendored-b"]) writeSkill(canonical, n);
    writeFileSync(join(colony, ".gitignore"), "skills/vendor-a/\nskills/vendored-*\n");
    expect(spawnSync("git", ["-c", "init.defaultBranch=main", "init", "-q", colony]).status).toBe(
      0,
    );
    const status = Object.fromEntries(
      listColonySkills(colony, canonical).map((s) => [s.name, s.status]),
    );
    expect(status).toEqual({ keep: "active", "vendor-a": "ignored", "vendored-b": "ignored" });
  });

  it("an excluded skill that is also git-ignored reports as excluded", () => {
    const canonical = join(colony, "skills");
    writeSkill(canonical, "vendor-a");
    writeFileSync(join(colony, ".gitignore"), "skills/vendor-a/\n");
    spawnSync("git", ["-c", "init.defaultBranch=main", "init", "-q", colony]);
    expect(listColonySkills(colony, canonical, new Set(["vendor-a"]))[0]?.status).toBe("excluded");
  });
});

// ── resolveTargets ───────────────────────────────────────────────────────────

describe("resolveTargets", () => {
  const empty: SyncConfig = { targets: [], exclude: [] };

  function ids(config: SyncConfig = empty, only?: string[]) {
    return resolveTargets({ scope: "global", root: colony, config, only }).map((t) => t.ids);
  }

  it("global scope only includes harnesses whose parent dir exists", () => {
    expect(ids()).toEqual([]);
    mkdirSync(join(home, ".claude"));
    mkdirSync(join(home, ".openclaw"));
    mkdirSync(join(home, ".omp", "agent"), { recursive: true });
    const targets = resolveTargets({ scope: "global", root: colony, config: empty });
    expect(targets.map((t) => [t.id, t.path])).toEqual([
      ["claude", join(home, ".claude", "skills")],
      ["omp", join(home, ".omp", "agent", "skills")],
      ["openclaw", join(home, ".openclaw", "skills")],
    ]);
  });

  it("goose and agents share ~/.agents/skills → one target", () => {
    mkdirSync(join(home, ".agents"));
    const targets = resolveTargets({ scope: "global", root: colony, config: empty });
    expect(targets).toHaveLength(1);
    expect(targets[0]?.path).toBe(join(home, ".agents", "skills"));
    expect([...(targets[0]?.ids ?? [])].sort()).toEqual(["agents", "goose"]);
  });

  runUnix("a symlinked harness dir dedups onto the real dir's path", () => {
    mkdirSync(join(home, ".codex", "skills"), { recursive: true });
    mkdirSync(join(home, ".claude"));
    symlinkSync(join(home, ".codex", "skills"), join(home, ".claude", "skills"));
    const targets = resolveTargets({ scope: "global", root: colony, config: empty });
    expect(targets).toHaveLength(1);
    expect(targets[0]?.ids).toEqual(["claude", "codex"]);
    expect(targets[0]?.path).toBe(join(home, ".codex", "skills"));
  });

  it("custom targets expand `~/` against HOME and relative paths against the colony", () => {
    const config: SyncConfig = { ...empty, targets: V2_CONFIG.targets };
    const targets = resolveTargets({ scope: "global", root: colony, config });
    expect(targets).toEqual([
      {
        id: "work-claude",
        ids: ["work-claude"],
        label: "Work Claude",
        path: join(home, "work", ".claude", "skills"),
        source: "custom",
      },
      {
        id: "local",
        ids: ["local"],
        label: "local",
        path: join(colony, "agent-skills"),
        source: "custom",
      },
    ]);
  });

  it("`only` selects built-ins by id or alias and custom targets by id", () => {
    const config: SyncConfig = { ...empty, targets: V2_CONFIG.targets };
    // explicit selection does not require the parent dir to exist
    expect(ids(config, ["droid", "local"])).toEqual([["droid"], ["local"]]);
    expect(ids(config, ["factory"])).toEqual([["droid"]]);
  });

  it("project scope uses markers and has no dir for global-only harnesses", () => {
    const project = join(base, "project");
    mkdirSync(join(project, ".omp", "skills"), { recursive: true });
    mkdirSync(join(project, ".claude"), { recursive: true });
    const auto = resolveTargets({ scope: "project", root: project, config: empty });
    expect(auto.map((t) => [t.id, t.path])).toEqual([
      ["claude", join(project, ".claude", "skills")],
      ["omp", join(project, ".omp", "skills")],
    ]);
    expect(
      resolveTargets({ scope: "project", root: project, config: empty, only: ["hermes"] }),
    ).toEqual([]);
  });
});
