import type * as FsModule from "node:fs";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctor } from "../src/commands/doctor.js";
import { SKDD_HOME_ENV } from "../src/lib/global.js";

// Pass-through fs mock with a one-shot hook on symlinkSync: lets a test change the
// filesystem at a precise point inside `doctor --fix` (between plan and apply).
const fsHook = vi.hoisted(() => ({
  onSymlink: null as null | ((target: string, path: string) => void),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  const symlinkSync: typeof actual.symlinkSync = (target, path, type) => {
    const hook = fsHook.onSymlink;
    if (hook) {
      fsHook.onSymlink = null;
      hook(String(target), String(path));
    }
    return actual.symlinkSync(target, path, type);
  };
  return { ...actual, symlinkSync, default: { ...actual, symlinkSync } };
});

const runUnix = platform() === "win32" ? it.skip : it;

interface Check {
  section: string;
  status: "ok" | "warn" | "error";
  message: string;
  hint?: string;
}

interface Fix {
  kind: "heal-link" | "prune-link" | "remove-dead-link" | "rebuild-registry";
  path: string;
  detail: string;
}

interface Payload {
  checks: Check[];
  counts: { ok: number; warn: number; error: number };
  fixes?: Fix[];
  applied?: {
    mutations: Array<{ action: string; path: string; previous?: string; now?: string }>;
    errors: string[];
    receipt: string | null;
  };
}

const DESC = {
  alpha: "Alpha does the first thing. Use when starting a task.",
  beta: "Beta does the second thing. Use when continuing a task.",
  gamma: "Gamma does the third thing. Use when finishing a task.",
} as const;

function skillMd(name: string, description: string, body = "Do it."): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n## Steps\n\n1. ${body}\n`;
}

function writeSkill(dir: string, name: string, description: string, body?: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), skillMd(name, description, body));
}

function registryMd(rows: Array<[string, string, string, number, string]>): string {
  return [
    "# Skills Registry",
    "",
    "> Auto-maintained.",
    "",
    "## Available Skills",
    "",
    "| Skill | Source | Last Used | Uses | Description |",
    "|-------|--------|-----------|------|-------------|",
    ...rows.map(([n, s, l, u, d]) => `| ${n} | ${s} | ${l} | ${u} | ${d} |`),
    "",
  ].join("\n");
}

const FULL_ROWS: Array<[string, string, string, number, string]> = [
  ["alpha", "local", "", 0, DESC.alpha],
  ["beta", "local", "", 0, DESC.beta],
  ["gamma", "local", "", 0, DESC.gamma],
];

/** Recursive lstat snapshot that never follows symlinks. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) out[r] = `link:${readlinkSync(abs)}`;
      else if (st.isDirectory()) {
        out[r] = "dir";
        walk(abs, r);
      } else out[r] = `file:${readFileSync(abs, "utf8")}`;
    }
  };
  walk(root, "");
  return out;
}

function lstatOrNull(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

let logs: string[] = [];
let origLog: typeof console.log;
let origWarn: typeof console.warn;
let origError: typeof console.error;

function capture() {
  logs = [];
  const push = (...args: unknown[]) => {
    logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  console.log = push as typeof console.log;
  console.warn = push as typeof console.warn;
  console.error = push as typeof console.error;
}

function restore() {
  console.log = origLog;
  console.warn = origWarn;
  console.error = origError;
}

/** Run doctor with --json and parse the single JSON document it prints. */
async function doctorJson(
  opts: Parameters<typeof runDoctor>[0],
): Promise<{ code: number; payload: Payload }> {
  capture();
  let code: number;
  try {
    code = await runDoctor({ ...opts, json: true });
  } finally {
    restore();
  }
  const doc = logs.find((l) => l.trimStart().startsWith("{"));
  if (!doc) throw new Error(`no JSON output; got:\n${logs.join("\n")}`);
  return { code, payload: JSON.parse(doc) as Payload };
}

function mirrors(p: Payload): Check[] {
  return p.checks.filter((c) => c.section === "Mirrors");
}

function mirrorFor(p: Payload, prefix: string): Check[] {
  return mirrors(p).filter((c) => c.message.startsWith(prefix));
}

let colony: string;
let home: string;
let ext: string;
let prev: { skdd?: string; home?: string; machine?: string };

beforeEach(() => {
  origLog = console.log;
  origWarn = console.warn;
  origError = console.error;
  colony = mkdtempSync(join(tmpdir(), "skdd-drv2-colony-"));
  home = mkdtempSync(join(tmpdir(), "skdd-drv2-home-"));
  ext = mkdtempSync(join(tmpdir(), "skdd-drv2-ext-"));
  prev = {
    skdd: process.env[SKDD_HOME_ENV],
    home: process.env.HOME,
    machine: process.env.SKDD_MACHINE,
  };
  process.env[SKDD_HOME_ENV] = colony;
  process.env.HOME = home;
  process.env.SKDD_MACHINE = "doctor-v2-test";
  for (const n of ["alpha", "beta", "gamma"] as const)
    writeSkill(join(colony, "skills"), n, DESC[n]);
  writeFileSync(join(colony, ".skills-registry.md"), registryMd(FULL_ROWS));
});

afterEach(() => {
  restore();
  fsHook.onSymlink = null;
  const put = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  put(SKDD_HOME_ENV, prev.skdd);
  put("HOME", prev.home);
  put("SKDD_MACHINE", prev.machine);
  for (const d of [colony, home, ext]) rmSync(d, { recursive: true, force: true });
});

const colonySkill = (n: string) => join(colony, "skills", n);

describe("doctor -g: per-target Mirrors checks", () => {
  runUnix("populated real ~/.claude/skills missing colony links → warn with count", async () => {
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    symlinkSync(colonySkill("alpha"), join(dir, "alpha"), "dir");
    writeSkill(dir, "mine", "My own skill. Use when testing.");

    const { code, payload } = await doctorJson({ global: true });
    expect(code).toBe(0);
    const claude = mirrorFor(payload, "claude (~/.claude/skills):");
    expect(claude).toHaveLength(1);
    expect(claude[0]!.status).toBe("warn");
    expect(claude[0]!.message).toContain("2 of 3 colony skill(s) not linked: beta, gamma");
  });

  runUnix("dead symlinks → warn listing each with its old target", async () => {
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    symlinkSync(colonySkill("alpha"), join(dir, "alpha"), "dir");
    symlinkSync(colonySkill("beta"), join(dir, "beta"), "dir");
    symlinkSync("../../gone/gamma", join(dir, "gamma"), "dir");
    symlinkSync("/nonexistent-skdd-drv2/old-tool", join(dir, "old-tool"), "dir");

    const { code, payload } = await doctorJson({ global: true });
    expect(code).toBe(0);
    const dead = mirrorFor(payload, "claude (~/.claude/skills):").filter((c) =>
      c.message.includes("dead symlink"),
    );
    expect(dead).toHaveLength(1);
    expect(dead[0]!.status).toBe("warn");
    expect(dead[0]!.message).toContain("2 dead symlink(s)");
    expect(dead[0]!.message).toContain("gamma → ../../gone/gamma");
    expect(dead[0]!.message).toContain("old-tool → /nonexistent-skdd-drv2/old-tool");
    expect(dead[0]!.hint).toMatch(/doctor -g --fix/);
  });

  runUnix("shadow copies: distinguishes identical from diverged", async () => {
    const dir = join(home, ".codex", "skills");
    mkdirSync(dir, { recursive: true });
    writeSkill(dir, "alpha", DESC.alpha); // byte-identical copy
    writeSkill(dir, "beta", DESC.beta, "A locally edited step."); // diverged copy
    symlinkSync(colonySkill("gamma"), join(dir, "gamma"), "dir");

    const { code, payload } = await doctorJson({ global: true });
    expect(code).toBe(0);
    const shadow = mirrorFor(payload, "codex (~/.codex/skills):").filter((c) =>
      c.message.includes("shadow"),
    );
    expect(shadow).toHaveLength(1);
    expect(shadow[0]!.status).toBe("warn");
    expect(shadow[0]!.message).toContain("2 real-dir shadow copies");
    expect(shadow[0]!.message).toContain("1 identical");
    expect(shadow[0]!.message).toContain("1 diverged: beta");
    expect(shadow[0]!.message).not.toMatch(/diverged: [^;]*alpha/);
  });

  runUnix("unloadable entries are flagged; nested grouping dirs and files are not", async () => {
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    for (const n of ["alpha", "beta", "gamma"]) symlinkSync(colonySkill(n), join(dir, n), "dir");
    mkdirSync(join(dir, "no-skill-md"));
    writeFileSync(join(dir, "no-skill-md", "README.md"), "not a skill\n");
    mkdirSync(join(dir, "bad-meta"));
    writeFileSync(join(dir, "bad-meta", "SKILL.md"), "---\nname: bad-meta\n---\n\nbody\n");
    writeSkill(join(dir, "group"), "inner", "Nested skill. Use when grouped.");
    writeFileSync(join(dir, "notes.txt"), "loose file\n");

    const { code, payload } = await doctorJson({ global: true });
    expect(code).toBe(0);
    const claude = mirrorFor(payload, "claude (~/.claude/skills):");
    const unload = claude.filter((c) => c.message.includes("can't load"));
    expect(unload).toHaveLength(1);
    expect(unload[0]!.status).toBe("warn");
    expect(unload[0]!.message).toMatch(
      /2 entries the harness can't load .*: bad-meta, no-skill-md$/,
    );
    expect(unload[0]!.message).not.toContain("group");
    expect(unload[0]!.message).not.toContain("notes.txt");
  });

  runUnix("whole-dir symlink to the colony → ok; absent harness parents not reported", async () => {
    mkdirSync(join(home, ".omp", "agent"), { recursive: true });
    symlinkSync(join(colony, "skills"), join(home, ".omp", "agent", "skills"), "dir");

    const { code, payload } = await doctorJson({ global: true });
    expect(code).toBe(0);
    const omp = mirrorFor(payload, "omp (~/.omp/agent/skills):");
    expect(omp).toHaveLength(1);
    expect(omp[0]!.status).toBe("ok");
    expect(omp[0]!.message).toContain("whole-dir symlink to the colony");
    // No other harness parent dir exists in the fake home.
    expect(mirrors(payload)).toHaveLength(1);
  });

  it("missing skills dir under an existing parent → warn, and doctor does not create it", async () => {
    mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
    mkdirSync(join(home, ".agents"), { recursive: true });

    const { code, payload } = await doctorJson({ global: true });
    expect(code).toBe(0);
    const agy = mirrorFor(payload, "antigravity (~/.gemini/antigravity/skills):");
    expect(agy).toHaveLength(1);
    expect(agy[0]!.status).toBe("warn");
    expect(agy[0]!.message).toContain("skills dir missing — 3 colony skill(s) not linked");
    // goose and agents share ~/.agents/skills → one check naming both.
    const shared = mirrorFor(payload, "goose/agents (~/.agents/skills):");
    expect(shared).toHaveLength(1);
    expect(shared[0]!.message).toContain("skills dir missing");
    expect(existsSync(join(home, ".gemini", "antigravity", "skills"))).toBe(false);
    expect(existsSync(join(home, ".agents", "skills"))).toBe(false);
  });

  runUnix("dangling skills-dir symlink → error and exit 1", async () => {
    mkdirSync(join(home, ".openclaw"), { recursive: true });
    symlinkSync(join(home, "does-not-exist"), join(home, ".openclaw", "skills"), "dir");

    const { code, payload } = await doctorJson({ global: true });
    expect(code).toBe(1);
    const oc = mirrorFor(payload, "openclaw (~/.openclaw/skills):");
    expect(oc).toHaveLength(1);
    expect(oc[0]!.status).toBe("error");
    expect(oc[0]!.message).toContain("skills dir is a dead symlink");
  });
});

/** ~/.claude/skills with one of each dead-link kind + live entries that must survive. */
function seedRepairable(): string {
  const dir = join(home, ".claude", "skills");
  mkdirSync(dir, { recursive: true });
  symlinkSync(colonySkill("alpha"), join(dir, "alpha"), "dir"); // ok
  writeSkill(dir, "beta", DESC.beta, "My local fork."); // diverged shadow (real dir)
  symlinkSync("../../somewhere-old/gamma", join(dir, "gamma"), "dir"); // heal
  symlinkSync("/nonexistent-skdd-drv2/old-tool", join(dir, "old-tool"), "dir"); // broken
  symlinkSync(join(colony, "skills", "vanished"), join(dir, "vanished"), "dir"); // prune
  writeSkill(ext, "foreign-live", "External skill. Use when external.");
  symlinkSync(join(ext, "foreign-live"), join(dir, "foreign-live"), "dir"); // live, unmanaged
  writeSkill(dir, "mine", "My own skill. Use when testing."); // unmanaged real skill
  writeFileSync(join(dir, "notes.txt"), "keep me\n"); // regular file
  // Unsorted registry → --fix should regenerate it.
  writeFileSync(
    join(colony, ".skills-registry.md"),
    registryMd([FULL_ROWS[2]!, FULL_ROWS[0]!, FULL_ROWS[1]!]),
  );
  return dir;
}

describe("doctor -g --dry-run", () => {
  for (const opts of [{ dryRun: true }, { fix: true, dryRun: true }] as const) {
    runUnix(`${JSON.stringify(opts)} mutates nothing and lists every fix`, async () => {
      seedRepairable();
      // A foreign link under a colony name in another harness dir.
      mkdirSync(join(home, ".codex", "skills"), { recursive: true });
      writeSkill(join(ext, "copies"), "alpha", DESC.alpha, "Other copy.");
      symlinkSync(join(ext, "copies", "alpha"), join(home, ".codex", "skills", "alpha"), "dir");
      const before = { home: snapshot(home), colony: snapshot(colony), ext: snapshot(ext) };

      const { code, payload } = await doctorJson({ global: true, ...opts });
      expect(code).toBe(0);
      expect({ home: snapshot(home), colony: snapshot(colony), ext: snapshot(ext) }).toEqual(
        before,
      );
      expect(existsSync(join(colony, ".skdd-forks"))).toBe(false);
      expect(payload.applied).toBeUndefined();

      const fixes = payload.fixes ?? [];
      const summary = fixes
        .map((f) => `${f.kind}:${f.kind === "rebuild-registry" ? f.path : basename(f.path)}`)
        .sort();
      expect(summary).toEqual([
        "heal-link:gamma",
        "prune-link:vanished",
        "rebuild-registry:.skills-registry.md",
        "remove-dead-link:old-tool",
      ]);
      // Live links, shadows, files and unmanaged skills are never fix candidates.
      for (const f of fixes) {
        expect(["alpha", "beta", "foreign-live", "mine", "notes.txt"]).not.toContain(
          basename(f.path),
        );
      }
    });
  }

  it("fixes list is empty on a clean colony", async () => {
    // Registry already in the deterministic rebuilt form: plan one rebuild via --fix first.
    await doctorJson({ global: true, fix: true });
    const { payload } = await doctorJson({ global: true, dryRun: true });
    expect(payload.fixes).toEqual([]);
  });
});

describe("doctor -g --fix", () => {
  runUnix("repairs only dead links, records a receipt, and regenerates the registry", async () => {
    const dir = seedRepairable();
    const codexDir = join(home, ".codex", "skills");
    mkdirSync(codexDir, { recursive: true });
    writeSkill(join(ext, "copies"), "alpha", DESC.alpha, "Other copy.");
    symlinkSync(join(ext, "copies", "alpha"), join(codexDir, "alpha"), "dir");
    const shadowBefore = snapshot(join(dir, "beta"));
    const mineBefore = snapshot(join(dir, "mine"));

    const { code, payload } = await doctorJson({ global: true, fix: true });
    expect(code).toBe(0);
    expect(payload.applied?.errors).toEqual([]);

    // Healed: colony-named dead link now resolves to the canonical skill.
    expect(lstatSync(join(dir, "gamma")).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(dir, "gamma"))).toBe(realpathSync(colonySkill("gamma")));
    // Removed: unrelated dead link and dead link into the colony.
    expect(lstatOrNull(join(dir, "old-tool"))).toBeNull();
    expect(lstatOrNull(join(dir, "vanished"))).toBeNull();
    // Untouched: live links (managed, unmanaged, foreign), shadows, files, unmanaged skills.
    expect(readlinkSync(join(dir, "alpha"))).toBe(colonySkill("alpha"));
    expect(readlinkSync(join(dir, "foreign-live"))).toBe(join(ext, "foreign-live"));
    expect(readlinkSync(join(codexDir, "alpha"))).toBe(join(ext, "copies", "alpha"));
    expect(lstatSync(join(dir, "beta")).isDirectory()).toBe(true);
    expect(snapshot(join(dir, "beta"))).toEqual(shadowBefore);
    expect(snapshot(join(dir, "mine"))).toEqual(mineBefore);
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("keep me\n");
    // --fix never adds new links (that is `sync`'s job).
    expect(lstatOrNull(join(codexDir, "beta"))).toBeNull();

    // Receipt.
    const forks = join(colony, ".skdd-forks");
    expect(existsSync(join(forks, ".gitignore"))).toBe(true);
    const stamps = readdirSync(forks).filter((n) => n !== ".gitignore");
    expect(stamps).toHaveLength(1);
    expect(readdirSync(join(forks, stamps[0]!))).toEqual(["doctor-receipt.json"]); // shadow not moved
    const receiptPath = join(forks, stamps[0]!, "doctor-receipt.json");
    expect(realpathSync(payload.applied!.receipt!)).toBe(realpathSync(receiptPath));
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as {
      kind: string;
      mutations: Array<{ action: string; path: string; previous?: string }>;
    };
    expect(receipt.kind).toBe("doctor");
    const byName = (n: string) => receipt.mutations.find((m) => basename(m.path) === n);
    expect(byName("old-tool")).toMatchObject({
      action: "broken",
      previous: "/nonexistent-skdd-drv2/old-tool",
    });
    expect(byName("gamma")).toMatchObject({
      action: "heal",
      previous: "../../somewhere-old/gamma",
    });
    expect(byName("vanished")).toMatchObject({
      action: "prune",
      previous: join(colony, "skills", "vanished"),
    });
    expect(receipt.mutations.some((m) => m.action === "registry")).toBe(true);
    for (const n of ["alpha", "beta", "foreign-live", "mine", "notes.txt"]) {
      expect(byName(n)).toBeUndefined();
    }

    // Registry regenerated: sorted, every skill present.
    const md = readFileSync(join(colony, ".skills-registry.md"), "utf8");
    const rows = md
      .split("\n")
      .filter((l) => /^\| (alpha|beta|gamma) \|/.test(l))
      .map((l) => l.split("|")[1]!.trim());
    expect(rows).toEqual(["alpha", "beta", "gamma"]);

    // Post-fix report (same run) and a fresh run: no dead links left.
    expect(mirrors(payload).some((c) => c.message.includes("dead symlink"))).toBe(false);
    const again = await doctorJson({ global: true });
    expect(again.code).toBe(0);
    expect(mirrors(again.payload).some((c) => c.message.includes("dead symlink"))).toBe(false);
    const plan = await doctorJson({ global: true, dryRun: true });
    expect(plan.payload.fixes).toEqual([]);
  });

  runUnix("a dead link whose text changed after planning is left alone", async () => {
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    for (const n of ["alpha", "beta"]) symlinkSync(colonySkill(n), join(dir, n), "dir");
    symlinkSync("../../somewhere-old/gamma", join(dir, "gamma"), "dir"); // heal (applied first)
    const oldTool = join(dir, "old-tool");
    symlinkSync("/nonexistent-skdd-drv2/old-tool", oldTool, "dir"); // broken (applied after)

    // While --fix heals gamma, someone repoints old-tool to a different (still dead) target.
    fsHook.onSymlink = (_target, path) => {
      expect(basename(path)).toBe("gamma");
      unlinkSync(oldTool);
      symlinkSync("/nonexistent-skdd-drv2/replaced-by-user", oldTool, "dir");
    };

    const { code, payload } = await doctorJson({ global: true, fix: true });
    expect(fsHook.onSymlink).toBeNull(); // the hook fired
    expect(readlinkSync(oldTool)).toBe("/nonexistent-skdd-drv2/replaced-by-user");
    expect(realpathSync(join(dir, "gamma"))).toBe(realpathSync(colonySkill("gamma")));
    expect(code).toBe(1);
    expect(payload.applied?.errors).toEqual([
      expect.stringMatching(/old-tool: no longer the same dead symlink — left untouched$/),
    ]);
    const receipt = JSON.parse(readFileSync(payload.applied!.receipt!, "utf8")) as {
      mutations: Array<{ path: string }>;
    };
    expect(receipt.mutations.some((m) => basename(m.path) === "old-tool")).toBe(false);
  });
});

describe("doctor -g: registry drift", () => {
  const CONFLICTED = [
    "# Skills Registry",
    "",
    "> Auto-maintained.",
    "",
    "## Available Skills",
    "",
    "| Skill | Source | Last Used | Uses | Description |",
    "|-------|--------|-----------|------|-------------|",
    "<<<<<<< HEAD",
    `| alpha | local | 2026-01-01 | 5 | ${DESC.alpha} |`,
    `| beta | local | 2026-03-03 | 1 | ${DESC.beta} |`,
    "=======",
    `| alpha | local | 2026-02-01 | 2 | ${DESC.alpha} |`,
    `| gamma | local | 2026-04-04 | 7 | ${DESC.gamma} |`,
    ">>>>>>> origin/main",
    "",
  ].join("\n");

  it("conflict markers → Registry error; --fix merges both sides", async () => {
    writeFileSync(join(colony, ".skills-registry.md"), CONFLICTED);

    const before = await doctorJson({ global: true });
    expect(before.code).toBe(1);
    const err = before.payload.checks.filter(
      (c) => c.section === "Registry" && c.status === "error",
    );
    expect(err.map((c) => c.message)).toContain(
      ".skills-registry.md contains git conflict markers",
    );

    const fixed = await doctorJson({ global: true, fix: true });
    expect(fixed.code).toBe(0);
    expect(fixed.payload.checks.filter((c) => c.status === "error")).toEqual([]);
    const md = readFileSync(join(colony, ".skills-registry.md"), "utf8");
    expect(md).not.toMatch(/^(<{7}|={7}|>{7})/m);
    const rows = md.split("\n").filter((l) => /^\| (alpha|beta|gamma) \|/.test(l));
    expect(rows).toEqual([
      `| alpha | local | 2026-02-01 | 5 | ${DESC.alpha} |`,
      `| beta | local | 2026-03-03 | 1 | ${DESC.beta} |`,
      `| gamma | local | 2026-04-04 | 7 | ${DESC.gamma} |`,
    ]);
  });

  it("an out-of-date description → warn naming that row only", async () => {
    writeFileSync(
      join(colony, ".skills-registry.md"),
      registryMd([FULL_ROWS[0]!, ["beta", "local", "", 0, "An old beta blurb."], FULL_ROWS[2]!]),
    );
    const { code, payload } = await doctorJson({ global: true });
    expect(code).toBe(0);
    const stale = payload.checks.filter(
      (c) => c.section === "Registry" && c.message.includes("out of date"),
    );
    expect(stale).toHaveLength(1);
    expect(stale[0]!.status).toBe("warn");
    expect(stale[0]!.message).toMatch(
      /1 registry row\(s\) out of date with their SKILL\.md: beta$/,
    );
  });

  runUnix("a symlinked entry in the canonical dir is not 'missing from registry'", async () => {
    writeSkill(ext, "vendor", "Vendor skill. Use when vendored.");
    symlinkSync(join(ext, "vendor"), join(colony, "skills", "vendor"), "dir");

    const { code, payload } = await doctorJson({ global: true });
    expect(code).toBe(0);
    const reg = payload.checks.filter((c) => c.section === "Registry");
    expect(reg.some((c) => c.message.includes("missing from registry"))).toBe(false);
    expect(reg.some((c) => c.status === "ok" && c.message.includes("in sync"))).toBe(true);
    // And --fix's rebuild does not index it either.
    await doctorJson({ global: true, fix: true });
    expect(readFileSync(join(colony, ".skills-registry.md"), "utf8")).not.toContain("vendor");
  });

  runUnix("a row for a symlinked canonical entry is not stale, and --fix keeps it", async () => {
    writeSkill(ext, "vendor", "Vendor skill. Use when vendored.");
    symlinkSync(join(ext, "vendor"), join(colony, "skills", "vendor"), "dir");
    // Unsorted, so --fix has a real reason to rewrite the file.
    writeFileSync(
      join(colony, ".skills-registry.md"),
      registryMd([
        ["vendor", "github:acme/vendor", "", 3, "Vendor skill. Use when vendored."],
        ...FULL_ROWS,
      ]),
    );

    const { code, payload } = await doctorJson({ global: true });
    expect(code).toBe(0);
    const reg = payload.checks.filter((c) => c.section === "Registry");
    expect(reg.some((c) => c.message.includes("no SKILL.md on disk"))).toBe(false);

    const fixed = await doctorJson({ global: true, fix: true });
    expect(fixed.payload.applied?.errors).toEqual([]);
    const md = readFileSync(join(colony, ".skills-registry.md"), "utf8");
    const names = md
      .split("\n")
      .filter((l) => /^\| [a-z]/.test(l))
      .map((l) => l.split("|")[1]!.trim());
    expect(names).toEqual(["alpha", "beta", "gamma", "vendor"]);
    expect(md).toMatch(/^\| vendor \| github:acme\/vendor \| +\| 3 \| Vendor skill\./m);
  });

  it("a `bundled` row with no folder is not stale, and --fix keeps it", async () => {
    writeFileSync(
      join(colony, ".skills-registry.md"),
      registryMd([["harness-builtin", "bundled", "", 0, "Ships with the harness."], ...FULL_ROWS]),
    );

    const { code, payload } = await doctorJson({ global: true });
    expect(code).toBe(0);
    const reg = payload.checks.filter((c) => c.section === "Registry");
    expect(reg.some((c) => c.message.includes("no SKILL.md on disk"))).toBe(false);
    expect(reg.some((c) => c.status === "ok" && c.message.includes("in sync"))).toBe(true);

    await doctorJson({ global: true, fix: true });
    expect(readFileSync(join(colony, ".skills-registry.md"), "utf8")).toMatch(
      /^\| harness-builtin \| bundled \| +\| 0 \| Ships with the harness\. \|$/m,
    );
  });

  it("global description drift → warn and a rebuild-registry fix", async () => {
    writeFileSync(
      join(colony, ".skills-registry.md"),
      registryMd([FULL_ROWS[0]!, FULL_ROWS[1]!, ["gamma", "local", "", 0, "Curated gamma."]]),
    );
    const { payload } = await doctorJson({ global: true, dryRun: true });
    expect(
      payload.checks.some(
        (c) => c.status === "warn" && /out of date with their SKILL\.md: gamma$/.test(c.message),
      ),
    ).toBe(true);
    expect((payload.fixes ?? []).map((f) => f.kind)).toContain("rebuild-registry");
  });
});

describe("doctor (project mode)", () => {
  let proj: string;

  beforeEach(() => {
    proj = mkdtempSync(join(tmpdir(), "skdd-drv2-proj-"));
    writeSkill(join(proj, "skills"), "alpha", DESC.alpha);
    writeSkill(join(proj, "skills"), "beta", DESC.beta);
    writeFileSync(join(proj, ".skills-registry.md"), registryMd(FULL_ROWS.slice(0, 2)));
    writeFileSync(
      join(proj, "AGENTS.md"), // CLAUDE.md would itself be a claude harness marker
      "# Agent\n\n## Skills\n\nRegistry at .skills-registry.md.\n",
    );
  });

  afterEach(() => {
    rmSync(proj, { recursive: true, force: true });
  });

  runUnix("dead links in a real .claude/skills → warn; --fix repairs them", async () => {
    const dir = join(proj, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    symlinkSync("../../old-place/alpha", join(dir, "alpha"), "dir");
    symlinkSync("../../nowhere/ghost", join(dir, "ghost"), "dir");

    const { code, payload } = await doctorJson({ cwd: proj });
    expect(code).toBe(0);
    const dead = mirrors(payload).filter((c) => c.message.includes("dead symlink"));
    expect(dead).toHaveLength(1);
    expect(dead[0]!.status).toBe("warn");
    expect(dead[0]!.message).toMatch(/^\.claude\/skills: 2 dead symlink\(s\)/);
    expect(dead[0]!.message).toContain("alpha → ../../old-place/alpha");
    expect(dead[0]!.message).toContain("ghost → ../../nowhere/ghost");

    const fixed = await doctorJson({ cwd: proj, fix: true });
    expect(fixed.code).toBe(0);
    expect(fixed.payload.applied?.errors).toEqual([]);
    expect(realpathSync(join(dir, "alpha"))).toBe(realpathSync(join(proj, "skills", "alpha")));
    expect(lstatOrNull(join(dir, "ghost"))).toBeNull();
    expect(lstatOrNull(join(dir, "beta"))).toBeNull(); // --fix doesn't add links
    const forks = join(proj, ".skdd-forks");
    expect(existsSync(join(forks, ".gitignore"))).toBe(true);
    const stamp = readdirSync(forks).find((n) => n !== ".gitignore")!;
    const receipt = JSON.parse(readFileSync(join(forks, stamp, "doctor-receipt.json"), "utf8"));
    expect(receipt.mutations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "broken", previous: "../../nowhere/ghost" }),
      ]),
    );
    expect(mirrors(fixed.payload).some((c) => c.message.includes("dead symlink"))).toBe(false);
  });

  it("v1 project without harness markers → single ok Mirrors check", async () => {
    const { code, payload } = await doctorJson({ cwd: proj });
    expect(code).toBe(0);
    const m = mirrors(payload);
    expect(m).toHaveLength(1);
    expect(m[0]!.status).toBe("ok");
    expect(m[0]!.message).toContain("no harness markers");
    expect(payload.counts.error).toBe(0);
  });

  it("curated descriptions are not drift: no warning, no rebuild fix, file untouched", async () => {
    // Every row present, one description curated by hand, rows not in code-point order.
    const curated = registryMd([
      ["beta", "local", "2026-11-01", 4, "Curated: beta, explained our way."],
      FULL_ROWS[0]!,
    ]);
    const regPath = join(proj, ".skills-registry.md");
    writeFileSync(regPath, curated);

    const plan = await doctorJson({ cwd: proj, dryRun: true });
    expect(plan.code).toBe(0);
    expect(plan.payload.checks.some((c) => c.message.includes("out of date"))).toBe(false);
    expect((plan.payload.fixes ?? []).map((f) => f.kind)).not.toContain("rebuild-registry");

    const fixed = await doctorJson({ cwd: proj, fix: true });
    expect(fixed.code).toBe(0);
    expect(readFileSync(regPath, "utf8")).toBe(curated);
    expect(existsSync(join(proj, ".skdd-forks"))).toBe(false);
  });

  it("a missing row is rebuilt and a custom section is kept verbatim", async () => {
    const recently = [
      "## Recently Forged",
      "",
      "- 2026-12-01 · alpha — first forge, kept by hand (see PR #42)",
      "- *notes* | with a pipe and `code`",
    ].join("\n");
    const regPath = join(proj, ".skills-registry.md");
    writeFileSync(regPath, `${registryMd([FULL_ROWS[0]!])}\n${recently}\n`);

    const plan = await doctorJson({ cwd: proj, dryRun: true });
    expect((plan.payload.fixes ?? []).map((f) => f.kind)).toContain("rebuild-registry");

    const fixed = await doctorJson({ cwd: proj, fix: true });
    expect(fixed.code).toBe(0);
    expect(fixed.payload.applied?.errors).toEqual([]);
    const md = readFileSync(regPath, "utf8");
    expect(md).toContain(`| beta | local |  | 0 | ${DESC.beta} |`);
    expect(md).toContain(`| alpha | local |  | 0 | ${DESC.alpha} |`);
    expect(md).toContain(recently);
    expect(fixed.payload.checks.some((c) => c.section === "Registry" && c.status !== "ok")).toBe(
      false,
    );
  });
});
