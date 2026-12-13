import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctor } from "../src/commands/doctor.js";
import { runLink } from "../src/commands/link.js";
import { runSync } from "../src/commands/sync.js";
import { SKDD_HOME_ENV } from "../src/lib/global.js";
import {
  applyTargetPlan,
  describeDiff,
  type PlanItem,
  planTarget,
  type TargetPlan,
} from "../src/lib/per-skill.js";
import { listColonySkills, MACHINE_ENV, type SyncTarget } from "../src/lib/sync-config.js";

const runUnix = platform() === "win32" ? it.skip : it;

let base: string;
let colony: string;
let canonical: string;
let home: string;
let elsewhere: string;
let prevSkddHome: string | undefined;
let prevHome: string | undefined;
let prevMachine: string | undefined;
let logs: string[] = [];
const orig = { log: console.log, warn: console.warn, error: console.error };

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  // realpath: macOS tmpdir lives behind /var → /private/var; keep paths comparable.
  base = realpathSync(mkdtempSync(join(tmpdir(), "skdd-per-skill-")));
  colony = join(base, "colony");
  canonical = join(colony, "skills");
  home = join(base, "home");
  elsewhere = join(base, "elsewhere");
  mkdirSync(canonical, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  prevSkddHome = process.env[SKDD_HOME_ENV];
  prevHome = process.env.HOME;
  prevMachine = process.env[MACHINE_ENV];
  process.env[SKDD_HOME_ENV] = colony;
  process.env.HOME = home;
  delete process.env[MACHINE_ENV];
  logs = [];
  const push = (...args: unknown[]) => {
    logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  console.log = push as typeof console.log;
  console.warn = push as typeof console.warn;
  console.error = push as typeof console.error;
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

// ── fixtures ─────────────────────────────────────────────────────────────────

function skillMd(name: string, version?: string, body = "Body."): string {
  const meta = version ? `metadata:\n  version: "${version}"\n` : "";
  return `---\nname: ${name}\ndescription: ${name} skill. Use when testing.\n${meta}---\n\n# ${name}\n\n${body}\n`;
}

function writeSkill(parent: string, name: string, version?: string, body?: string): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), skillMd(name, version, body));
  return dir;
}

function writeSyncConfig(extra: Record<string, unknown>) {
  writeFileSync(
    join(colony, ".skdd-sync.json"),
    JSON.stringify({ version: 2, canonical: "skills", mirrors: [], ...extra }, null, 2),
  );
}

/** Every entry under `root`, never following symlinks: type + link text / content hash. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) out[r] = `L:${readlinkSync(abs)}`;
      else if (st.isDirectory()) {
        out[r] = "D";
        walk(abs, r);
      } else out[r] = `F:${createHash("sha1").update(readFileSync(abs)).digest("hex")}`;
    }
  };
  if (existsSync(root)) walk(root, "");
  return out;
}

function changedKeys(a: Record<string, string>, b: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => a[k] !== b[k]).sort();
}

/** The single JSON document runSync printed (parsed loosely, like the CLI's consumers). */
function jsonOut() {
  const line = logs.find((l) => l.trimStart().startsWith("{"));
  expect(line, `no JSON in output:\n${logs.join("\n")}`).toBeDefined();
  return JSON.parse(line ?? "");
}

function resolvesTo(link: string, skill: string): boolean {
  return realpathSync(link) === realpathSync(join(canonical, skill));
}

/**
 * A populated ~/.claude/skills exercising every per-skill action:
 *   fresh(link) rel-ok/abs-ok/chain-ok(ok) healme(heal) gone(prune) same/drift(shadow)
 *   foreigner(foreign) squat(conflict) rotten(broken) + 3 unmanaged entries.
 */
function populateClaude(): string {
  for (const n of ["fresh", "rel-ok", "abs-ok", "chain-ok", "healme", "foreigner", "squat"]) {
    writeSkill(canonical, n);
  }
  writeSkill(canonical, "same");
  const driftColony = writeSkill(canonical, "drift", "2", "Colony body.");
  writeFileSync(join(driftColony, "ref.md"), "reference\n");

  const dir = join(home, ".claude", "skills");
  mkdirSync(dir, { recursive: true });
  symlinkSync(relative(dir, join(canonical, "rel-ok")), join(dir, "rel-ok"));
  symlinkSync(join(canonical, "abs-ok"), join(dir, "abs-ok"));
  // 2-hop chain: skills/chain-ok → ../hop/chain-ok → canonical/chain-ok
  mkdirSync(join(home, ".claude", "hop"), { recursive: true });
  symlinkSync(join(canonical, "chain-ok"), join(home, ".claude", "hop", "chain-ok"));
  symlinkSync(join("..", "hop", "chain-ok"), join(dir, "chain-ok"));
  symlinkSync(join(base, "old-install", "healme"), join(dir, "healme"));
  symlinkSync(relative(dir, join(canonical, "gone")), join(dir, "gone"));
  // identical copy (a .DS_Store is noise, not divergence)
  writeSkill(dir, "same");
  writeFileSync(join(dir, "same", ".DS_Store"), "finder junk");
  // diverged copy: older version, changed SKILL.md, a local-only file, missing ref.md
  const driftCopy = writeSkill(dir, "drift", "1", "Copy body.");
  writeFileSync(join(driftCopy, "extra.md"), "local notes\n");
  const now = Date.now() / 1000;
  utimesSync(join(driftColony, "SKILL.md"), now, now);
  utimesSync(join(driftCopy, "SKILL.md"), now - 3 * 86_400, now - 3 * 86_400);
  writeSkill(elsewhere, "foreigner", undefined, "Other foreigner.");
  symlinkSync(join(elsewhere, "foreigner"), join(dir, "foreigner"));
  writeFileSync(join(dir, "squat"), "not a skill\n");
  symlinkSync(join(base, "nowhere", "rotten"), join(dir, "rotten"));
  writeSkill(dir, "mine");
  writeSkill(elsewhere, "mine-link");
  symlinkSync(join(elsewhere, "mine-link"), join(dir, "mine-link"));
  writeFileSync(join(dir, "notes.txt"), "user notes\n");
  return dir;
}

function target(id: string, path: string): SyncTarget {
  return { id, ids: [id], label: id, path, source: "builtin" };
}

function plan(path: string, excluded: string[] = []): TargetPlan {
  return planTarget(
    target("claude", path),
    canonical,
    listColonySkills(colony, canonical, new Set(excluded)),
  );
}

function itemFor(p: TargetPlan, skill: string): PlanItem | undefined {
  return p.items.find((i) => i.skill === skill);
}

// ── planTarget ───────────────────────────────────────────────────────────────

describe("planTarget on a populated harness dir", () => {
  runUnix("classifies every entry with the right action", () => {
    const dir = populateClaude();
    const p = plan(dir);
    expect(p.state).toBe("per-skill");
    const actions = Object.fromEntries(p.items.map((i) => [i.skill, i.action]));
    expect(actions).toEqual({
      "abs-ok": "ok",
      "chain-ok": "ok",
      drift: "shadow",
      foreigner: "foreign",
      fresh: "link",
      gone: "prune",
      healme: "heal",
      "rel-ok": "ok",
      rotten: "broken",
      same: "shadow",
      squat: "conflict",
    });
    // mine (dir), mine-link (live link elsewhere), notes.txt (file)
    expect(p.unmanaged).toBe(3);
    // deterministic order
    expect(p.items.map((i) => i.skill)).toEqual([...p.items.map((i) => i.skill)].sort());
  });

  runUnix("records the previous link text for heal/prune/broken/foreign", () => {
    const dir = populateClaude();
    const p = plan(dir);
    expect(itemFor(p, "healme")?.previousLink).toBe(join(base, "old-install", "healme"));
    expect(itemFor(p, "gone")?.previousLink).toBe(relative(dir, join(canonical, "gone")));
    expect(itemFor(p, "rotten")?.previousLink).toBe(join(base, "nowhere", "rotten"));
    const foreign = itemFor(p, "foreigner")!;
    expect(foreign.previousLink).toBe(join(elsewhere, "foreigner"));
    expect(foreign.resolvedTo).toBe(join(elsewhere, "foreigner"));
    expect(foreign.diff?.identical).toBe(false);
    expect(foreign.diff?.changed).toEqual(["SKILL.md"]);
  });

  runUnix("an identical shadow copy diffs as identical (ignoring .DS_Store)", () => {
    const dir = populateClaude();
    const same = itemFor(plan(dir), "same")!;
    expect(same.diff).toMatchObject({
      identical: true,
      changed: [],
      onlyInCopy: [],
      onlyInColony: [],
    });
    expect(describeDiff(same.diff!)).toBe("identical to colony — safe to reclaim");
  });

  runUnix("a diverged shadow copy reports changed / only-here / missing files", () => {
    const dir = populateClaude();
    const drift = itemFor(plan(dir), "drift")!;
    expect(drift.diff).toMatchObject({
      identical: false,
      changed: ["SKILL.md"],
      onlyInCopy: ["extra.md"],
      onlyInColony: ["ref.md"],
      copyVersion: "1",
      colonyVersion: "2",
      ageDays: -3,
    });
    expect(describeDiff(drift.diff!)).toBe(
      "diverged: 1 changed, 1 only here, 1 missing vs colony · copy v1 vs colony v2 · copy older by 3d",
    );
  });

  runUnix("a symlink with a skill's name resolving to a file is a conflict", () => {
    writeSkill(canonical, "alpha");
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(base, "afile"), "x");
    symlinkSync(join(base, "afile"), join(dir, "alpha"));
    expect(itemFor(plan(dir), "alpha")?.action).toBe("conflict");
  });
});

describe("planTarget target states", () => {
  beforeEach(() => {
    writeSkill(canonical, "alpha");
    writeSkill(canonical, "beta");
    writeSkill(canonical, "off");
  });

  runUnix("missing dir → absent, links every active skill only", () => {
    const p = plan(join(home, ".codex", "skills"), ["off"]);
    expect(p.state).toBe("absent");
    expect(p.items.map((i) => [i.skill, i.action])).toEqual([
      ["alpha", "link"],
      ["beta", "link"],
    ]);
  });

  runUnix("dir symlinked to the canonical dir → mirror, no items", () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    symlinkSync(canonical, join(home, ".claude", "skills"));
    const p = plan(join(home, ".claude", "skills"));
    expect(p.state).toBe("mirror");
    expect(p.items).toEqual([]);
  });

  runUnix("target that IS the canonical dir → colony, no self-links", () => {
    expect(plan(canonical).state).toBe("colony");
    // reached through a symlinked parent (~/.agents → colony): still the colony itself
    symlinkSync(colony, join(home, ".agents"));
    const p = plan(join(home, ".agents", "skills"));
    expect(p.state).toBe("colony");
    expect(p.items).toEqual([]);
  });

  runUnix("dead dir symlink (itself or an ancestor) → dangling", () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    symlinkSync(join(base, "gone-dir"), join(home, ".claude", "skills"));
    expect(plan(join(home, ".claude", "skills")).state).toBe("dangling");
    symlinkSync(join(base, "gone-parent"), join(home, ".foo"));
    expect(plan(join(home, ".foo", "skills")).state).toBe("dangling");
  });

  runUnix("regular file where the dir should be → not-dir", () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "skills"), "oops");
    const p = plan(join(home, ".claude", "skills"));
    expect(p.state).toBe("not-dir");
    expect(p.items).toEqual([]);
  });
});

// ── runSync ──────────────────────────────────────────────────────────────────

describe("runSync -g", () => {
  runUnix("dry run (default) changes nothing on disk and exits 0", async () => {
    populateClaude();
    mkdirSync(join(home, ".factory"), { recursive: true }); // absent target too
    const before = { home: snapshot(home), colony: snapshot(colony) };
    expect(await runSync({ global: true })).toBe(0);
    expect(await runSync({ global: true, reclaimShadows: true, json: true })).toBe(0);
    expect(snapshot(home)).toEqual(before.home);
    expect(snapshot(colony)).toEqual(before.colony);
  });

  runUnix("apply links, heals and prunes but leaves everything else byte-identical", async () => {
    const dir = populateClaude();
    const before = snapshot(home);
    expect(await runSync({ global: true, apply: true, quiet: true })).toBe(0);
    const after = snapshot(home);
    expect(changedKeys(before, after)).toEqual([
      ".claude/skills/fresh",
      ".claude/skills/gone",
      ".claude/skills/healme",
    ]);
    for (const s of ["fresh", "healme"]) {
      const link = join(dir, s);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(isAbsolute(readlinkSync(link))).toBe(false);
      expect(resolvesTo(link, s)).toBe(true);
    }
    expect(lexists(join(dir, "gone"))).toBe(false);

    // heal + prune are recorded in a receipt; .skdd-forks is git-ignored
    const forks = join(colony, ".skdd-forks");
    expect(readFileSync(join(forks, ".gitignore"), "utf8")).toMatch(/^\*$/m);
    const receipt = JSON.parse(readFileSync(onlyReceipt(), "utf8"));
    expect(receipt.kind).toBe("sync");
    const byAction = Object.fromEntries(
      receipt.mutations.map((m: { action: string }) => [m.action, m]),
    );
    expect(byAction.heal).toMatchObject({
      path: join(dir, "healme"),
      previous: join(base, "old-install", "healme"),
    });
    expect(byAction.prune).toMatchObject({
      path: join(dir, "gone"),
      previous: relative(dir, join(canonical, "gone")),
    });
    expect(byAction.link).toBeUndefined();
  });

  runUnix("apply --reclaim-shadows backs shadows up, links them, and is idempotent", async () => {
    const dir = populateClaude();
    expect(await runSync({ global: true, apply: true, reclaimShadows: true, quiet: true })).toBe(0);
    for (const s of ["same", "drift", "foreigner", "fresh", "healme"]) {
      expect(lstatSync(join(dir, s)).isSymbolicLink(), s).toBe(true);
      expect(isAbsolute(readlinkSync(join(dir, s)))).toBe(false);
      expect(resolvesTo(join(dir, s), s), s).toBe(true);
    }
    // foreign link target itself is untouched
    expect(readFileSync(join(elsewhere, "foreigner", "SKILL.md"), "utf8")).toContain(
      "Other foreigner.",
    );
    // shadows moved (content preserved) to .skdd-forks/<stamp>/<targetId>/<skill>
    const forks = join(colony, ".skdd-forks");
    const stamps = readdirSync(forks).filter((n) => n !== ".gitignore");
    expect(stamps).toHaveLength(1);
    expect(stamps[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ$/);
    const backup = join(forks, stamps[0]!, "claude");
    expect(readdirSync(backup).sort()).toEqual(["drift", "same"]);
    expect(readFileSync(join(backup, "drift", "extra.md"), "utf8")).toBe("local notes\n");
    expect(readFileSync(join(backup, "drift", "SKILL.md"), "utf8")).toContain("Copy body.");
    expect(readFileSync(join(forks, ".gitignore"), "utf8")).toMatch(/^\*$/m);

    const receipt = JSON.parse(readFileSync(onlyReceipt(), "utf8"));
    const shadow = receipt.mutations.filter((m: { action: string }) => m.action === "shadow");
    expect(shadow).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: join(dir, "drift"), previous: join(backup, "drift") }),
        expect.objectContaining({ path: join(dir, "same"), previous: join(backup, "same") }),
      ]),
    );
    expect(receipt.mutations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "foreign",
          path: join(dir, "foreigner"),
          previous: join(elsewhere, "foreigner"),
        }),
      ]),
    );
    // colony skills themselves untouched
    expect(readFileSync(join(canonical, "drift", "SKILL.md"), "utf8")).toContain("Colony body.");

    // second run: nothing left to do, nothing changes
    const before = { home: snapshot(home), colony: snapshot(colony) };
    logs = [];
    expect(await runSync({ global: true, apply: true, reclaimShadows: true, json: true })).toBe(0);
    const out = jsonOut();
    expect(out.applied.flatMap((a: { mutations: unknown[] }) => a.mutations)).toEqual([]);
    expect(out.receipt).toBeUndefined();
    expect(snapshot(home)).toEqual(before.home);
    expect(snapshot(colony)).toEqual(before.colony);
    // conflict / broken / unmanaged survive both runs
    expect(readFileSync(join(dir, "squat"), "utf8")).toBe("not a skill\n");
    expect(readlinkSync(join(dir, "rotten"))).toBe(join(base, "nowhere", "rotten"));
    expect(lstatSync(join(dir, "mine")).isDirectory()).toBe(true);
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("user notes\n");
  });

  runUnix("creates an absent harness dir and links every skill into it", async () => {
    writeSkill(canonical, "alpha");
    writeSkill(canonical, "beta");
    mkdirSync(join(home, ".factory"), { recursive: true });
    expect(await runSync({ global: true, apply: true, quiet: true })).toBe(0);
    const dir = join(home, ".factory", "skills");
    expect(readdirSync(dir).sort()).toEqual(["alpha", "beta"]);
    expect(resolvesTo(join(dir, "alpha"), "alpha")).toBe(true);
    // all-link runs write no receipt
    expect(existsSync(join(colony, ".skdd-forks"))).toBe(false);
  });

  runUnix(
    "never writes inside the colony when a harness dir is a mirror or the colony",
    async () => {
      writeSkill(canonical, "alpha");
      mkdirSync(join(home, ".claude"), { recursive: true });
      symlinkSync(canonical, join(home, ".claude", "skills"));
      const before = snapshot(colony);
      expect(await runSync({ global: true, apply: true, reclaimShadows: true, json: true })).toBe(
        0,
      );
      expect(jsonOut().targets.map((t: { state: string }) => t.state)).toEqual(["mirror"]);
      expect(snapshot(colony)).toEqual(before);

      // ~/.agents/skills IS the colony (parent symlinked); it shares a realpath with the
      // mirror, so both collapse into one target that is recognised as the colony itself.
      symlinkSync(colony, join(home, ".agents"));
      logs = [];
      expect(await runSync({ global: true, apply: true, reclaimShadows: true, json: true })).toBe(
        0,
      );
      const out = jsonOut();
      expect(out.targets).toHaveLength(1);
      expect(out.targets[0].state).toBe("colony");
      expect(out.targets[0].ids).toEqual(expect.arrayContaining(["claude", "goose", "agents"]));
      expect(snapshot(colony)).toEqual(before);
      expect(lstatSync(join(canonical, "alpha")).isDirectory()).toBe(true);
    },
  );

  runUnix("works when HOME and SKDD_HOME are reached through a symlinked prefix", async () => {
    // e.g. macOS /var → /private/var, or a home dir on a symlinked volume
    const alias = join(base, "alias");
    symlinkSync(base, alias);
    process.env[SKDD_HOME_ENV] = join(alias, "colony");
    process.env.HOME = join(alias, "home");
    writeSkill(canonical, "alpha");
    writeSkill(canonical, "beta");
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    // link through the alias path into the colony for a skill that no longer exists
    symlinkSync(join(alias, "colony", "skills", "gone"), join(dir, "gone"));
    expect(await runSync({ global: true, apply: true, quiet: true })).toBe(0);
    expect(resolvesTo(join(dir, "alpha"), "alpha")).toBe(true);
    expect(isAbsolute(readlinkSync(join(dir, "alpha")))).toBe(false);
    // computed between real paths: the alias must not leak into the link text
    expect(readlinkSync(join(dir, "alpha"))).toBe(
      join("..", "..", "..", "colony", "skills", "alpha"),
    );
    expect(lexists(join(dir, "gone"))).toBe(false);
    logs = [];
    expect(await runSync({ global: true, json: true })).toBe(0);
    expect(jsonOut().targets[0].counts).toMatchObject({ ok: 2, link: 0, prune: 0, heal: 0 });
  });

  runUnix("dangling / not-dir targets are reported and left alone", async () => {
    writeSkill(canonical, "alpha");
    mkdirSync(join(home, ".claude"), { recursive: true });
    symlinkSync(join(base, "vanished"), join(home, ".claude", "skills"));
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "skills"), "file");
    const before = snapshot(home);
    await runSync({ global: true, apply: true, json: true });
    const out = jsonOut();
    const states = Object.fromEntries(
      out.targets.map((t: { id: string; state: string }) => [t.id, t.state]),
    );
    expect(states).toMatchObject({ claude: "dangling", codex: "not-dir" });
    expect(snapshot(home)).toEqual(before);
    expect(existsSync(join(base, "vanished"))).toBe(false);
  });

  runUnix("--json: targets[].state/counts/items (ok omitted) and skills.excluded", async () => {
    populateClaude();
    writeSkill(canonical, "mac-only");
    mkdirSync(join(colony, "machines"), { recursive: true });
    writeFileSync(join(colony, "machines", "anvil.exclude"), "mac-only\n");
    process.env[MACHINE_ENV] = "anvil";
    expect(await runSync({ global: true, json: true })).toBe(0);
    const out = jsonOut();
    expect(out.scope).toBe("global");
    expect(out.machine).toMatchObject({ name: "anvil", from: "env", excluded: ["mac-only"] });
    expect(out.skills.excluded).toEqual(["mac-only"]);
    expect(out.skills.active).toBe(9);
    expect(out.applied).toBeUndefined();
    expect(out.targets).toHaveLength(1);
    const t = out.targets[0];
    expect(t).toMatchObject({
      id: "claude",
      ids: ["claude"],
      path: join(home, ".claude", "skills"),
      source: "builtin",
      state: "per-skill",
      unmanaged: 3,
    });
    expect(t.counts).toEqual({
      link: 1,
      ok: 3,
      heal: 1,
      prune: 1,
      shadow: 2,
      foreign: 1,
      conflict: 1,
      broken: 1,
    });
    const actions = t.items.map((i: { action: string }) => i.action);
    expect(actions).not.toContain("ok");
    expect(t.items).toHaveLength(8);
    expect(t.items.map((i: { skill: string }) => i.skill)).not.toContain("mac-only");
  });
});

// ── machine excludes ─────────────────────────────────────────────────────────

interface ExcludeDirs {
  claude: string;
  codex: string;
  droid: string;
}

describe("machine excludes", () => {
  function setupExcludes(): ExcludeDirs {
    writeSkill(canonical, "keep");
    writeSkill(canonical, "mac-only");
    writeSkill(canonical, "linux-only");
    mkdirSync(join(colony, "machines"), { recursive: true });
    writeFileSync(
      join(colony, "machines", "anvil.exclude"),
      "# skills that only make sense on macOS\nmac-only   # needs osascript\n\n",
    );
    // claude: an old link INTO the colony for the excluded skill → pruned
    const claude = join(home, ".claude", "skills");
    mkdirSync(claude, { recursive: true });
    symlinkSync(join(canonical, "mac-only"), join(claude, "mac-only"));
    // codex: same name, but pointing at the user's own copy → kept
    const codex = join(home, ".codex", "skills");
    mkdirSync(codex, { recursive: true });
    writeSkill(elsewhere, "mac-only");
    symlinkSync(join(elsewhere, "mac-only"), join(codex, "mac-only"));
    // droid: absent → excluded skill never linked
    mkdirSync(join(home, ".factory"), { recursive: true });
    return { claude, codex, droid: join(home, ".factory", "skills") };
  }

  function expectExcludedApplied(d: ExcludeDirs) {
    expect(lexists(join(d.claude, "mac-only"))).toBe(false);
    expect(readlinkSync(join(d.codex, "mac-only"))).toBe(join(elsewhere, "mac-only"));
    expect(existsSync(join(d.droid, "mac-only"))).toBe(false);
    for (const dir of [d.claude, d.codex, d.droid]) {
      expect(resolvesTo(join(dir, "keep"), "keep")).toBe(true);
      expect(resolvesTo(join(dir, "linux-only"), "linux-only")).toBe(true);
    }
  }

  runUnix("machines/<SKDD_MACHINE>.exclude (with comments) prunes and skips", async () => {
    const d = setupExcludes();
    process.env[MACHINE_ENV] = "anvil";
    expect(await runSync({ global: true, apply: true, quiet: true })).toBe(0);
    expectExcludedApplied(d);
  });

  runUnix("`machine` in .skdd-sync.json selects the exclude file", async () => {
    const d = setupExcludes();
    writeSyncConfig({ machine: "anvil" });
    expect(await runSync({ global: true, apply: true, json: true })).toBe(0);
    const out = jsonOut();
    expect(out.machine).toMatchObject({ name: "anvil", from: "config" });
    expect(out.skills.excluded).toEqual(["mac-only"]);
    expectExcludedApplied(d);
  });

  runUnix("SKDD_MACHINE overrides the config machine", async () => {
    setupExcludes();
    writeSyncConfig({ machine: "anvil" });
    process.env[MACHINE_ENV] = "laptop";
    expect(await runSync({ global: true, json: true })).toBe(0);
    const out = jsonOut();
    expect(out.machine).toMatchObject({ name: "laptop", from: "env", excludeFile: null });
    expect(out.skills.excluded).toEqual([]);
  });

  runUnix("config `exclude` list excludes too", async () => {
    const d = setupExcludes();
    writeSyncConfig({ exclude: ["linux-only"] });
    process.env[MACHINE_ENV] = "anvil";
    expect(await runSync({ global: true, apply: true, quiet: true })).toBe(0);
    for (const dir of [d.claude, d.codex, d.droid]) {
      expect(lexists(join(dir, "linux-only"))).toBe(false);
      expect(resolvesTo(join(dir, "keep"), "keep")).toBe(true);
    }
    expect(lexists(join(d.claude, "mac-only"))).toBe(false);
  });
});

// ── git-ignored skills ───────────────────────────────────────────────────────

describe("git-ignored canonical skills", () => {
  runUnix("are never linked (dir pattern and glob)", async () => {
    writeSkill(canonical, "keep");
    writeSkill(canonical, "vendor-a");
    writeSkill(canonical, "vendored-b");
    writeFileSync(join(colony, ".gitignore"), "skills/vendor-a/\nskills/vendored-*\n");
    const r = spawnSync("git", ["-c", "init.defaultBranch=main", "init", "-q", colony], {
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    mkdirSync(join(home, ".claude"), { recursive: true });
    expect(await runSync({ global: true, apply: true, json: true })).toBe(0);
    const out = jsonOut();
    expect(out.skills.ignored).toEqual(["vendor-a", "vendored-b"]);
    expect(out.skills.active).toBe(1);
    expect(readdirSync(join(home, ".claude", "skills"))).toEqual(["keep"]);
  });
});

// ── custom targets + harness selection ───────────────────────────────────────

describe("custom targets", () => {
  beforeEach(() => {
    writeSkill(canonical, "alpha");
    writeSyncConfig({
      targets: [
        { id: "work-claude", path: "~/work/.claude/skills", label: "Work Claude" },
        { id: "local-agent", path: "agent-skills" },
      ],
    });
    mkdirSync(join(home, ".claude"), { recursive: true });
  });

  runUnix("`~/` and colony-relative paths are synced alongside built-ins", async () => {
    expect(await runSync({ global: true, apply: true, quiet: true })).toBe(0);
    for (const dir of [
      join(home, "work", ".claude", "skills"),
      join(colony, "agent-skills"),
      join(home, ".claude", "skills"),
    ]) {
      expect(resolvesTo(join(dir, "alpha"), "alpha"), dir).toBe(true);
      expect(isAbsolute(readlinkSync(join(dir, "alpha")))).toBe(false);
    }
  });

  runUnix("harnesses: [customId] selects only that target", async () => {
    expect(
      await runSync({ global: true, apply: true, harnesses: ["work-claude"], json: true }),
    ).toBe(0);
    const out = jsonOut();
    expect(out.targets.map((t: { id: string }) => t.id)).toEqual(["work-claude"]);
    expect(out.targets[0]).toMatchObject({ label: "Work Claude", source: "custom" });
    expect(existsSync(join(home, "work", ".claude", "skills", "alpha"))).toBe(true);
    expect(existsSync(join(home, ".claude", "skills"))).toBe(false);
    expect(existsSync(join(colony, "agent-skills"))).toBe(false);
  });

  runUnix("harness aliases resolve to the built-in id", async () => {
    expect(await runSync({ global: true, harnesses: ["claude-code"], json: true })).toBe(0);
    expect(jsonOut().targets.map((t: { id: string }) => t.id)).toEqual(["claude"]);
  });

  runUnix("an unknown harness id is an error and changes nothing", async () => {
    const before = { home: snapshot(home), colony: snapshot(colony) };
    const code = await runSync({ global: true, apply: true, harnesses: ["nope"] });
    expect(code).not.toBe(0);
    expect(logs.join("\n")).toContain("Unknown harness 'nope'");
    expect(snapshot(home)).toEqual(before.home);
    expect(snapshot(colony)).toEqual(before.colony);
  });
});

// ── dedup ────────────────────────────────────────────────────────────────────

describe("target dedup", () => {
  runUnix("goose + agents share ~/.agents/skills → one target, linked once", async () => {
    writeSkill(canonical, "alpha");
    mkdirSync(join(home, ".agents"), { recursive: true });
    expect(await runSync({ global: true, apply: true, json: true })).toBe(0);
    const out = jsonOut();
    expect(out.targets).toHaveLength(1);
    expect(out.targets[0].ids).toEqual(expect.arrayContaining(["goose", "agents"]));
    expect(out.applied[0].errors).toEqual([]);
    expect(resolvesTo(join(home, ".agents", "skills", "alpha"), "alpha")).toBe(true);
  });

  runUnix("a harness dir symlinked to another target's dir is visited once", async () => {
    writeSkill(canonical, "alpha");
    // ~/.claude/skills → ~/.codex/skills (real). claude sorts first, so the real path must win.
    mkdirSync(join(home, ".codex", "skills"), { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    symlinkSync(join(home, ".codex", "skills"), join(home, ".claude", "skills"));
    expect(await runSync({ global: true, apply: true, json: true })).toBe(0);
    const out = jsonOut();
    expect(out.targets).toHaveLength(1);
    expect(out.targets[0].ids).toEqual(expect.arrayContaining(["claude", "codex"]));
    expect(out.targets[0].path).toBe(join(home, ".codex", "skills"));
    expect(out.applied.flatMap((a: { errors: unknown[] }) => a.errors)).toEqual([]);
    expect(resolvesTo(join(home, ".codex", "skills", "alpha"), "alpha")).toBe(true);
    expect(lstatSync(join(home, ".claude", "skills")).isSymbolicLink()).toBe(true);
  });
});

// ── project scope ────────────────────────────────────────────────────────────

describe("runSync project scope", () => {
  runUnix(
    "links into marker-detected harness dirs; global-only harnesses are skipped",
    async () => {
      const project = join(base, "project");
      writeSkill(join(project, "skills"), "alpha");
      mkdirSync(join(project, ".claude"), { recursive: true });
      expect(await runSync({ cwd: project, apply: true, json: true })).toBe(0);
      const out = jsonOut();
      expect(out.scope).toBe("project");
      expect(out.targets.map((t: { id: string }) => t.id)).toEqual(["claude"]);
      const link = join(project, ".claude", "skills", "alpha");
      expect(readlinkSync(link)).toBe(join("..", "..", "skills", "alpha"));
      logs = [];
      expect(await runSync({ cwd: project, harnesses: ["openclaw"], json: true })).toBe(0);
      expect(jsonOut().targets).toEqual([]);
    },
  );
});

// ── skdd link --per-skill ────────────────────────────────────────────────────

describe("runLink({ perSkill })", () => {
  runUnix("applies by default", async () => {
    writeSkill(canonical, "alpha");
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    writeSkill(dir, "mine");
    expect(await runLink({ global: true, perSkill: true, quiet: true })).toBe(0);
    expect(lstatSync(dir).isDirectory()).toBe(true); // never replaced by a whole-dir symlink
    expect(resolvesTo(join(dir, "alpha"), "alpha")).toBe(true);
    expect(lstatSync(join(dir, "mine")).isDirectory()).toBe(true);
  });

  runUnix("dryRun changes nothing", async () => {
    populateClaude();
    const before = { home: snapshot(home), colony: snapshot(colony) };
    expect(
      await runLink({ global: true, perSkill: true, dryRun: true, reclaimShadows: true }),
    ).toBe(0);
    expect(snapshot(home)).toEqual(before.home);
    expect(snapshot(colony)).toEqual(before.colony);
  });
});

// ── safety regressions ───────────────────────────────────────────────────────

describe("runLink whole-dir mode refuses per-skill-only flags", () => {
  for (const flag of [{ dryRun: true }, { reclaimShadows: true }]) {
    runUnix(`${Object.keys(flag)[0]} without perSkill returns 2 and changes nothing`, async () => {
      const project = join(base, "project");
      writeSkill(join(project, "skills"), "alpha");
      writeSkill(join(project, ".claude", "skills"), "mine");
      const before = snapshot(project);
      expect(await runLink({ cwd: project, force: true, quiet: true, ...flag })).toBe(2);
      expect(snapshot(project)).toEqual(before);
      expect(lstatSync(join(project, ".claude", "skills")).isDirectory()).toBe(true);
      expect(
        readFileSync(join(project, ".claude", "skills", "mine", "SKILL.md"), "utf8"),
      ).toContain("name: mine");
      expect(existsSync(join(project, ".skdd-sync.json"))).toBe(false);
    });
  }
});

describe("apply re-checks every link it touches (plan → apply TOCTOU)", () => {
  const forksDir = () => join(colony, ".skdd-forks", "stamp");

  function swap(path: string, to: string) {
    rmSync(path);
    symlinkSync(to, path);
  }

  runUnix("a heal whose dead link became a live user link is refused", () => {
    writeSkill(canonical, "alpha");
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(base, "nowhere", "alpha"), join(dir, "alpha"));
    const p = plan(dir);
    expect(itemFor(p, "alpha")?.action).toBe("heal");
    writeSkill(elsewhere, "alpha");
    swap(join(dir, "alpha"), join(elsewhere, "alpha"));

    const result = applyTargetPlan(p, { forksDir: forksDir() });
    expect(result.errors.map((e) => e.path)).toEqual([join(dir, "alpha")]);
    expect(result.mutations).toEqual([]);
    expect(readlinkSync(join(dir, "alpha"))).toBe(join(elsewhere, "alpha"));
  });

  runUnix("a heal whose link was re-pointed to another dead path is refused", () => {
    writeSkill(canonical, "alpha");
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(base, "nowhere", "alpha"), join(dir, "alpha"));
    const p = plan(dir);
    swap(join(dir, "alpha"), join(base, "mounting-soon", "alpha"));
    const result = applyTargetPlan(p, { forksDir: forksDir() });
    expect(result.errors.map((e) => e.path)).toEqual([join(dir, "alpha")]);
    expect(result.mutations).toEqual([]);
    expect(readlinkSync(join(dir, "alpha"))).toBe(join(base, "mounting-soon", "alpha"));
  });

  runUnix("a prune of a vanished skill's link whose text changed is refused", () => {
    writeSkill(canonical, "alpha");
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(canonical, "gone"), join(dir, "gone"));
    const p = plan(dir);
    expect(itemFor(p, "gone")?.action).toBe("prune");
    writeSkill(elsewhere, "gone");
    swap(join(dir, "gone"), join(elsewhere, "gone"));

    const result = applyTargetPlan(p, { forksDir: forksDir() });
    expect(result.errors.map((e) => e.path)).toEqual([join(dir, "gone")]);
    expect(result.mutations.filter((m) => m.action === "prune")).toEqual([]);
    expect(readlinkSync(join(dir, "gone"))).toBe(join(elsewhere, "gone"));
    // the unrelated link in the same plan still went through
    expect(resolvesTo(join(dir, "alpha"), "alpha")).toBe(true);
  });

  runUnix("a prune of an excluded skill's live link whose text changed is refused", () => {
    writeSkill(canonical, "mac-only");
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(canonical, "mac-only"), join(dir, "mac-only"));
    const p = plan(dir, ["mac-only"]);
    expect(itemFor(p, "mac-only")?.action).toBe("prune");
    writeSkill(elsewhere, "mac-only");
    swap(join(dir, "mac-only"), join(elsewhere, "mac-only"));

    const result = applyTargetPlan(p, { forksDir: forksDir() });
    expect(result.errors.map((e) => e.path)).toEqual([join(dir, "mac-only")]);
    expect(result.mutations).toEqual([]);
    expect(readlinkSync(join(dir, "mac-only"))).toBe(join(elsewhere, "mac-only"));
  });

  runUnix("a prune whose link was replaced by a real dir is refused", () => {
    writeSkill(canonical, "alpha");
    const dir = join(home, ".claude", "skills");
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(canonical, "gone"), join(dir, "gone"));
    const p = plan(dir);
    rmSync(join(dir, "gone"));
    writeSkill(dir, "gone");
    const result = applyTargetPlan(p, { forksDir: forksDir() });
    expect(result.errors.map((e) => e.path)).toEqual([join(dir, "gone")]);
    expect(lstatSync(join(dir, "gone")).isDirectory()).toBe(true);
    expect(existsSync(join(dir, "gone", "SKILL.md"))).toBe(true);
  });
});

describe("case-insensitive path alias of the colony", () => {
  function caseInsensitiveFs(): boolean {
    mkdirSync(join(base, "Abc"));
    return existsSync(join(base, "abc"));
  }

  runUnix(
    "a custom target spelling the canonical dir in another case is the colony",
    async (ctx) => {
      if (!caseInsensitiveFs()) ctx.skip();
      writeSkill(canonical, "alpha");
      writeSkill(canonical, "beta");
      const alias = join(colony, "SKILLS");
      const p = planTarget(target("alias", alias), canonical, listColonySkills(colony, canonical));
      expect(["colony", "mirror"]).toContain(p.state);
      expect(p.items.filter((i) => i.action === "shadow")).toEqual([]);

      writeSyncConfig({ targets: [{ id: "alias", path: "SKILLS" }] });
      const before = { home: snapshot(home), colony: snapshot(colony) };
      expect(
        await runSync({
          global: true,
          harnesses: ["alias"],
          apply: true,
          reclaimShadows: true,
          json: true,
        }),
      ).toBe(0);
      const out = jsonOut();
      expect(["colony", "mirror"]).toContain(out.targets[0].state);
      expect(snapshot(colony)).toEqual(before.colony);
      expect(snapshot(home)).toEqual(before.home);
      expect(lstatSync(join(canonical, "alpha")).isDirectory()).toBe(true);
      expect(existsSync(join(colony, ".skdd-forks"))).toBe(false);
    },
  );
});

describe("unreadable files in a shadow copy", () => {
  const isRoot = process.getuid?.() === 0;

  runUnix(
    "planTarget does not throw, the diff is not identical, doctor still reports",
    async (ctx) => {
      if (isRoot) ctx.skip();
      const colonyCopy = join(canonical, "alpha");
      writeSkill(canonical, "alpha");
      writeFileSync(join(colonyCopy, "secret.md"), "same bytes\n");
      const dir = join(home, ".claude", "skills");
      writeSkill(dir, "alpha");
      const secret = join(dir, "alpha", "secret.md");
      writeFileSync(secret, "same bytes\n");
      // identical before chmod: unreadability alone must flip it
      expect(itemFor(plan(dir), "alpha")?.diff?.identical).toBe(true);
      chmodSync(secret, 0o000);
      try {
        const item = itemFor(plan(dir), "alpha");
        expect(item?.action).toBe("shadow");
        expect(item?.diff?.identical).toBe(false);

        const code = await runDoctor({ global: true, json: true });
        expect(typeof code).toBe("number");
        expect(jsonOut().checks.length).toBeGreaterThan(0);
        // sync's dry run copes too
        logs = [];
        expect(await runSync({ global: true, json: true })).toBe(0);
        expect(jsonOut().targets[0].counts.shadow).toBe(1);
      } finally {
        chmodSync(secret, 0o644);
      }
    },
  );
});

// ── helpers that need fs ─────────────────────────────────────────────────────

function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function onlyReceipt(): string {
  const forks = join(colony, ".skdd-forks");
  const stamps = readdirSync(forks).filter((n) => n !== ".gitignore");
  expect(stamps).toHaveLength(1);
  return join(forks, stamps[0]!, "sync-receipt.json");
}
