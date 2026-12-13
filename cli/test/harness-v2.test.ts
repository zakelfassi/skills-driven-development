import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runLink } from "../src/commands/link.js";
import { globalSkillsDir, SKDD_HOME_ENV } from "../src/lib/global.js";
import {
  detectAllHarnesses,
  detectHarness,
  HARNESS_IDS,
  HARNESSES,
  normalizeHarness,
  parseHarnessList,
  projectHarnessIds,
  projectSkillsDir,
} from "../src/lib/harness.js";
import { resolveTargets, type SyncConfig } from "../src/lib/sync-config.js";
import { loadState } from "../src/lib/sync-state.js";

const runUnix = platform() === "win32" ? it.skip : it;

let tmp: string;
let home: string;
let prevHome: string | undefined;
let prevSkddHome: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "skdd-harness-v2-"));
  home = join(tmp, "home");
  mkdirSync(home);
  prevHome = process.env.HOME;
  prevSkddHome = process.env[SKDD_HOME_ENV];
  process.env.HOME = home;
  process.env[SKDD_HOME_ENV] = join(tmp, "colony");
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevSkddHome === undefined) delete process.env[SKDD_HOME_ENV];
  else process.env[SKDD_HOME_ENV] = prevSkddHome;
  rmSync(tmp, { recursive: true, force: true });
});

const emptyConfig = (): SyncConfig => ({ targets: [], exclude: [] });

describe("v2 harness profiles", () => {
  it.each([
    ["omp", "~/.omp/agent/skills"],
    ["openclaw", "~/.openclaw/skills"],
    ["hermes", "~/.hermes/skills"],
    ["agents", "~/.agents/skills"],
    ["antigravity", "~/.gemini/antigravity/skills"],
  ] as const)("%s global dir is %s", (id, dir) => {
    expect(HARNESS_IDS).toContain(id);
    expect(HARNESSES[id].globalSkillsDir).toBe(dir);
    expect(globalSkillsDir(id)).toBe(join(home, dir.slice(2)));
  });

  it("openclaw and hermes are global-only (no project skills dir)", () => {
    expect(HARNESSES.openclaw.skillsDir).toBeNull();
    expect(HARNESSES.hermes.skillsDir).toBeNull();
    expect(HARNESSES.omp.skillsDir).toBe(".omp/skills");
    expect(HARNESSES.antigravity.skillsDir).toBe(".agent/skills");
    expect(HARNESSES.agents.skillsDir).toBe(".agents/skills");
  });

  it("globalSkillsDir resolves under HOME for every harness", () => {
    for (const h of HARNESS_IDS) {
      expect(globalSkillsDir(h).startsWith(`${home}/`), h).toBe(true);
      expect(globalSkillsDir(h).endsWith("/skills"), h).toBe(true);
    }
  });
});

describe("normalizeHarness / parseHarnessList", () => {
  it("accepts ids case-insensitively and resolves aliases", () => {
    expect(normalizeHarness("OMP")).toBe("omp");
    expect(normalizeHarness("  Claude ")).toBe("claude");
    expect(normalizeHarness("factory")).toBe("droid");
    expect(normalizeHarness("Factory")).toBe("droid");
    expect(normalizeHarness("agy")).toBe("antigravity");
    expect(normalizeHarness("claude-code")).toBe("claude");
    expect(normalizeHarness("pi")).toBe("omp");
    expect(normalizeHarness("oh-my-pi")).toBe("omp");
    expect(normalizeHarness("nope")).toBeNull();
  });

  it("trims, resolves aliases, dedups, and keeps first-seen order", () => {
    expect(parseHarnessList(" Claude , factory,claude-code, droid ,, pi")).toEqual([
      "claude",
      "droid",
      "omp",
    ]);
  });

  it("accepts extra custom target ids", () => {
    expect(parseHarnessList("work,codex,work", ["work"])).toEqual(["work", "codex"]);
  });

  it("throws on an unknown name, listing every valid id", () => {
    let message = "";
    try {
      parseHarnessList("claude,nope", ["work"]);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("'nope'");
    for (const id of [...HARNESS_IDS, "work"]) expect(message).toContain(id);
  });

  it("does not accept a custom id that was not supplied as extra", () => {
    expect(() => parseHarnessList("work")).toThrow(/Unknown harness 'work'/);
  });
});

describe("project scope for global-only harnesses", () => {
  it("projectSkillsDir throws pointing at --global for openclaw", () => {
    expect(() => projectSkillsDir("openclaw")).toThrow(/--global/);
    expect(() => projectSkillsDir("hermes")).toThrow(/--global/);
    expect(projectSkillsDir("omp")).toBe(".omp/skills");
  });

  it("projectHarnessIds excludes openclaw and hermes", () => {
    const ids = projectHarnessIds();
    expect(ids).not.toContain("openclaw");
    expect(ids).not.toContain("hermes");
    expect(ids).toEqual(expect.arrayContaining(["claude", "omp", "antigravity", "agents"]));
    expect(ids).toHaveLength(HARNESS_IDS.length - 2);
  });
});

describe("v2 harness detection", () => {
  let project: string;
  beforeEach(() => {
    project = join(tmp, "project");
    mkdirSync(project);
  });

  it("detects .omp/skills, .agent/skills and .agents/skills markers", () => {
    for (const m of [".omp/skills", ".agent/skills", ".agents/skills"]) {
      mkdirSync(join(project, m), { recursive: true });
    }
    expect(detectAllHarnesses(project)).toEqual(["omp", "antigravity", "agents"]);
  });

  it("a bare .omp/ dir alone does not detect omp", () => {
    mkdirSync(join(project, ".omp"));
    expect(detectAllHarnesses(project)).toEqual([]);
    expect(detectHarness(project)).toBeNull();
  });

  it("keeps v1 detection order: .claude wins over v2 markers", () => {
    mkdirSync(join(project, ".claude"));
    mkdirSync(join(project, ".omp", "skills"), { recursive: true });
    mkdirSync(join(project, ".agents", "skills"), { recursive: true });
    expect(detectHarness(project)).toBe("claude");
    expect(detectAllHarnesses(project)).toEqual(["claude", "omp", "agents"]);
  });

  it("a lone v2 marker is detected as the single harness", () => {
    mkdirSync(join(project, ".agent", "skills"), { recursive: true });
    expect(detectHarness(project)).toBe("antigravity");
  });
});

describe("runLink project mode with v2 harnesses", () => {
  let project: string;
  beforeEach(() => {
    project = join(tmp, "project");
    mkdirSync(join(project, "skills", "hello"), { recursive: true });
    writeFileSync(
      join(project, "skills", "hello", "SKILL.md"),
      "---\nname: hello\ndescription: Say hi. Use when greeting.\n---\n\n# Hello\n",
    );
  });

  it("refuses openclaw (global-only) without creating anything", async () => {
    const code = await runLink({ cwd: project, harnesses: ["openclaw"], quiet: true });
    expect(code).toBe(1);
    expect(readdirSync(project)).toEqual(["skills"]);
    expect(existsSync(join(home, ".openclaw"))).toBe(false);
  });

  it("refuses a mixed list containing a global-only harness before mirroring any", async () => {
    const code = await runLink({ cwd: project, harnesses: ["omp", "hermes"], quiet: true });
    expect(code).toBe(1);
    expect(readdirSync(project)).toEqual(["skills"]);
  });

  runUnix("mirrors into .omp/skills for omp", async () => {
    const code = await runLink({ cwd: project, harnesses: ["omp"], quiet: true });
    expect(code).toBe(0);
    const mirror = join(project, ".omp", "skills");
    expect(lstatSync(mirror).isSymbolicLink()).toBe(true);
    expect(existsSync(join(mirror, "hello", "SKILL.md"))).toBe(true);
    expect(loadState(project)?.mirrors.map((m) => m.target)).toEqual([".omp/skills"]);
  });
});

describe("resolveTargets (global scope)", () => {
  const root = () => join(tmp, "colony");

  it("includes only harnesses whose parent dir exists", () => {
    mkdirSync(join(home, ".omp", "agent"), { recursive: true });
    mkdirSync(join(home, ".codex"));
    mkdirSync(join(home, ".openclaw"));
    mkdirSync(join(home, ".omp-unrelated"));
    const targets = resolveTargets({ scope: "global", root: root(), config: emptyConfig() });
    expect(targets.map((t) => t.id).sort()).toEqual(["codex", "omp", "openclaw"]);
    const omp = targets.find((t) => t.id === "omp")!;
    expect(omp.path).toBe(join(home, ".omp", "agent", "skills"));
    expect(omp.source).toBe("builtin");
  });

  it("does not treat ~/.omp alone as the omp parent (~/.omp/agent is)", () => {
    mkdirSync(join(home, ".omp"));
    const targets = resolveTargets({ scope: "global", root: root(), config: emptyConfig() });
    expect(targets.map((t) => t.id)).not.toContain("omp");
  });

  it("collapses harnesses sharing ~/.agents/skills into one target", () => {
    mkdirSync(join(home, ".agents"));
    const targets = resolveTargets({ scope: "global", root: root(), config: emptyConfig() });
    expect(targets).toHaveLength(1);
    expect(targets[0]!.path).toBe(join(home, ".agents", "skills"));
    expect(targets[0]!.ids.sort()).toEqual(["agents", "goose"]);
  });

  it("explicit `only` includes a harness even when its parent is missing", () => {
    const targets = resolveTargets({
      scope: "global",
      root: root(),
      config: emptyConfig(),
      only: ["hermes", "agy"],
    });
    expect(targets.map((t) => [t.id, t.path])).toEqual([
      ["hermes", join(home, ".hermes", "skills")],
      ["antigravity", join(home, ".gemini", "antigravity", "skills")],
    ]);
  });

  it("expands a custom target's ~/ path under HOME", () => {
    const config: SyncConfig = {
      targets: [{ id: "work", path: "~/work/agent-skills", label: "Work box" }],
      exclude: [],
    };
    const auto = resolveTargets({ scope: "global", root: root(), config });
    expect(auto).toEqual([
      {
        id: "work",
        ids: ["work"],
        label: "Work box",
        path: join(home, "work", "agent-skills"),
        source: "custom",
      },
    ]);
    const only = resolveTargets({ scope: "global", root: root(), config, only: ["work"] });
    expect(only.map((t) => t.path)).toEqual([join(home, "work", "agent-skills")]);
  });
});
