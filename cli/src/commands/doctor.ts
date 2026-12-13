import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import matter from "gray-matter";
import { dirTreeHash } from "../lib/dir-tree-hash.js";
import { skddHome, tildify } from "../lib/global.js";
import { detectAllHarnesses } from "../lib/harness.js";
import { logger, pc } from "../lib/logger.js";
import {
  applyTargetPlan,
  countActions,
  forksStamp,
  lstatOrNull,
  type Mutation,
  type PlanItem,
  realOrNull,
  type TargetPlan,
  writeReceipt,
} from "../lib/per-skill.js";
import { loadRegistry, type Registry, registryExists } from "../lib/registry.js";
import {
  planRegistryRebuild,
  type RebuildPlan,
  registryDriftSummary,
  splitConflict,
  writeRegistryRebuild,
} from "../lib/registry-rebuild.js";
import { findSkills, type ParsedSkill, parseSkill } from "../lib/skill.js";
import { loadState, type SyncState } from "../lib/sync-state.js";
import { computeSyncContext, type SyncContext } from "./sync.js";
import { validateSkill } from "./validate.js";

export type CheckStatus = "ok" | "warn" | "error";

export interface DoctorCheck {
  section: string;
  status: CheckStatus;
  message: string;
  hint?: string;
}

export interface DoctorOptions {
  cwd?: string;
  json?: boolean;
  global?: boolean;
  /** Repair dead symlinks (heal/prune/remove) and regenerate the registry. */
  fix?: boolean;
  /** Show what --fix would do without changing anything. */
  dryRun?: boolean;
}

/** One repair `doctor --fix` would perform. */
export interface DoctorFix {
  kind: "heal-link" | "prune-link" | "remove-dead-link" | "rebuild-registry";
  path: string;
  detail: string;
}

interface ColonyManifest {
  name?: string;
  version?: string;
  canonicalSkillsDir?: string;
}

const INSTRUCTION_FILES = [
  "CLAUDE.md",
  "AGENTS.md",
  ".cursor/rules/skills.mdc",
  ".github/copilot-instructions.md",
] as const;

export async function collectDoctorChecks(
  root: string,
  opts: { global?: boolean } = {},
): Promise<{ checks: DoctorCheck[]; canonical: string; fixes: DoctorFix[] }> {
  const checks: DoctorCheck[] = [];

  const canonical = checkColony(root, checks);
  const canonicalPath = join(root, canonical);
  const parsedSkills = checkSkillsDir(root, canonical, canonicalPath, checks);
  checkValidation(parsedSkills, checks);
  checkRegistry(root, parsedSkills, canonical, checks);
  const rebuild = existsSync(canonicalPath)
    ? checkRegistryDrift(root, checks, opts.global ?? false)
    : null;

  let ctx: SyncContext | null = null;
  if (existsSync(canonicalPath)) {
    try {
      ctx = computeSyncContext({ global: opts.global, cwd: root });
    } catch (err) {
      checks.push({
        section: "Mirrors",
        status: "warn",
        message: `could not inspect harness dirs: ${(err as Error).message}`,
      });
    }
  }
  if (opts.global) {
    checkGlobalMirrors(root, canonicalPath, ctx, checks);
  } else {
    checkMirrors(root, canonicalPath, checks);
    if (ctx) checkProjectDeadLinks(ctx, checks);
  }
  if (!opts.global) {
    checkInstructions(root, checks);
  }

  return { checks, canonical, fixes: planFixes(ctx, rebuild, opts.global ?? false) };
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<number> {
  const root = opts.global ? skddHome() : resolve(opts.cwd ?? process.cwd());

  let report = await collectDoctorChecks(root, { global: opts.global });
  let applied: { mutations: Mutation[]; errors: string[]; receipt: string | null } | undefined;
  if (opts.fix && !opts.dryRun && report.fixes.length > 0) {
    applied = applyFixes(root, opts.global ?? false);
    report = await collectDoctorChecks(root, { global: opts.global });
  }
  const showPlan = opts.dryRun || (opts.fix && !applied);

  if (opts.json) {
    emitJson(root, report.canonical, report.checks, {
      fixes: showPlan ? report.fixes : undefined,
      applied,
    });
  } else {
    emitHuman(root, report.canonical, report.checks);
    if (applied) emitApplied(applied);
    else if (showPlan) emitFixPlan(report.fixes, opts.global ?? false);
  }

  if (applied && applied.errors.length > 0) return 1;
  return report.checks.some((c) => c.status === "error") ? 1 : 0;
}

// ── --fix ────────────────────────────────────────────────────────────────────

/**
 * Everything --fix may touch: dead symlinks (repointed when a colony skill of
 * that name exists, removed when they point into the colony at a vanished
 * skill or nowhere at all) and the generated registry files. Real files and
 * directories are never in this list.
 */
function planFixes(
  ctx: SyncContext | null,
  rebuild: RebuildPlan | null,
  global: boolean,
): DoctorFix[] {
  const fixes: DoctorFix[] = [];
  for (const plan of ctx?.plans ?? []) {
    for (const item of plan.items) {
      if (item.action === "heal") {
        fixes.push({
          kind: "heal-link",
          path: item.path,
          detail: `dead link → ${item.previousLink}; repoint to the colony skill`,
        });
      } else if (item.action === "prune" && realOrNull(item.path) === null) {
        fixes.push({
          kind: "prune-link",
          path: item.path,
          detail: `dead link into the colony → ${item.previousLink}; skill no longer exists`,
        });
      } else if (item.action === "broken") {
        fixes.push({
          kind: "remove-dead-link",
          path: item.path,
          detail: `dead link → ${item.previousLink}; removed (target recorded in the receipt)`,
        });
      }
    }
  }
  if (rebuild && registryNeedsFix(rebuild, global)) {
    fixes.push({
      kind: "rebuild-registry",
      path: ".skills-registry.md",
      detail: `regenerate deterministically (${registryDriftSummary(rebuild) || "format"})`,
    });
  }
  return fixes;
}

function applyFixes(
  root: string,
  global: boolean,
): { mutations: Mutation[]; errors: string[]; receipt: string | null } {
  const forksDir = join(root, ".skdd-forks", forksStamp());
  const mutations: Mutation[] = [];
  const errors: string[] = [];
  const ctx = computeSyncContext({ global, cwd: root });
  for (const plan of ctx.plans) {
    // Dead links only: heal + prune of dangling links go through the sync applier
    // (which re-checks each entry is still a symlink right before touching it).
    const dead: TargetPlan = {
      ...plan,
      items: plan.items.filter(
        (i) => i.action === "heal" || (i.action === "prune" && realOrNull(i.path) === null),
      ),
    };
    const r = applyTargetPlan(dead, { forksDir });
    mutations.push(...r.mutations);
    errors.push(...r.errors.map((e) => `${tildify(e.path)}: ${e.message}`));
    for (const item of plan.items.filter((i) => i.action === "broken")) {
      try {
        removeDeadLink(item);
        mutations.push({ action: "broken", path: item.path, previous: item.previousLink });
      } catch (err) {
        errors.push(`${tildify(item.path)}: ${(err as Error).message}`);
      }
    }
  }
  try {
    const rebuild = planRegistryRebuild(root);
    if (registryNeedsFix(rebuild, global)) {
      for (const p of writeRegistryRebuild(root, rebuild)) {
        mutations.push({ action: "registry", path: p, now: "regenerated" });
      }
    }
  } catch (err) {
    errors.push(`registry: ${(err as Error).message}`);
  }
  return { mutations, errors, receipt: writeReceipt(forksDir, "doctor", mutations) };
}

/**
 * Global colonies are generated artifacts: any difference is fixed. A project
 * registry may hold curated descriptions, so --fix only rewrites it for real
 * drift (missing/stale rows or conflict markers), never for wording or order.
 */
function registryNeedsFix(plan: RebuildPlan, global: boolean): boolean {
  if (!plan.changed) return false;
  if (global) return true;
  return plan.resolvedConflict || plan.added.length > 0 || plan.removed.length > 0;
}

/** Unlink a symlink only if it is STILL dangling — never a file, dir, or live link. */
function removeDeadLink(item: PlanItem): void {
  if (
    !lstatOrNull(item.path)?.isSymbolicLink() ||
    readlinkSync(item.path) !== item.previousLink ||
    realOrNull(item.path) !== null
  ) {
    throw new Error("no longer the same dead symlink — left untouched");
  }
  unlinkSync(item.path);
}

function checkColony(cwd: string, checks: DoctorCheck[]): string {
  const colonyPath = join(cwd, ".colony.json");
  if (!existsSync(colonyPath)) {
    checks.push({
      section: "Colony",
      status: "warn",
      message: "no .colony.json manifest",
      hint: "Hand-write .colony.json (schema: docs/spec/colony-v1.json) to make the colony discoverable by marketplaces.",
    });
    return "skills";
  }
  try {
    const manifest = JSON.parse(readFileSync(colonyPath, "utf8")) as ColonyManifest;
    const canonical =
      typeof manifest.canonicalSkillsDir === "string" && manifest.canonicalSkillsDir.length > 0
        ? manifest.canonicalSkillsDir
        : "skills";
    const label =
      manifest.name !== undefined
        ? `${manifest.name}${manifest.version ? "@" + manifest.version : ""}`
        : null;
    checks.push({
      section: "Colony",
      status: "ok",
      message: label
        ? `.colony.json valid — ${label} (canonical: ${canonical}/)`
        : `.colony.json valid (canonical: ${canonical}/)`,
    });
    return canonical;
  } catch (err) {
    checks.push({
      section: "Colony",
      status: "error",
      message: `.colony.json exists but failed to parse: ${(err as Error).message}`,
      hint: "Fix the JSON syntax and re-run 'skdd doctor'.",
    });
    return "skills";
  }
}

function checkSkillsDir(
  cwd: string,
  canonical: string,
  canonicalPath: string,
  checks: DoctorCheck[],
): ParsedSkill[] {
  if (!existsSync(canonicalPath)) {
    checks.push({
      section: "Skills",
      status: "error",
      message: `canonical skills directory missing: ${canonical}/`,
      hint: `Run 'skdd init' to scaffold it, or 'mkdir -p ${canonical}' and 'skdd forge <name>'.`,
    });
    return [];
  }

  const skillPaths = findSkills(canonicalPath);
  if (skillPaths.length === 0) {
    checks.push({
      section: "Skills",
      status: "warn",
      message: `${canonical}/ exists but contains no SKILL.md files`,
      hint: "Run 'skdd forge <name>' to create your first skill.",
    });
    return [];
  }

  const parsed: ParsedSkill[] = [];
  for (const p of skillPaths) {
    try {
      parsed.push(parseSkill(p));
    } catch (err) {
      checks.push({
        section: "Skills",
        status: "error",
        message: `${relative(cwd, p) || p}: failed to parse — ${(err as Error).message}`,
      });
    }
  }
  checks.push({
    section: "Skills",
    status: "ok",
    message: `${parsed.length} skill(s) found in ${canonical}/`,
  });
  return parsed;
}

function checkValidation(parsedSkills: ParsedSkill[], checks: DoctorCheck[]): void {
  if (parsedSkills.length === 0) return;
  let errors = 0;
  let warns = 0;
  const failing: string[] = [];
  for (const skill of parsedSkills) {
    const issues = validateSkill(skill);
    const e = issues.filter((i) => i.severity === "error").length;
    errors += e;
    warns += issues.filter((i) => i.severity === "warn").length;
    if (e > 0) failing.push(skill.dirName);
  }
  if (errors === 0 && warns === 0) {
    checks.push({
      section: "Validation",
      status: "ok",
      message: `all ${parsedSkills.length} skill(s) pass 'skdd validate'`,
    });
    return;
  }
  if (errors > 0) {
    checks.push({
      section: "Validation",
      status: "error",
      message: `${errors} spec error(s) across ${parsedSkills.length} skill(s): ${preview(failing)}`,
      hint: "Run 'skdd validate' for per-skill details.",
    });
  }
  if (warns > 0) {
    checks.push({
      section: "Validation",
      status: "warn",
      message: `${warns} spec warning(s) across ${parsedSkills.length} skill(s)`,
      hint: errors === 0 ? "Run 'skdd validate' for per-skill details." : undefined,
    });
  }
}

function checkRegistry(
  cwd: string,
  parsedSkills: ParsedSkill[],
  canonical: string,
  checks: DoctorCheck[],
): void {
  const { md, json } = registryExists(cwd);
  if (!md && !json) {
    checks.push({
      section: "Registry",
      status: "warn",
      message: "no .skills-registry.md or .skills-registry.json in project root",
      hint: "Run 'skdd init' to create the markdown registry.",
    });
    return;
  }

  let registry: Registry | undefined;
  try {
    registry = loadRegistry(cwd);
  } catch (err) {
    checks.push({
      section: "Registry",
      status: "error",
      message: `failed to parse registry: ${(err as Error).message}`,
    });
    return;
  }

  const formats = [md ? "markdown" : null, json ? "json" : null].filter(Boolean).join(" + ");
  const registryNames = new Set(registry.skills.map((s) => s.name));
  // A symlinked entry in the canonical dir points at a skill the colony doesn't
  // own (e.g. a vendor install): it need not be registered, but a row for it is
  // not stale either — `registry rebuild` keeps such rows.
  const canonicalPath = join(cwd, canonical);
  const named = parsedSkills.filter((s) => typeof s.frontmatter.name === "string");
  const isLinked = (s: ParsedSkill) => {
    const top = relative(canonicalPath, s.dir).split(/[\\/]/)[0];
    return Boolean(top) && lstatOrNull(join(canonicalPath, top!))?.isSymbolicLink() === true;
  };
  const allNames = new Set(named.map((s) => s.frontmatter.name as string));
  const ownedNames = new Set(
    named.filter((s) => !isLinked(s)).map((s) => s.frontmatter.name as string),
  );

  const missingFromRegistry = [...ownedNames].filter((n) => !registryNames.has(n)).sort();
  const missingFromDisk = [...registryNames]
    .filter(
      (n) => !allNames.has(n) && registry.skills.find((s) => s.name === n)?.source !== "bundled",
    )
    .sort();

  if (missingFromRegistry.length === 0 && missingFromDisk.length === 0) {
    checks.push({
      section: "Registry",
      status: "ok",
      message: `${formats} registry in sync with ${canonical}/ (${registry.skills.length} entries)`,
    });
    return;
  }
  if (missingFromRegistry.length > 0) {
    checks.push({
      section: "Registry",
      status: "warn",
      message: `${missingFromRegistry.length} skill(s) on disk missing from registry: ${missingFromRegistry.join(", ")}`,
      hint: "Run 'skdd registry rebuild' (or 'skdd doctor --fix') to regenerate it from disk.",
    });
  }
  if (missingFromDisk.length > 0) {
    checks.push({
      section: "Registry",
      status: "warn",
      message: `${missingFromDisk.length} registry entry/entries with no SKILL.md on disk: ${missingFromDisk.join(", ")}`,
      hint: "Restore the files, or run 'skdd registry rebuild' to drop the stale rows.",
    });
  }
}

/**
 * Compare the registry with its deterministic regeneration. Conflict markers
 * are an error (agents can't parse a half-merged table); descriptions that no
 * longer match their SKILL.md are a warning. Pure ordering differences are not
 * reported — they only matter to `--fix`, which normalizes them.
 */
function checkRegistryDrift(
  root: string,
  checks: DoctorCheck[],
  global: boolean,
): RebuildPlan | null {
  let plan: RebuildPlan;
  try {
    plan = planRegistryRebuild(root);
  } catch (err) {
    checks.push({
      section: "Registry",
      status: "warn",
      message: `could not plan a registry rebuild: ${(err as Error).message}`,
    });
    return null;
  }
  const md = join(root, ".skills-registry.md");
  if (existsSync(md) && splitConflict(readFileSync(md, "utf8"))) {
    checks.push({
      section: "Registry",
      status: "error",
      message: ".skills-registry.md contains git conflict markers",
      hint: "Run 'skdd registry rebuild' — it merges both sides (max uses, latest date) deterministically.",
    });
  } else if (global && plan.updated.length > 0) {
    checks.push({
      section: "Registry",
      status: "warn",
      message: `${plan.updated.length} registry row(s) out of date with their SKILL.md: ${preview(plan.updated)}`,
      hint: "Run 'skdd registry rebuild' (or 'skdd doctor --fix').",
    });
  }
  if (plan.duplicates.length > 0) {
    checks.push({
      section: "Registry",
      status: "warn",
      message: `skill name(s) defined more than once on disk: ${preview(plan.duplicates)}`,
      hint: "Rename or archive one copy — harnesses load only one skill per name.",
    });
  }
  return plan;
}

/** "a, b, c +N more" — keeps check messages one line long on big colonies. */
function preview(names: string[], max = 5): string {
  const head = names.slice(0, max).join(", ");
  return names.length > max ? `${head} +${names.length - max} more` : head;
}

/**
 * Global-mode harness check, one line per detected target dir (built-in
 * harnesses whose parent dir exists + custom targets in .skdd-sync.json):
 *   - a whole-dir mirror recorded in .skdd-sync.json is verified as before;
 *   - a whole-dir symlink to the colony (or the colony itself) is OK;
 *   - a real dir is audited per skill: unlinked colony skills, shadow copies,
 *     foreign links, and dead symlinks — everything `skdd sync -g` would change.
 */
function checkGlobalMirrors(
  root: string,
  canonicalPath: string,
  ctx: SyncContext | null,
  checks: DoctorCheck[],
): void {
  const state = loadState(root);
  if (!ctx || ctx.plans.length === 0) {
    checks.push({
      section: "Mirrors",
      status: "ok",
      message: "no harness global dirs detected — nothing to mirror",
    });
    return;
  }
  for (const plan of ctx.plans) {
    checkTargetPlan(plan, state, canonicalPath, checks);
  }
}

function checkTargetPlan(
  plan: TargetPlan,
  state: SyncState | null,
  canonicalPath: string,
  checks: DoctorCheck[],
): void {
  const who = `${plan.target.ids.join("/")} (${tildify(plan.target.path)})`;
  const push = (status: CheckStatus, message: string, hint?: string) =>
    checks.push({ section: "Mirrors", status, message: `${who}: ${message}`, hint });

  const recorded = state?.mirrors.find((m) => m.target === plan.target.path);
  if (recorded) {
    const result = verifyMirror(plan.target.path, recorded.mode, canonicalPath);
    if (result.ok) push("ok", `${recorded.mode} mirror in sync`);
    else
      push(
        "error",
        result.reason ?? "mirror drift",
        "Run 'skdd link -g' (or 'skdd link -g --force') to repair.",
      );
    return;
  }
  switch (plan.state) {
    case "mirror":
      push("ok", "whole-dir symlink to the colony — sees every skill");
      return;
    case "colony":
      push("ok", "is the colony dir itself");
      return;
    case "dangling":
      push(
        "error",
        "skills dir is a dead symlink",
        "Remove or repoint it by hand, then run 'skdd sync -g --apply'.",
      );
      return;
    case "not-dir":
      push("error", "a regular file sits where the skills dir should be");
      return;
    case "absent":
      push(
        "warn",
        `skills dir missing — ${plan.items.length} colony skill(s) not linked`,
        "Run 'skdd sync -g --apply' (per-skill, additive) — or 'skdd link -g' for a whole-dir symlink.",
      );
      return;
  }

  const c = countActions(plan);
  const byAction = (a: PlanItem["action"]) => plan.items.filter((i) => i.action === a);
  const total = c.ok + c.link + c.heal + c.shadow + c.foreign + c.conflict;
  let clean = true;
  if (c.link > 0) {
    clean = false;
    push(
      "warn",
      `${c.link} of ${total} colony skill(s) not linked: ${preview(byAction("link").map((i) => i.skill))}`,
      "Run 'skdd sync -g --apply' — additive per-skill links; unmanaged skills are never touched.",
    );
  }
  const dead = [
    ...byAction("heal"),
    ...byAction("prune").filter((i) => realOrNull(i.path) === null),
    ...byAction("broken"),
  ];
  if (dead.length > 0) {
    clean = false;
    push(
      "warn",
      `${dead.length} dead symlink(s): ${preview(
        dead.map((i) => `${i.skill} → ${tildify(i.previousLink ?? "")}`),
        3,
      )}`,
      "Run 'skdd doctor -g --fix' — repoints colony-named links, removes the rest (receipt in .skdd-forks/).",
    );
  }
  const excludedLive = byAction("prune").filter((i) => realOrNull(i.path) !== null);
  if (excludedLive.length > 0) {
    clean = false;
    push(
      "warn",
      `${excludedLive.length} link(s) to skills excluded on this machine: ${preview(excludedLive.map((i) => i.skill))}`,
      "Run 'skdd sync -g --apply' to retract them.",
    );
  }
  const shadows = byAction("shadow");
  if (shadows.length > 0) {
    clean = false;
    const diverged = shadows.filter((i) => !i.diff?.identical);
    const identical = shadows.length - diverged.length;
    const parts = [
      identical ? `${identical} identical (safe to reclaim)` : "",
      diverged.length
        ? `${diverged.length} diverged: ${preview(
            diverged.map((i) => i.skill),
            4,
          )}`
        : "",
    ].filter(Boolean);
    push(
      "warn",
      `${shadows.length} real-dir shadow cop${shadows.length === 1 ? "y" : "ies"} of colony skills — ${parts.join("; ")}`,
      "Real-dir copies drift silently. 'skdd sync -g --reclaim-shadows' shows the plan; add --apply to back them up to .skdd-forks/ and link the colony version.",
    );
  }
  const foreign = byAction("foreign");
  if (foreign.length > 0) {
    clean = false;
    push(
      "warn",
      `${foreign.length} link(s) resolve to a different copy than the colony: ${preview(foreign.map((i) => i.skill))}`,
      "Review with 'skdd sync -g'; --reclaim-shadows repoints them.",
    );
  }
  const unloadable = unloadableEntries(plan);
  if (unloadable.length > 0) {
    clean = false;
    push(
      "warn",
      `${unloadable.length} entr${unloadable.length === 1 ? "y" : "ies"} the harness can't load (no SKILL.md, or missing name/description): ${preview(unloadable)}`,
    );
  }
  if (clean) {
    push("ok", `${c.ok}/${total} colony skill(s) linked · ${plan.unmanaged} unmanaged left as-is`);
  }
}

/**
 * Unmanaged entries a harness would silently skip: a directory without a
 * SKILL.md, or a SKILL.md lacking the spec-required `name`/`description`.
 */
function unloadableEntries(plan: TargetPlan): string[] {
  const colony = new Set(plan.items.map((i) => i.skill));
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(plan.dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name.startsWith(".") || colony.has(name)) continue;
    const p = join(plan.dir, name);
    // Only directories (or links to them) are skill candidates; stray files and
    // dead links (reported separately) are not.
    let isDir = false;
    try {
      isDir = statSync(p).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;
    const md = join(p, "SKILL.md");
    if (!existsSync(md)) {
      // A grouping dir of nested skills (some harnesses scan one level deeper) is fine.
      let children: string[] = [];
      try {
        children = readdirSync(p);
      } catch {
        children = [];
      }
      const nested = children.some((c) => existsSync(join(p, c, "SKILL.md")));
      if (!nested) out.push(name);
      continue;
    }
    try {
      const fm = matter(readFileSync(md, "utf8")).data as Record<string, unknown>;
      if (!fm.name || !fm.description) out.push(name);
    } catch {
      out.push(name);
    }
  }
  return out.sort();
}

/** Project mode: only dead symlinks inside real harness dirs are new in v2 (mirrors keep v1 checks). */
function checkProjectDeadLinks(ctx: SyncContext, checks: DoctorCheck[]): void {
  for (const plan of ctx.plans) {
    if (plan.state !== "per-skill") continue;
    const dead = plan.items.filter(
      (i) =>
        i.action === "heal" ||
        i.action === "broken" ||
        (i.action === "prune" && realOrNull(i.path) === null),
    );
    if (dead.length === 0) continue;
    checks.push({
      section: "Mirrors",
      status: "warn",
      message: `${relative(ctx.root, plan.target.path) || plan.target.path}: ${dead.length} dead symlink(s): ${preview(
        dead.map((i) => `${i.skill} → ${tildify(i.previousLink ?? "")}`),
        3,
      )}`,
      hint: "Run 'skdd doctor --fix' to repair them (receipt in .skdd-forks/).",
    });
  }
}

function checkMirrors(cwd: string, canonicalPath: string, checks: DoctorCheck[]): void {
  const state = loadState(cwd);
  const detected = detectAllHarnesses(cwd);

  if (!state && detected.length === 0) {
    checks.push({
      section: "Mirrors",
      status: "ok",
      message: "no harness markers and no .skdd-sync.json — single-harness or not yet linked",
    });
    return;
  }
  if (!state && detected.length > 0) {
    checks.push({
      section: "Mirrors",
      status: "warn",
      message: `${detected.length} harness(es) detected (${detected.join(", ")}) but no .skdd-sync.json`,
      hint: "Run 'skdd link' to materialize mirrors into each harness dir.",
    });
    return;
  }
  if (state!.mirrors.length === 0) {
    checks.push({
      section: "Mirrors",
      status: "warn",
      message: ".skdd-sync.json exists but has no mirrors recorded",
      hint: "Run 'skdd link' to populate it.",
    });
    return;
  }

  let okCount = 0;
  let driftCount = 0;
  for (const mirror of state!.mirrors) {
    // Mirror targets in global scope are stored as absolute paths; project scope uses
    // relative paths. isAbsolute guard handles both correctly on all platforms.
    const target = isAbsolute(mirror.target) ? mirror.target : join(cwd, mirror.target);
    const result = verifyMirror(target, mirror.mode, canonicalPath);
    if (result.ok) {
      okCount++;
    } else {
      driftCount++;
      checks.push({
        section: "Mirrors",
        status: "error",
        message: `${mirror.target}: ${result.reason}`,
        hint: "Run 'skdd link' (or 'skdd link --force' if the target has user data) to repair.",
      });
    }
  }
  if (driftCount === 0) {
    checks.push({
      section: "Mirrors",
      status: "ok",
      message: `${okCount} mirror(s) in sync (${state!.mirrors.map((m) => m.target).join(", ")})`,
    });
  }
}

function verifyMirror(
  target: string,
  mode: "symlink" | "copy",
  canonicalPath: string,
): { ok: boolean; reason?: string } {
  if (!existsSync(target)) {
    return { ok: false, reason: "mirror path does not exist" };
  }
  try {
    const stat = lstatSync(target);
    if (mode === "symlink") {
      if (!stat.isSymbolicLink()) {
        return { ok: false, reason: "expected symlink, found regular directory/file" };
      }
      const linkTarget = readlinkSync(target);
      const expected = relative(dirname(target), canonicalPath);
      if (linkTarget !== expected) {
        return {
          ok: false,
          reason: `symlink points at '${linkTarget}', expected '${expected}'`,
        };
      }
      return { ok: true };
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: "expected directory copy, found symlink" };
    }
    if (!stat.isDirectory()) {
      return { ok: false, reason: "expected directory copy, found file" };
    }
    // Compare tree hashes to detect stale copies.
    const targetHash = dirTreeHash(target);
    const canonicalHash = dirTreeHash(canonicalPath);
    if (targetHash !== canonicalHash) {
      return {
        ok: false,
        reason: "copy is stale — contents differ from canonical",
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

function checkInstructions(cwd: string, checks: DoctorCheck[]): void {
  const found: Array<{ file: string; hasBlock: boolean }> = [];
  for (const file of INSTRUCTION_FILES) {
    const p = join(cwd, file);
    if (!existsSync(p)) continue;
    const content = readFileSync(p, "utf8");
    const hasBlock = content.includes("## Skills") && content.includes(".skills-registry.md");
    found.push({ file, hasBlock });
  }
  if (found.length === 0) {
    checks.push({
      section: "Instructions",
      status: "warn",
      message: `no agent instruction files found (expected any of: ${INSTRUCTION_FILES.join(", ")})`,
      hint: "Run 'skdd init' to scaffold CLAUDE.md / AGENTS.md / .cursor/rules/skills.mdc.",
    });
    return;
  }
  const withBlock = found.filter((f) => f.hasBlock);
  const withoutBlock = found.filter((f) => !f.hasBlock);
  if (withBlock.length > 0) {
    checks.push({
      section: "Instructions",
      status: "ok",
      message: `${withBlock.length} instruction file(s) reference the skills registry: ${withBlock
        .map((f) => f.file)
        .join(", ")}`,
    });
  }
  if (withoutBlock.length > 0) {
    checks.push({
      section: "Instructions",
      status: "warn",
      message: `${withoutBlock.length} instruction file(s) lack a Skills block: ${withoutBlock
        .map((f) => f.file)
        .join(", ")}`,
      hint: "Run 'skdd init' — it will append the block if missing.",
    });
  }
}

function emitJson(
  cwd: string,
  canonical: string,
  checks: DoctorCheck[],
  extra: {
    fixes?: DoctorFix[];
    applied?: { mutations: Mutation[]; errors: string[]; receipt: string | null };
  } = {},
): void {
  const counts = {
    total: checks.length,
    ok: checks.filter((c) => c.status === "ok").length,
    warn: checks.filter((c) => c.status === "warn").length,
    error: checks.filter((c) => c.status === "error").length,
  };
  console.log(JSON.stringify({ cwd, canonical, counts, checks, ...extra }, null, 2));
}

function emitFixPlan(fixes: DoctorFix[], global: boolean): void {
  if (fixes.length === 0) {
    logger.dim("Fix plan: nothing for --fix to repair.");
    return;
  }
  console.log(pc.bold(`Fix plan (dry run — nothing changed)`));
  const byKind = new Map<DoctorFix["kind"], DoctorFix[]>();
  for (const f of fixes) byKind.set(f.kind, [...(byKind.get(f.kind) ?? []), f]);
  const LABEL: Record<DoctorFix["kind"], string> = {
    "heal-link": "↻ repoint dead link to colony",
    "prune-link": "- remove dead link into colony",
    "remove-dead-link": "- remove dead link",
    "rebuild-registry": "⟳ regenerate registry",
  };
  for (const [kind, list] of byKind) {
    console.log(`  ${LABEL[kind]} (${list.length})`);
    for (const f of list.slice(0, 15)) {
      console.log(`    ${tildify(f.path)} ${pc.dim(f.detail.replaceAll(homedir(), "~"))}`);
    }
    if (list.length > 15) console.log(pc.dim(`    … ${list.length - 15} more (use --json)`));
  }
  console.log("");
  logger.info(
    `Apply with ${pc.cyan(`skdd doctor${global ? " -g" : ""} --fix`)} — only dead symlinks and generated registry files are touched; every removed link is recorded in .skdd-forks/.`,
  );
}

function emitApplied(applied: {
  mutations: Mutation[];
  errors: string[];
  receipt: string | null;
}): void {
  logger.success(`--fix applied ${applied.mutations.length} repair(s).`);
  if (applied.receipt) logger.dim(`receipt: ${tildify(applied.receipt)}`);
  for (const e of applied.errors) logger.error(e);
}

function emitHuman(cwd: string, canonical: string, checks: DoctorCheck[]): void {
  logger.heading("skdd doctor");
  logger.dim(`project:   ${cwd}`);
  logger.dim(`canonical: ${canonical}/`);
  console.log("");

  const sections: string[] = [];
  for (const c of checks) {
    if (!sections.includes(c.section)) sections.push(c.section);
  }
  for (const section of sections) {
    console.log(pc.bold(section));
    for (const check of checks.filter((c) => c.section === section)) {
      const icon =
        check.status === "ok"
          ? pc.green("✓")
          : check.status === "warn"
            ? pc.yellow("!")
            : pc.red("✗");
      console.log(`  ${icon} ${check.message}`);
      if (check.hint) {
        console.log(`    ${pc.dim("→ " + check.hint)}`);
      }
    }
    console.log("");
  }

  const oks = checks.filter((c) => c.status === "ok").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  const errors = checks.filter((c) => c.status === "error").length;
  if (errors === 0 && warns === 0) {
    logger.success(`All ${oks} check(s) passed.`);
  } else if (errors === 0) {
    logger.warn(`${oks} ok · ${warns} warning(s) · 0 errors`);
  } else {
    logger.error(`${oks} ok · ${warns} warning(s) · ${errors} error(s)`);
  }
}
