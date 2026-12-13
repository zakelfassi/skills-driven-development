import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { git, isGitWorkTree } from "../lib/git.js";
import { skddHome, tildify } from "../lib/global.js";
import { parseHarnessList } from "../lib/harness.js";
import { logger, pc } from "../lib/logger.js";
import {
  ACTION_GLYPH,
  type ApplyResult,
  applyTargetPlan,
  countActions,
  describeDiff,
  forksStamp,
  type PlanItem,
  planTarget,
  type SkillAction,
  type TargetPlan,
  writeReceipt,
} from "../lib/per-skill.js";
import {
  planRegistryRebuild,
  splitConflict,
  writeRegistryRebuild,
} from "../lib/registry-rebuild.js";
import {
  byCodePoint,
  type ColonySkill,
  colonyCanonicalPath,
  listColonySkills,
  loadSyncConfig,
  type MachineProfile,
  resolveMachine,
  resolveTargets,
} from "../lib/sync-config.js";
import { type Align, renderTable } from "../lib/table.js";

export interface SyncOptions {
  cwd?: string;
  global?: boolean;
  /** Raw harness/custom ids (already split); default = auto-detect. */
  harnesses?: string[];
  /** Execute the plan. Without it, sync only prints what it would do. */
  apply?: boolean;
  /** Replace shadow copies / foreign links with colony links (shadows are backed up first). */
  reclaimShadows?: boolean;
  /** `git pull --rebase` the colony first (registry conflicts auto-resolved). */
  remote?: boolean;
  json?: boolean;
  verbose?: boolean;
  quiet?: boolean;
  /** Heading shown to the user (`skdd link -g --per-skill` reuses this engine). */
  commandLabel?: string;
}

export interface SyncContext {
  scope: "global" | "project";
  root: string;
  canonicalPath: string;
  machine: MachineProfile;
  skills: ColonySkill[];
  plans: TargetPlan[];
}

/** Resolve colony, machine profile, targets, and a per-target plan. Pure read. */
export function computeSyncContext(opts: {
  cwd?: string;
  global?: boolean;
  harnesses?: string[];
}): SyncContext {
  const scope = opts.global ? "global" : "project";
  const root = opts.global ? skddHome() : resolve(opts.cwd ?? process.cwd());
  const canonicalPath = colonyCanonicalPath(root);
  const config = loadSyncConfig(root);
  const machine = resolveMachine(root, config);
  const skills = listColonySkills(root, canonicalPath, machine.excluded);
  const only = opts.harnesses?.length
    ? parseHarnessList(
        opts.harnesses.join(","),
        config.targets.map((t) => t.id),
      )
    : undefined;
  const targets = resolveTargets({ scope, root, config, only });
  const plans = targets.map((t) => planTarget(t, canonicalPath, skills));
  return { scope, root, canonicalPath, machine, skills, plans };
}

export async function runSync(opts: SyncOptions = {}): Promise<number> {
  const root = opts.global ? skddHome() : resolve(opts.cwd ?? process.cwd());
  const label = opts.commandLabel ?? `skdd sync${opts.global ? " -g" : ""}`;
  const quiet = opts.quiet || opts.json;

  let remote: RemoteReport | undefined;
  if (opts.remote) {
    remote = syncRemote(root, Boolean(opts.apply));
    if (!quiet) printRemote(remote);
    if (!remote.ok) {
      if (opts.json) console.log(JSON.stringify({ remote }, null, 2));
      return 1;
    }
  }

  let ctx: SyncContext;
  try {
    ctx = computeSyncContext(opts);
  } catch (err) {
    logger.error((err as Error).message);
    return 2;
  }
  if (!existsSync(ctx.canonicalPath)) {
    logger.error(`Canonical skills directory missing: ${tildify(ctx.canonicalPath)}`);
    logger.dim(opts.global ? "Run 'skdd init -g' to create it." : "Run 'skdd init' to create it.");
    return 1;
  }

  const applied: Array<{ plan: TargetPlan; result: ApplyResult }> = [];
  let receipt: string | null = null;
  if (opts.apply) {
    const forksDir = join(ctx.root, ".skdd-forks", forksStamp());
    for (const plan of ctx.plans) {
      applied.push({
        plan,
        result: applyTargetPlan(plan, { reclaimShadows: opts.reclaimShadows, forksDir }),
      });
    }
    receipt = writeReceipt(
      forksDir,
      "sync",
      applied.flatMap((a) => a.result.mutations),
    );
  }
  const errors = applied.flatMap((a) => a.result.errors);

  if (opts.json) {
    console.log(JSON.stringify(toJson(ctx, applied, receipt, remote), null, 2));
    return errors.length > 0 ? 1 : 0;
  }
  if (!opts.quiet) {
    printPlan(ctx, label, opts);
    printOutcome(ctx, opts, applied, receipt);
  }
  for (const e of errors) logger.error(`${tildify(e.path)}: ${e.message}`);
  return errors.length > 0 ? 1 : 0;
}

// ── rendering ────────────────────────────────────────────────────────────────

const COLUMNS: SkillAction[] = ["link", "heal", "prune", "shadow", "foreign", "broken", "ok"];

const STATE_NOTE: Record<Exclude<TargetPlan["state"], "per-skill" | "absent">, string> = {
  mirror: "whole-dir symlink to the colony — already sees every skill",
  colony: "is the colony itself — nothing to link",
  dangling: "dir is a dead symlink — fix or remove it by hand",
  "not-dir": "a file sits where the skills dir should be — skipped",
};

const DETAIL_LIMIT = 12;

function printPlan(ctx: SyncContext, label: string, opts: SyncOptions): void {
  const active = ctx.skills.filter((s) => s.status === "active").length;
  const excluded = ctx.skills.filter((s) => s.status === "excluded").length;
  const ignored = ctx.skills.filter((s) => s.status === "ignored").length;
  logger.heading(`${label} — ${opts.apply ? "applying" : "dry run (nothing will change)"}`);
  const extra = [
    excluded ? `${excluded} excluded on this machine` : "",
    ignored ? `${ignored} git-ignored` : "",
  ].filter(Boolean);
  logger.dim(
    `colony:  ${tildify(ctx.canonicalPath)} (${active} skills${extra.length ? ` · ${extra.join(" · ")}` : ""})`,
  );
  const m = ctx.machine;
  logger.dim(
    `machine: ${m.name} (from ${m.from}; ${m.excludeFile ? tildify(m.excludeFile) : `no machines/${m.name}.exclude`})`,
  );
  console.log("");

  if (ctx.plans.length === 0) {
    logger.warn(
      ctx.scope === "global"
        ? "No harness dirs found. Pass --harness <id> or add `targets` to .skdd-sync.json."
        : "No harness markers in this project. Pass --harness <id>.",
    );
    return;
  }

  const linked = ctx.plans.filter((p) => p.state === "per-skill" || p.state === "absent");
  if (linked.length > 0) {
    const rows = linked.map((p) => {
      const c = countActions(p);
      return [
        p.target.label,
        tildify(p.target.path) + (p.state === "absent" ? pc.dim(" (new)") : ""),
        ...COLUMNS.map((a) => cellCount(a, c[a])),
        p.unmanaged ? String(p.unmanaged) : pc.dim("0"),
      ];
    });
    const header = [
      "Harness",
      "Dir",
      ...COLUMNS.map((a) => `${ACTION_GLYPH[a]} ${a}`),
      "unmanaged",
    ];
    const align: Align[] = ["left", "left", ...COLUMNS.map((): Align => "right"), "right"];
    for (const line of renderTable(header, rows, align)) console.log(`  ${line}`);
  }
  for (const p of ctx.plans) {
    if (p.state === "per-skill" || p.state === "absent") continue;
    const note = STATE_NOTE[p.state];
    const mark = p.state === "dangling" || p.state === "not-dir" ? pc.red("✗") : pc.green("✓");
    console.log(`  ${mark} ${p.target.label} ${pc.dim(tildify(p.target.path))} — ${note}`);
  }
  console.log("");

  for (const p of ctx.plans) {
    const shown = p.items.filter((i) => opts.verbose || i.action !== "ok");
    if (shown.length === 0) continue;
    console.log(`  ${pc.bold(p.target.label)} ${pc.dim(tildify(p.target.path))}`);
    const byAction = new Map<SkillAction, PlanItem[]>();
    for (const i of shown) byAction.set(i.action, [...(byAction.get(i.action) ?? []), i]);
    for (const action of [...COLUMNS, "conflict" as const]) {
      let items = byAction.get(action) ?? [];
      if ((action === "shadow" || action === "foreign") && !opts.verbose) {
        // Byte-identical copies are pure noise one by one: summarize them in a line.
        const identical = items.filter((i) => i.diff?.identical);
        items = items.filter((i) => !i.diff?.identical);
        if (identical.length > 0) {
          const names = identical.map((i) => i.skill);
          const shown =
            names.slice(0, 6).join(", ") + (names.length > 6 ? `, +${names.length - 6}` : "");
          console.log(
            `    ${glyph(action)} ${action.padEnd(8)} ${identical.length} identical to the colony — safe to reclaim ${pc.dim(`(${shown})`)}`,
          );
        }
      }
      const limit = opts.verbose ? items.length : DETAIL_LIMIT;
      for (const item of items.slice(0, limit)) {
        console.log(`    ${glyph(action)} ${action.padEnd(8)} ${item.skill}${detail(item, opts)}`);
      }
      if (items.length > limit) {
        console.log(pc.dim(`      … ${items.length - limit} more ${action} (use --verbose)`));
      }
    }
    console.log("");
  }
}

function printOutcome(
  ctx: SyncContext,
  opts: SyncOptions,
  applied: Array<{ plan: TargetPlan; result: ApplyResult }>,
  receipt: string | null,
): void {
  const total = (a: SkillAction) =>
    ctx.plans.reduce((n, p) => n + p.items.filter((i) => i.action === a).length, 0);
  const safe = total("link") + total("heal") + total("prune");
  const reclaimable = total("shadow") + total("foreign");
  if (opts.apply) {
    const done = applied.reduce((n, a) => n + a.result.mutations.length, 0);
    logger.success(
      `${done} change(s) applied. Nothing unmanaged was overwritten or deleted${opts.reclaimShadows ? "; reclaimed copies were moved to .skdd-forks/, not removed" : ""}.`,
    );
    if (receipt) logger.dim(`receipt: ${tildify(receipt)}`);
    if (reclaimable > 0 && !opts.reclaimShadows) {
      logger.warn(
        `${reclaimable} shadow copy/foreign link(s) kept. Re-run with --reclaim-shadows to back them up to .skdd-forks/ and link the colony version.`,
      );
    }
  } else if (safe + (opts.reclaimShadows ? reclaimable : 0) === 0) {
    logger.success("Everything is in sync.");
    if (reclaimable > 0) {
      logger.dim(`${reclaimable} shadow copy/foreign link(s) present — see --reclaim-shadows.`);
    }
  } else {
    const n = safe + (opts.reclaimShadows ? reclaimable : 0);
    const flags = [
      ctx.scope === "global" ? "-g" : "",
      "--apply",
      opts.reclaimShadows ? "--reclaim-shadows" : "",
    ].filter(Boolean);
    logger.info(
      `${pc.bold("Dry run")} — nothing changed. ${n} change(s) ready: ${pc.cyan(`skdd sync ${flags.join(" ")}`)}`,
    );
    if (reclaimable > 0 && !opts.reclaimShadows) {
      logger.dim(
        `${reclaimable} shadow copy/foreign link(s) are kept unless you add --reclaim-shadows (copies are moved to .skdd-forks/ first).`,
      );
    }
  }
  const broken = total("broken");
  if (broken > 0) {
    logger.dim(
      `${broken} dead symlink(s) unrelated to the colony — 'skdd doctor${ctx.scope === "global" ? " -g" : ""} --fix' removes them (with a receipt).`,
    );
  }
}

function cellCount(action: SkillAction, n: number): string {
  if (n === 0) return pc.dim("0");
  if (action === "ok") return String(n);
  if (action === "shadow" || action === "foreign" || action === "broken")
    return pc.yellow(String(n));
  return pc.cyan(String(n));
}

function glyph(action: SkillAction): string {
  const g = ACTION_GLYPH[action];
  if (action === "link" || action === "heal") return pc.green(g);
  if (action === "prune") return pc.cyan(g);
  if (action === "ok") return pc.dim(g);
  return action === "conflict" || action === "broken" ? pc.red(g) : pc.yellow(g);
}

function detail(item: PlanItem, opts: SyncOptions): string {
  switch (item.action) {
    case "heal":
      return pc.dim(`  was → ${tildify(item.previousLink ?? "")}`);
    case "prune":
      return pc.dim(`  → ${tildify(item.previousLink ?? "")} (skill gone or excluded here)`);
    case "broken":
      return pc.dim(`  → ${tildify(item.previousLink ?? "")}`);
    case "shadow":
      return pc.dim(
        `  real copy, ${item.diff ? describeDiff(item.diff) : "unknown diff"}${opts.reclaimShadows ? " → backed up, then linked" : ""}`,
      );
    case "foreign":
      return pc.dim(
        `  → ${tildify(item.resolvedTo ?? "")}, ${item.diff ? describeDiff(item.diff) : "unknown diff"}`,
      );
    case "conflict":
      return pc.dim("  not a directory — left alone");
    default:
      return "";
  }
}

function toJson(
  ctx: SyncContext,
  applied: Array<{ plan: TargetPlan; result: ApplyResult }>,
  receipt: string | null,
  remote: RemoteReport | undefined,
) {
  return {
    scope: ctx.scope,
    root: ctx.root,
    canonical: ctx.canonicalPath,
    machine: {
      name: ctx.machine.name,
      from: ctx.machine.from,
      excludeFile: ctx.machine.excludeFile,
      excluded: [...ctx.machine.excluded].sort(),
    },
    skills: {
      active: ctx.skills.filter((s) => s.status === "active").length,
      excluded: ctx.skills.filter((s) => s.status === "excluded").map((s) => s.name),
      ignored: ctx.skills.filter((s) => s.status === "ignored").map((s) => s.name),
    },
    targets: ctx.plans.map((p) => ({
      id: p.target.id,
      ids: p.target.ids,
      label: p.target.label,
      path: p.target.path,
      source: p.target.source,
      state: p.state,
      counts: countActions(p),
      unmanaged: p.unmanaged,
      items: p.items.filter((i) => i.action !== "ok"),
    })),
    applied: applied.length
      ? applied.map((a) => ({ target: a.plan.target.id, ...a.result }))
      : undefined,
    receipt: receipt ?? undefined,
    remote,
  };
}

// ── remote ───────────────────────────────────────────────────────────────────

/** Files `sync --remote` may regenerate to resolve a rebase conflict. */
export const REGENERABLE = [".skills-registry.md", ".skills-registry.json", ".colony.json"];

export interface RemoteReport {
  ok: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  /** Commits whose registry conflicts were regenerated. */
  regenerated: number;
  pulled: boolean;
  message: string;
  conflicts?: string[];
}

/**
 * `git fetch` + rebase the colony onto its upstream. Conflicts limited to the
 * generated registry files are resolved by deterministic regeneration (both
 * sides' usage stats merged) and the rebase continues; any other conflict
 * aborts the rebase, leaving the tree exactly as it was. Dry run fetches only.
 */
export function syncRemote(root: string, apply: boolean): RemoteReport {
  const report: RemoteReport = { ok: false, regenerated: 0, pulled: false, message: "" };
  if (!isGitWorkTree(root)) {
    report.message = `${tildify(root)} is not a git repository — nothing to pull.`;
    return report;
  }
  const up = git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (!up.ok) {
    report.message = "current branch has no upstream — set one with 'git branch -u origin/main'.";
    return report;
  }
  report.upstream = up.stdout.trim();
  const fetch = git(root, ["fetch", "--quiet"]);
  if (!fetch.ok) {
    report.message = `git fetch failed: ${fetch.stderr.trim()}`;
    return report;
  }
  const counts = git(root, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]);
  const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
  report.ahead = ahead ?? 0;
  report.behind = behind ?? 0;
  if (report.behind === 0) {
    report.ok = true;
    report.message = `up to date with ${report.upstream}`;
    return report;
  }
  // Uncommitted edits to files upstream also changed would conflict when the
  // autostash is re-applied AFTER a "successful" rebase — refuse up front.
  const dirty = lines(git(root, ["diff", "--name-only", "HEAD"]).stdout);
  const incoming = new Set(lines(git(root, ["diff", "--name-only", "HEAD...@{u}"]).stdout));
  const clash = dirty.filter((f) => incoming.has(f));
  if (clash.length > 0) {
    report.conflicts = clash;
    report.message = `uncommitted changes to ${clash.join(", ")} also changed upstream — commit or stash them first; nothing was touched.`;
    return report;
  }
  if (!apply) {
    report.ok = true;
    report.message = `would rebase ${report.ahead} local commit(s) onto ${report.behind} incoming from ${report.upstream}`;
    return report;
  }

  let step = git(root, ["rebase", "--autostash", "@{u}"]);
  for (let guard = 0; !step.ok && guard < 200; guard++) {
    const unmerged = git(root, ["diff", "--name-only", "--diff-filter=U"])
      .stdout.split("\n")
      .filter(Boolean);
    if (unmerged.length === 0) {
      // Resolution produced an empty commit (both machines made the same change).
      if (git(root, ["diff", "--cached", "--quiet"]).ok && rebaseInProgress(root)) {
        step = git(root, ["rebase", "--skip"]);
        continue;
      }
      break;
    }
    const foreign = unmerged.filter((f) => !REGENERABLE.includes(f));
    // .colony.json is hand-authored config around a generated skills[] array:
    // only auto-resolve when the two sides differ in generated parts alone.
    if (unmerged.includes(".colony.json") && !resolveColonyJsonConflict(root)) {
      foreign.push(".colony.json");
    }
    const abort = (why: string) => {
      git(root, ["rebase", "--abort"]);
      report.conflicts = foreign.length > 0 ? foreign : unmerged;
      report.message = `${why} — rebase aborted; local tree unchanged. Resolve by hand: git -C ${tildify(root)} pull --rebase`;
      return report;
    };
    if (foreign.length > 0) {
      return abort(`rebase conflicts outside the generated registry (${foreign.join(", ")})`);
    }
    const plan = planRegistryRebuild(root);
    const written = writeRegistryRebuild(root, plan).map((p) => relative(root, p));
    const leftover = unmerged.filter((f) => {
      const p = join(root, f);
      return existsSync(p) && splitConflict(readFileSync(p, "utf8")) !== null;
    });
    if (leftover.length > 0) {
      return abort(`could not regenerate ${leftover.join(", ")} without conflict markers`);
    }
    git(root, ["add", "--", ...new Set([...unmerged, ...written])]);
    report.regenerated++;
    step = git(root, ["rebase", "--continue"]);
  }
  if (!step.ok) {
    if (rebaseInProgress(root)) git(root, ["rebase", "--abort"]);
    report.message = `rebase failed: ${(step.stderr || step.stdout).trim()}`;
    return report;
  }
  // The autostash is re-applied after the rebase; a conflict there would leave
  // markers in the tree and the user's edits only in the stash.
  const stashClash = lines(git(root, ["diff", "--name-only", "--diff-filter=U"]).stdout);
  if (stashClash.length > 0) {
    report.conflicts = stashClash;
    report.message = `rebased onto ${report.upstream}, but re-applying your uncommitted changes conflicted in ${stashClash.join(", ")} — your edits are safe in 'git stash list'.`;
    return report;
  }
  report.ok = true;
  report.pulled = true;
  report.message = `rebased onto ${report.upstream} (${report.behind} incoming)${report.regenerated ? `; regenerated the registry for ${report.regenerated} conflicting commit(s)` : ""}`;
  return report;
}

/**
 * Resolve a conflicted `.colony.json` when the sides differ only in generated
 * parts: `skills[]` (rebuilt from disk afterwards) and `skillRegistry[]`
 * (unioned by name; the same name with different content is a real conflict).
 * Writes the merged manifest and returns true, or returns false untouched.
 */
function resolveColonyJsonConflict(root: string): boolean {
  const side = (n: 2 | 3): Record<string, unknown> | null => {
    const r = git(root, ["show", `:${n}:.colony.json`]);
    if (!r.ok) return null;
    try {
      return JSON.parse(r.stdout) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  const ours = side(2);
  const theirs = side(3);
  if (!ours || !theirs) return false;
  const { skills: _s1, skillRegistry: regA, ...restA } = ours;
  const { skills: _s2, skillRegistry: regB, ...restB } = theirs;
  if (stableJson(restA) !== stableJson(restB)) return false;
  const merged = new Map<string, unknown>();
  for (const e of [...asArray(regA), ...asArray(regB)]) {
    const name = e && typeof e === "object" && "name" in e ? e.name : undefined;
    if (typeof name !== "string") return false;
    const prev = merged.get(name);
    if (prev !== undefined && stableJson(prev) !== stableJson(e)) return false;
    merged.set(name, e);
  }
  const out: Record<string, unknown> = { ...ours };
  if (regA !== undefined || regB !== undefined) {
    out.skillRegistry = [...merged.keys()].sort(byCodePoint).map((k) => merged.get(k));
  }
  writeFileSync(join(root, ".colony.json"), `${JSON.stringify(out, null, 2)}\n`);
  return true;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** JSON with object keys sorted — equality that ignores key order. */
function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => byCodePoint(a, b)))
      : val,
  );
}

function lines(s: string): string[] {
  return s.split("\n").filter(Boolean);
}

function rebaseInProgress(root: string): boolean {
  return ["rebase-merge", "rebase-apply"].some((d) => {
    const p = git(root, ["rev-parse", "--git-path", d]).stdout.trim();
    return p !== "" && existsSync(resolve(root, p));
  });
}

function printRemote(r: RemoteReport): void {
  logger.heading("skdd sync --remote");
  if (r.ok) logger.success(r.message);
  else logger.error(r.message);
}
