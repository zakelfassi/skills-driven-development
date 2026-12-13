import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import matter from "gray-matter";
import { dirTreeHash } from "./dir-tree-hash.js";
import { byCodePoint, type ColonySkill, type SyncTarget } from "./sync-config.js";

/**
 * Per-skill actions, one per (target dir, skill name):
 *
 *   link      + absent → symlink to the canonical skill
 *   ok        = already resolves to the canonical skill (any link chain)
 *   heal      ↻ dangling symlink whose name is a colony skill → repoint
 *   prune     - symlink INTO the colony for a vanished/excluded skill → remove
 *   shadow    ~ real directory with a colony skill's name (stale copy or fork)
 *   foreign   ⇄ symlink resolving to a different directory with that name
 *   conflict  ⊘ a regular file (or other non-dir) squatting on the name
 *   broken    ! dangling symlink unrelated to the colony (doctor --fix territory)
 *
 * Only link/heal/prune run by default. shadow/foreign change what a harness
 * sees, so they need `reclaimShadows`, and a shadow is MOVED (never deleted)
 * into the forks dir first. conflict/broken/unmanaged entries are never touched.
 */
export type SkillAction =
  | "link"
  | "ok"
  | "heal"
  | "prune"
  | "shadow"
  | "foreign"
  | "conflict"
  | "broken";

export const ACTION_GLYPH: Record<SkillAction, string> = {
  link: "+",
  ok: "=",
  heal: "↻",
  prune: "-",
  shadow: "~",
  foreign: "⇄",
  conflict: "⊘",
  broken: "!",
};

export interface ShadowDiff {
  identical: boolean;
  changed: string[];
  onlyInCopy: string[];
  onlyInColony: string[];
  copyVersion?: string;
  colonyVersion?: string;
  /** SKILL.md mtime of copy minus colony, in days (negative = copy is older). */
  ageDays?: number;
}

export interface PlanItem {
  action: SkillAction;
  skill: string;
  /** Absolute path of the entry inside the target dir. */
  path: string;
  /** Canonical skill dir this entry should resolve to (link/heal/shadow/foreign). */
  canonicalDir?: string;
  /** Raw readlink() text for existing symlinks. */
  previousLink?: string;
  /** Where a foreign link resolves to. */
  resolvedTo?: string;
  /** The symlink was dangling at plan time (heal/prune/broken). */
  dead?: boolean;
  diff?: ShadowDiff;
}

export type TargetState =
  | "per-skill" // a real dir — per-skill links managed inside it
  | "absent" // dir missing — created on apply, every skill linked
  | "mirror" // a symlink to the canonical dir: already sees every skill
  | "colony" // IS the canonical dir (e.g. ~/.agents/skills → ~/.skdd/skills on Anvil)
  | "dangling" // the target dir itself is a dead symlink
  | "not-dir"; // a regular file sits where the dir should be

export interface TargetPlan {
  target: SyncTarget;
  state: TargetState;
  /** Where per-skill links are actually written (realpath when the dir is a symlink). */
  dir: string;
  items: PlanItem[];
  /** Entries the colony does not own and sync never touches. */
  unmanaged: number;
}

export function planTarget(
  target: SyncTarget,
  canonicalPath: string,
  skills: ColonySkill[],
): TargetPlan {
  const base: Omit<TargetPlan, "state"> = { target, dir: target.path, items: [], unmanaged: 0 };
  const canonicalReal = realOrNull(canonicalPath) ?? resolve(canonicalPath);
  const st = lstatOrNull(target.path);
  if (!st) {
    if (isDanglingAncestor(target.path)) return { ...base, state: "dangling" };
    const items = skills
      .filter((s) => s.status === "active")
      .map<PlanItem>((s) => ({
        action: "link",
        skill: s.name,
        path: join(target.path, s.name),
        canonicalDir: s.dir,
      }));
    return { ...base, state: "absent", items };
  }
  const real = realOrNull(target.path);
  if (st.isSymbolicLink() && real === null) return { ...base, state: "dangling" };
  if (real === canonicalReal) {
    return { ...base, state: st.isSymbolicLink() ? "mirror" : "colony" };
  }
  if (!statOrNull(target.path)?.isDirectory()) return { ...base, state: "not-dir" };

  const dir = real ?? target.path;
  const items: PlanItem[] = [];
  const colonyNames = new Set(skills.map((s) => s.name));

  for (const skill of skills) {
    const path = join(dir, skill.name);
    const entry = lstatOrNull(path);
    if (skill.status !== "active") {
      // Excluded on this machine: retract only links that point INTO the colony.
      if (skill.status === "excluded" && entry?.isSymbolicLink()) {
        const link = readlinkSync(path);
        if (pointsInto(dir, link, canonicalPath, canonicalReal)) {
          items.push({
            action: "prune",
            skill: skill.name,
            path,
            previousLink: link,
            dead: realOrNull(path) === null,
          });
        }
      }
      continue;
    }
    if (!entry) {
      items.push({ action: "link", skill: skill.name, path, canonicalDir: skill.dir });
      continue;
    }
    if (entry.isSymbolicLink()) {
      const link = readlinkSync(path);
      const resolved = realOrNull(path);
      if (resolved === null) {
        items.push({
          action: "heal",
          skill: skill.name,
          path,
          canonicalDir: skill.dir,
          previousLink: link,
        });
      } else if (resolved === realOrNull(skill.dir)) {
        items.push({ action: "ok", skill: skill.name, path, canonicalDir: skill.dir });
      } else if (statOrNull(path)?.isDirectory()) {
        items.push({
          action: "foreign",
          skill: skill.name,
          path,
          canonicalDir: skill.dir,
          previousLink: link,
          resolvedTo: resolved,
          diff: diffSkillDirs(resolved, skill.dir),
        });
      } else {
        items.push({ action: "conflict", skill: skill.name, path, previousLink: link });
      }
      continue;
    }
    if (entry.isDirectory()) {
      items.push({
        action: "shadow",
        skill: skill.name,
        path,
        canonicalDir: skill.dir,
        diff: diffSkillDirs(path, skill.dir),
      });
      continue;
    }
    items.push({ action: "conflict", skill: skill.name, path });
  }

  // Entries that aren't colony skills: dangling links are either ours (point into
  // the colony → the skill vanished → prune) or rot from elsewhere (report only).
  let unmanaged = 0;
  for (const name of safeReaddir(dir)) {
    if (colonyNames.has(name)) continue;
    const path = join(dir, name);
    const entry = lstatOrNull(path);
    if (!entry?.isSymbolicLink() || realOrNull(path) !== null) {
      unmanaged++;
      continue;
    }
    const link = readlinkSync(path);
    items.push({
      action: pointsInto(dir, link, canonicalPath, canonicalReal) ? "prune" : "broken",
      dead: true,
      skill: name,
      path,
      previousLink: link,
    });
  }

  items.sort((a, b) => byCodePoint(a.skill, b.skill));
  return { ...base, state: "per-skill", dir, items, unmanaged };
}

export function countActions(plan: TargetPlan): Record<SkillAction, number> {
  const counts = Object.fromEntries(
    (Object.keys(ACTION_GLYPH) as SkillAction[]).map((a) => [a, 0]),
  ) as Record<SkillAction, number>;
  for (const item of plan.items) counts[item.action]++;
  return counts;
}

// ── apply ────────────────────────────────────────────────────────────────────

export interface ApplyOptions {
  reclaimShadows?: boolean;
  /** `<colony>/.skdd-forks/<stamp>` — created lazily, only if something is moved. */
  forksDir: string;
}

export interface Mutation {
  action: SkillAction | "registry";
  path: string;
  /** Previous symlink text, or where a shadow copy was moved. */
  previous?: string;
  now?: string;
}

export interface ApplyResult {
  mutations: Mutation[];
  errors: Array<{ path: string; message: string }>;
}

/** Execute a plan. Per-entry failures are collected, never abort the rest. */
export function applyTargetPlan(plan: TargetPlan, opts: ApplyOptions): ApplyResult {
  const result: ApplyResult = { mutations: [], errors: [] };
  if (plan.state !== "per-skill" && plan.state !== "absent") return result;
  const pending = plan.items.filter(
    (i) =>
      i.action === "link" ||
      i.action === "heal" ||
      i.action === "prune" ||
      (opts.reclaimShadows && (i.action === "shadow" || i.action === "foreign")),
  );
  if (pending.length === 0) return result;
  try {
    mkdirSync(plan.dir, { recursive: true });
  } catch (err) {
    result.errors.push({ path: plan.dir, message: (err as Error).message });
    return result;
  }
  for (const item of pending) {
    try {
      result.mutations.push(applyItem(plan, item, opts));
    } catch (err) {
      result.errors.push({ path: item.path, message: (err as Error).message });
    }
  }
  return result;
}

function applyItem(plan: TargetPlan, item: PlanItem, opts: ApplyOptions): Mutation {
  // Relative link between REAL paths on both ends: a symlinked prefix (/var →
  // /private/var, a home alias) must not leak into the link text.
  const from = dirname(item.path);
  const linkTo = item.canonicalDir
    ? relative(realOrNull(from) ?? from, realOrNull(item.canonicalDir) ?? item.canonicalDir)
    : undefined;
  switch (item.action) {
    case "link":
      symlinkSync(linkTo!, item.path, "dir");
      return { action: "link", path: item.path, now: linkTo };
    case "heal":
    case "foreign":
      assertUnchangedLink(item, item.action === "heal");
      unlinkSync(item.path);
      symlinkSync(linkTo!, item.path, "dir");
      return { action: item.action, path: item.path, previous: item.previousLink, now: linkTo };
    case "prune":
      // A prune of a dead link must still be dead; a prune of an excluded skill's
      // live link must still say exactly what it said at plan time.
      assertUnchangedLink(item, item.dead === true);
      unlinkSync(item.path);
      return { action: "prune", path: item.path, previous: item.previousLink };
    case "shadow": {
      assertNotColony(item);
      const dest = join(opts.forksDir, plan.target.id, item.skill);
      moveDir(item.path, dest);
      ensureForksIgnored(dirname(opts.forksDir));
      symlinkSync(linkTo!, item.path, "dir");
      return { action: "shadow", path: item.path, previous: dest, now: linkTo };
    }
    default:
      throw new Error(`refusing to apply '${item.action}'`);
  }
}

/**
 * Re-check right before mutating (plan → apply is a TOCTOU window): the entry
 * must still be a symlink with the exact text seen at plan time, and — for
 * heals — still dead. Anything else (a real dir, a user's fresh live link)
 * is left untouched.
 */
function assertUnchangedLink(item: PlanItem, mustBeDead: boolean): void {
  if (!lstatOrNull(item.path)?.isSymbolicLink()) {
    throw new Error("no longer a symlink — left untouched");
  }
  if (readlinkSync(item.path) !== item.previousLink) {
    throw new Error("symlink changed since the plan — left untouched");
  }
  if (mustBeDead && realOrNull(item.path) !== null) {
    throw new Error("symlink is no longer dead — left untouched");
  }
}

/** Never move a "shadow" that is in fact the canonical dir itself (same inode via an alias). */
function assertNotColony(item: PlanItem): void {
  const a = lstatOrNull(item.path);
  const b = item.canonicalDir ? statOrNull(item.canonicalDir) : null;
  if (!a?.isDirectory()) throw new Error("no longer a real directory — left untouched");
  if (b && a.ino === b.ino && a.dev === b.dev) {
    throw new Error("this is the colony's own skill dir (path alias) — refusing to move it");
  }
}

/** rename(2), falling back to verified copy+remove across filesystems. */
export function moveDir(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  if (existsSync(to)) throw new Error(`backup destination already exists: ${to}`);
  try {
    renameSync(from, to);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
  }
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  if (dirTreeHash(from) !== dirTreeHash(to)) {
    rmSync(to, { recursive: true, force: true });
    throw new Error("backup copy did not verify — original left in place");
  }
  rmSync(from, { recursive: true, force: true });
}

/** The forks dir holds private copies — keep it out of a git-tracked colony. */
export function ensureForksIgnored(forksRoot: string): void {
  const gi = join(forksRoot, ".gitignore");
  if (!existsSync(gi)) {
    mkdirSync(forksRoot, { recursive: true });
    writeFileSync(gi, "# skdd backups of reclaimed shadow copies and removed links\n*\n");
  }
}

export function forksStamp(now = new Date()): string {
  return now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/:/g, "-");
}

/** Append-only receipt of every non-trivial mutation, so any change can be undone by hand. */
export function writeReceipt(forksDir: string, kind: string, mutations: Mutation[]): string | null {
  const notable = mutations.filter((m) => m.action !== "link");
  if (notable.length === 0) return null;
  mkdirSync(forksDir, { recursive: true });
  ensureForksIgnored(dirname(forksDir));
  const file = join(forksDir, `${kind}-receipt.json`);
  writeFileSync(file, `${JSON.stringify({ kind, mutations: notable }, null, 2)}\n`);
  return file;
}

// ── shadow diff ──────────────────────────────────────────────────────────────

/** File-level comparison of a harness copy against the canonical skill. */
export function diffSkillDirs(copyDir: string, colonyDir: string): ShadowDiff {
  const a = fileHashes(copyDir);
  const b = fileHashes(colonyDir);
  const changed: string[] = [];
  const onlyInCopy: string[] = [];
  const onlyInColony: string[] = [];
  for (const [f, h] of a) {
    const other = b.get(f);
    if (other === undefined) onlyInCopy.push(f);
    else if (other !== h) changed.push(f);
  }
  for (const f of b.keys()) if (!a.has(f)) onlyInColony.push(f);
  const diff: ShadowDiff = {
    identical: changed.length + onlyInCopy.length + onlyInColony.length === 0,
    changed: changed.sort(byCodePoint),
    onlyInCopy: onlyInCopy.sort(byCodePoint),
    onlyInColony: onlyInColony.sort(byCodePoint),
  };
  const copyVersion = skillVersion(copyDir);
  const colonyVersion = skillVersion(colonyDir);
  if (copyVersion) diff.copyVersion = copyVersion;
  if (colonyVersion) diff.colonyVersion = colonyVersion;
  const ma = statOrNull(join(copyDir, "SKILL.md"))?.mtimeMs;
  const mb = statOrNull(join(colonyDir, "SKILL.md"))?.mtimeMs;
  if (ma !== undefined && mb !== undefined) diff.ageDays = Math.round((ma - mb) / 86_400_000);
  return diff;
}

/** One-line human summary of a shadow diff. */
export function describeDiff(diff: ShadowDiff): string {
  if (diff.identical) return "identical to colony — safe to reclaim";
  const parts: string[] = [];
  if (diff.changed.length) parts.push(`${diff.changed.length} changed`);
  if (diff.onlyInCopy.length) parts.push(`${diff.onlyInCopy.length} only here`);
  if (diff.onlyInColony.length) parts.push(`${diff.onlyInColony.length} missing vs colony`);
  let s = `diverged: ${parts.join(", ")}`;
  if (diff.copyVersion !== diff.colonyVersion && (diff.copyVersion || diff.colonyVersion)) {
    s += ` · copy v${diff.copyVersion ?? "?"} vs colony v${diff.colonyVersion ?? "?"}`;
  }
  if (diff.ageDays !== undefined && diff.ageDays !== 0) {
    s +=
      diff.ageDays < 0 ? ` · copy older by ${-diff.ageDays}d` : ` · copy newer by ${diff.ageDays}d`;
  }
  return s;
}

const SKIP_IN_DIFF: Record<string, true> = {
  ".DS_Store": true,
  __pycache__: true,
  node_modules: true,
  ".git": true,
};

function fileHashes(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, rel: string) => {
    for (const e of safeReaddirDirents(dir)) {
      if (SKIP_IN_DIFF[e.name]) continue;
      const abs = join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      try {
        if (e.isDirectory()) walk(abs, r);
        else if (e.isSymbolicLink()) out.set(r, `link:${readlinkSync(abs)}`);
        else if (e.isFile()) out.set(r, createHash("sha1").update(readFileSync(abs)).digest("hex"));
      } catch {
        // Unreadable entry: unique marker so the copy never counts as identical.
        out.set(r, `unreadable:${abs}:${Math.random()}`);
      }
    }
  };
  walk(root, "");
  return out;
}

function skillVersion(dir: string): string | undefined {
  try {
    const fm = matter(readFileSync(join(dir, "SKILL.md"), "utf8")).data as Record<string, unknown>;
    const meta = fm.metadata as Record<string, unknown> | undefined;
    const v = meta?.version ?? fm.version;
    return v === undefined || v === null ? undefined : String(v);
  } catch {
    return undefined;
  }
}

// ── fs helpers ───────────────────────────────────────────────────────────────

/** Does symlink text `link` (relative to `dir`) land inside the canonical dir? */
function pointsInto(dir: string, link: string, canonicalPath: string, canonicalReal: string) {
  const abs = resolve(dir, link);
  return [resolve(canonicalPath), canonicalReal].some((c) => abs.startsWith(c + sep));
}

/** True when some ancestor of `p` is a dangling symlink (so `p` can't be created). */
function isDanglingAncestor(p: string): boolean {
  let cur = dirname(p);
  while (cur !== dirname(cur)) {
    const st = lstatOrNull(cur);
    if (st) return st.isSymbolicLink() && realOrNull(cur) === null;
    cur = dirname(cur);
  }
  return false;
}

export function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function statOrNull(p: string): Stats | null {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

/**
 * realpath via the OS (`realpath.native`), which returns the on-disk case on
 * case-insensitive filesystems — so `~/Colony` and `~/colony` compare equal.
 */
export function realOrNull(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir).sort(byCodePoint);
  } catch {
    return [];
  }
}

function safeReaddirDirents(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
