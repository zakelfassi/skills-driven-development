import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildShortlist,
  DEFAULT_CAPS,
  DEFAULT_SIMILARITY,
  estimateTokens,
  LONG_DESCRIPTION,
  listedChars,
  measureDir,
  measureSkill,
  nearDuplicates,
  type SkillFootprint,
  sharedTriggers,
} from "../lib/budget.js";
import { skddHome, tildify } from "../lib/global.js";
import { logger, pc } from "../lib/logger.js";
import { loadRegistry, type RegistryEntry } from "../lib/registry.js";
import { type Align, renderTable } from "../lib/table.js";
import { computeSyncContext } from "./sync.js";

export interface BudgetOptions {
  cwd?: string;
  global?: boolean;
  /** Listing caps in characters (default 16K and 32K). */
  caps?: number[];
  /** Jaccard threshold for near-duplicate descriptions (0..1). */
  similarity?: number;
  /** Shortlist length. */
  top?: number;
  json?: boolean;
  /** Exit 1 when the colony listing exceeds the smallest cap. */
  strict?: boolean;
}

export async function runBudget(opts: BudgetOptions = {}): Promise<number> {
  const caps = (opts.caps?.length ? opts.caps : DEFAULT_CAPS).slice().sort((a, b) => a - b);
  const similarity = opts.similarity ?? DEFAULT_SIMILARITY;
  const ctx = computeSyncContext({ global: opts.global, cwd: opts.cwd });
  if (!existsSync(ctx.canonicalPath)) {
    logger.error(`Canonical skills directory missing: ${tildify(ctx.canonicalPath)}`);
    return 1;
  }
  const root = opts.global ? skddHome() : resolve(opts.cwd ?? process.cwd());
  const colony = ctx.skills
    .filter((s) => s.status !== "ignored")
    .map((s) => measureSkill(s.dir, s.name))
    .filter((s): s is SkillFootprint => s !== null);
  const visible = colony.filter((s) => !s.hidden);
  const chars = listedChars(colony);

  const targets = ctx.plans.map((p) => {
    const dir =
      p.state === "absent" || p.state === "dangling" || p.state === "not-dir" ? null : p.dir;
    const skills = dir ? measureDir(dir) : [];
    const c = listedChars(skills);
    return {
      id: p.target.id,
      label: p.target.label,
      path: p.target.path,
      state: p.state,
      skills: skills.filter((s) => !s.hidden).length,
      chars: c,
      tokens: estimateTokens(c),
    };
  });

  const duplicates = nearDuplicates(visible, similarity);
  const triggers = sharedTriggers(visible);
  const noTrigger = visible.filter((s) => !s.hasTrigger).map((s) => s.name);
  const longest = [...visible]
    .filter((s) => s.description.length > LONG_DESCRIPTION)
    .sort((a, b) => b.description.length - a.description.length);
  const modelEra = colony.filter((s) => s.modelEra.length > 0);
  let registry: RegistryEntry[] = [];
  try {
    registry = loadRegistry(root).skills;
  } catch {
    registry = []; // a malformed registry is doctor's finding, not budget's
  }
  const shortlist = buildShortlist(colony, duplicates, registry).slice(0, opts.top ?? 15);
  const overSmallest = chars > caps[0]!;

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          root,
          canonical: ctx.canonicalPath,
          caps,
          colony: {
            skills: colony.length,
            listed: visible.length,
            hidden: colony.length - visible.length,
            chars,
            tokens: estimateTokens(chars),
          },
          targets,
          skills: colony.map(({ dir: _dir, ...s }) => s),
          nearDuplicates: duplicates,
          sharedTriggers: triggers,
          missingTrigger: noTrigger,
          shortlist,
        },
        null,
        2,
      ),
    );
    return opts.strict && overSmallest ? 1 : 0;
  }

  logger.heading(`skdd budget — ${tildify(ctx.canonicalPath)}`);
  const hidden = colony.length - visible.length;
  console.log(
    `  ${pc.bold(String(visible.length))} listed skills · ${pc.bold(chars.toLocaleString("en-US"))} chars of name+description ≈ ${pc.bold(kTokens(estimateTokens(chars)))} tokens${hidden ? pc.dim(` · ${hidden} hidden (disable-model-invocation)`) : ""}`,
  );
  for (const cap of caps) console.log(`  ${gauge(chars, cap)}`);
  console.log("");

  if (targets.length > 0) {
    console.log(pc.bold("What each harness loads (colony + its own skills)"));
    const rows = targets.map((t) => [
      t.label,
      tildify(t.path),
      t.state === "absent" ? pc.dim("—") : String(t.skills),
      t.state === "absent" ? pc.dim("—") : t.chars.toLocaleString("en-US"),
      t.state === "absent" ? pc.dim("—") : `≈${kTokens(t.tokens)}`,
      ...caps.map((cap) => (t.state === "absent" ? pc.dim("—") : pct(t.chars, cap))),
    ]);
    const header = [
      "Harness",
      "Dir",
      "Skills",
      "Chars",
      "Tokens",
      ...caps.map((c) => `% of ${kChars(c)}`),
    ];
    const align: Align[] = [
      "left",
      "left",
      "right",
      "right",
      "right",
      ...caps.map((): Align => "right"),
    ];
    for (const line of renderTable(header, rows, align)) console.log(`  ${line}`);
    console.log("");
  }

  if (longest.length > 0) {
    console.log(
      pc.bold(
        `Heaviest descriptions (${longest.length} over ${LONG_DESCRIPTION} chars — trim target ≤300)`,
      ),
    );
    for (const s of longest.slice(0, 8)) {
      console.log(`  ${String(s.description.length).padStart(5)}  ${s.name}`);
    }
    if (longest.length > 8) console.log(pc.dim(`         … ${longest.length - 8} more (--json)`));
    console.log("");
  }

  if (duplicates.length > 0 || triggers.length > 0) {
    console.log(pc.bold("Overlapping triggers"));
    for (const d of duplicates.slice(0, 10)) {
      console.log(
        `  ${pc.yellow(`${Math.round(d.similarity * 100)}%`.padStart(4))}  ${d.a} ↔ ${d.b}`,
      );
    }
    for (const t of triggers.slice(0, 10)) {
      console.log(
        `  ${pc.yellow('"')}${t.phrase}${pc.yellow('"')} claimed by ${t.skills.join(", ")}`,
      );
    }
    console.log("");
  }

  if (noTrigger.length > 0) {
    console.log(pc.bold(`Missing a "Use when…" trigger (${noTrigger.length})`));
    console.log(`  ${wrapList(noTrigger)}`);
    console.log("");
  }

  if (modelEra.length > 0) {
    console.log(
      pc.bold(`Model-era prose to review (${modelEra.length}) — run fable-5-2-prompt-audit`),
    );
    for (const s of modelEra.slice(0, 10)) {
      const m = s.modelEra[0]!;
      console.log(`  ${s.name}:${m.line}  ${pc.dim(m.rule)}  ${pc.dim(`“${m.text}”`)}`);
    }
    console.log("");
  }

  if (shortlist.length > 0) {
    console.log(pc.bold("Shortlist — biggest wins first"));
    const rows = shortlist.map((i) => [
      i.action,
      i.skill,
      i.savings > 0 ? `-${i.savings.toLocaleString("en-US")}` : pc.dim("—"),
      pc.dim(i.reason),
    ]);
    for (const line of renderTable(["Action", "Skill", "Chars", "Why"], rows, [
      "left",
      "left",
      "right",
      "left",
    ])) {
      console.log(`  ${line}`);
    }
    const savings = shortlist.reduce((n, i) => n + i.savings, 0);
    console.log("");
    logger.dim(
      `Acting on the shortlist frees ≈${savings.toLocaleString("en-US")} chars. Before deleting prose, the earn-your-tokens skill's blinded ablation proves what earns its context.`,
    );
  }
  return opts.strict && overSmallest ? 1 : 0;
}

function kTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
}

function kChars(n: number): string {
  return n % 1000 === 0 ? `${n / 1000}K` : n.toLocaleString("en-US");
}

function pct(chars: number, cap: number): string {
  const p = Math.round((chars / cap) * 100);
  const s = `${p}%`;
  return p > 100 ? pc.red(s) : p >= 80 ? pc.yellow(s) : pc.green(s);
}

/** `[██████░░░░] 61% of 16K cap` — over-cap renders the overflow in red. */
function gauge(chars: number, cap: number): string {
  const width = 24;
  const ratio = chars / cap;
  const filled = Math.min(width, Math.round(ratio * width));
  const bar = "█".repeat(filled) + "░".repeat(width - filled);
  const color = ratio > 1 ? pc.red : ratio >= 0.8 ? pc.yellow : pc.green;
  const over =
    ratio > 1
      ? ` — over by ${(chars - cap).toLocaleString("en-US")} chars; harnesses truncate or drop skills past this`
      : "";
  return `${color(bar)} ${pct(chars, cap)} of a ${kChars(cap)}-char listing cap${pc.dim(over)}`;
}

function wrapList(names: string[], width = 96): string {
  const lines: string[] = [];
  let cur = "";
  for (const n of names) {
    if (cur && cur.length + n.length + 2 > width) {
      lines.push(cur);
      cur = "";
    }
    cur = cur ? `${cur}, ${n}` : n;
  }
  if (cur) lines.push(cur);
  return lines.join("\n  ");
}
