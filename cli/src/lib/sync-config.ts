import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonicalDirName } from "./colony.js";
import { gitIgnored } from "./git.js";
import { expandPath, globalSkillsDir } from "./global.js";
import {
  detectAllHarnesses,
  HARNESS_IDS,
  HARNESSES,
  type Harness,
  normalizeHarness,
} from "./harness.js";
import { type CustomTarget, statePath } from "./sync-state.js";

export const MACHINE_ENV = "SKDD_MACHINE";

/** The v2 keys of `.skdd-sync.json` — read leniently, independent of mirror bookkeeping. */
export interface SyncConfig {
  targets: CustomTarget[];
  exclude: string[];
  machine?: string;
}

export function loadSyncConfig(root: string): SyncConfig {
  const config: SyncConfig = { targets: [], exclude: [] };
  const p = statePath(root);
  if (!existsSync(p)) return config;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  } catch {
    return config; // doctor reports a malformed state file; sync just runs with defaults
  }
  if (Array.isArray(raw.targets)) {
    for (const t of raw.targets as unknown[]) {
      if (t === null || typeof t !== "object") continue;
      const { id, path, label } = t as Record<string, unknown>;
      if (typeof id === "string" && typeof path === "string" && id && path) {
        config.targets.push({ id, path, ...(typeof label === "string" ? { label } : {}) });
      }
    }
  }
  if (Array.isArray(raw.exclude)) {
    config.exclude = (raw.exclude as unknown[]).filter((s): s is string => typeof s === "string");
  }
  if (typeof raw.machine === "string" && raw.machine.trim()) config.machine = raw.machine.trim();
  return config;
}

export interface MachineProfile {
  name: string;
  /** How the name was chosen — shown so a wrong profile is obvious. */
  from: "env" | "config" | "hostname";
  /** `machines/<name>.exclude` when it exists. */
  excludeFile: string | null;
  excluded: Set<string>;
}

/**
 * Machine profile: SKDD_MACHINE env > `.skdd-sync.json` `machine` > short hostname.
 * Excludes come from `machines/<name>.exclude` (one skill per line, `#` comments)
 * plus the config's `exclude` list — the convention multi-machine colonies use to
 * keep macOS-only skills off a Linux box and vice versa.
 */
export function resolveMachine(root: string, config: SyncConfig): MachineProfile {
  const env = process.env[MACHINE_ENV]?.trim();
  const name = env || config.machine || hostname().split(".")[0]!.toLowerCase();
  const from = env ? "env" : config.machine ? "config" : "hostname";
  const excluded = new Set(config.exclude);
  const file = join(root, "machines", `${name}.exclude`);
  const excludeFile = existsSync(file) ? file : null;
  if (excludeFile) {
    for (const line of readFileSync(excludeFile, "utf8").split(/\r?\n/)) {
      const skill = line.replace(/#.*/, "").trim();
      if (skill) excluded.add(skill);
    }
  }
  return { name, from, excludeFile, excluded };
}

export type ColonySkillStatus = "active" | "excluded" | "ignored";

export interface ColonySkill {
  name: string;
  dir: string;
  /** excluded: machine profile opts out · ignored: git-ignored vendor install. */
  status: ColonySkillStatus;
}

/**
 * Immediate skill dirs of the canonical dir — real directories holding a
 * SKILL.md, sorted by code point so every machine walks them in the same order.
 * Symlinked entries are skipped: the colony doesn't own what they point at.
 */
export function listColonySkills(
  root: string,
  canonicalPath: string,
  excluded: Set<string> = new Set(),
): ColonySkill[] {
  let names: string[];
  try {
    names = readdirSync(canonicalPath, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(canonicalPath, e.name, "SKILL.md")))
      .map((e) => e.name)
      .sort(byCodePoint);
  } catch {
    return [];
  }
  const canonicalRel = canonicalPath.startsWith(`${root}/`)
    ? canonicalPath.slice(root.length + 1)
    : null;
  const ignored = canonicalRel
    ? gitIgnored(
        root,
        names.map((n) => `${canonicalRel}/${n}`),
      )
    : new Set<string>();
  return names.map((name) => ({
    name,
    dir: join(canonicalPath, name),
    status: excluded.has(name)
      ? "excluded"
      : ignored.has(`${canonicalRel}/${name}`)
        ? "ignored"
        : "active",
  }));
}

/** Locale-independent ordering: identical on every machine regardless of LANG. */
export function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface SyncTarget {
  /** Primary id (first harness / custom id). */
  id: string;
  /** Every harness/custom id that resolves to this directory. */
  ids: string[];
  label: string;
  /** Absolute path as configured (may be a symlink). */
  path: string;
  source: "builtin" | "custom";
}

export interface ResolveTargetsOptions {
  scope: "global" | "project";
  root: string;
  config: SyncConfig;
  /** Explicit harness/custom ids; default = auto-detect. */
  only?: string[];
}

/**
 * The directories `skdd sync` manages. Global scope auto-detects every built-in
 * harness whose parent dir exists (never fabricating `~/.foo/skills` for a tool
 * that isn't installed) plus every custom target; project scope uses harness
 * markers. Dirs shared by several harnesses (goose + agents → ~/.agents/skills)
 * or aliased by symlink collapse into one target, so nothing is visited twice.
 */
export function resolveTargets(opts: ResolveTargetsOptions): SyncTarget[] {
  const { scope, root, config, only } = opts;
  const raw: SyncTarget[] = [];
  const builtinPath = (h: Harness): string | null => {
    if (scope === "global") return globalSkillsDir(h);
    const dir = HARNESSES[h].skillsDir;
    return dir === null ? null : resolve(root, dir);
  };
  const pushBuiltin = (h: Harness) => {
    const p = builtinPath(h);
    if (p) raw.push({ id: h, ids: [h], label: HARNESSES[h].label, path: p, source: "builtin" });
  };
  const pushCustom = (t: CustomTarget) =>
    raw.push({
      id: t.id,
      ids: [t.id],
      label: t.label ?? t.id,
      path: expandPath(t.path, root),
      source: "custom",
    });

  if (only && only.length > 0) {
    for (const id of only) {
      const h = normalizeHarness(id);
      const custom = config.targets.find((t) => t.id === id);
      if (custom) pushCustom(custom);
      else if (h) pushBuiltin(h);
    }
  } else {
    const harnesses =
      scope === "global"
        ? HARNESS_IDS.filter((h) => existsSync(dirname(globalSkillsDir(h))))
        : detectAllHarnesses(root);
    for (const h of harnesses) pushBuiltin(h);
    for (const t of config.targets) pushCustom(t);
  }

  // Dedup by real location; prefer the entry whose configured path is a real dir.
  const byKey = new Map<string, SyncTarget>();
  for (const t of raw) {
    const key = realOrResolved(t.path);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...t, ids: [...t.ids] });
      continue;
    }
    for (const id of t.ids) if (!existing.ids.includes(id)) existing.ids.push(id);
    existing.label = `${existing.label} + ${t.label}`;
    if (isSymlink(existing.path) && !isSymlink(t.path)) existing.path = t.path;
  }
  return [...byKey.values()];
}

/** Canonical skills path for a colony root (honors `.colony.json` canonicalSkillsDir). */
export function colonyCanonicalPath(root: string): string {
  return join(root, canonicalDirName(root));
}

function realOrResolved(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
