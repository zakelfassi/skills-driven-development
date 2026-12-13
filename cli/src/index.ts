import { Command } from "commander";
import { runAdd } from "./commands/add.js";
import { runBudget } from "./commands/budget.js";
import { runDoctor } from "./commands/doctor.js";
import { runDrops } from "./commands/drops.js";
import { runForge } from "./commands/forge.js";
import { runHub } from "./commands/hub.js";
import { runImport } from "./commands/import.js";
import { runInit } from "./commands/init.js";
import { runLink } from "./commands/link.js";
import { runList } from "./commands/list.js";
import { runMcpAdd, runMcpList, runMcpRemove, runMcpSync } from "./commands/mcp.js";
import { runProofVerify } from "./commands/proof.js";
import { runPush } from "./commands/push.js";
import { runRegistryRebuild } from "./commands/registry.js";
import { runShow } from "./commands/show.js";
import { runSync } from "./commands/sync.js";
import { runValidate } from "./commands/validate.js";
import type { LinkMode } from "./lib/fs-link.js";
import { HARNESS_IDS, type Harness, normalizeHarness, parseHarnessList } from "./lib/harness.js";
import { logger } from "./lib/logger.js";
import type { McpHostId } from "./lib/mcp/schema.js";
import { parseKvPairs } from "./lib/parse-kv-pairs.js";
import { parseShellArgs } from "./lib/parse-shell-args.js";

declare const __SKDD_VERSION__: string;
const VERSION = typeof __SKDD_VERSION__ !== "undefined" ? __SKDD_VERSION__ : "0.0.0-dev";

const HARNESS_HELP = HARNESS_IDS.join("|");

/** Resolve a single `--harness` value (id, alias, or auto); unknown names fail fast. */
function oneHarness(value: string): Harness | "auto" {
  if (value === "auto") return "auto";
  const h = normalizeHarness(value);
  if (!h) throw new Error(`Unknown harness '${value}'. Valid: ${HARNESS_IDS.join(", ")}, auto`);
  return h;
}

/** Collect a repeatable / comma-separated numeric option (`--cap 16000 --cap 32000`). */
function numberList(value: string, acc: number[] = []): number[] {
  for (const part of value.split(",")) {
    const n = Number(part.trim().replace(/k$/i, "000"));
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Not a positive number: '${part}'`);
    acc.push(n);
  }
  return acc;
}

const program = new Command();

program
  .name("skdd")
  .description(
    "Skills-Driven Development CLI — validate, init, forge, list, show, link, doctor, and import skill colonies.",
  )
  .version(VERSION);

program
  .command("init")
  .description("Scaffold a SkDD colony in the current project (canonical skills/ + harness mirror)")
  .option("-H, --harness <name>", `Target harness: ${HARNESS_HELP}|auto`, "auto")
  .option("-f, --force", "Overwrite existing skillforge stub", false)
  .option(
    "--no-canonical",
    "Use the flat per-harness layout instead of canonical skills/ + symlink mirror",
  )
  .option(
    "-g, --global",
    "Initialize the global colony at ~/.skdd/ (links to all found harness dirs)",
  )
  .action(
    async (opts: {
      harness: Harness | "auto";
      force: boolean;
      canonical: boolean;
      global: boolean;
    }) => {
      const code = await runInit({
        harness: oneHarness(opts.harness),
        force: opts.force,
        canonical: opts.canonical,
        global: opts.global,
      });
      process.exit(code);
    },
  );

program
  .command("validate")
  .description("Validate SKILL.md files against the Agent Skills spec")
  .argument("[paths...]", "Files or directories to validate (defaults to current dir)")
  .option("--strict", "Treat warnings as errors (exit 1 on any issue)", false)
  .action(async (paths: string[], opts: { strict: boolean }) => {
    const code = await runValidate(paths, { strict: opts.strict });
    process.exit(code);
  });

const proof = program.command("proof").description("Verify proof-carrying skill receipts");

proof
  .command("verify")
  .description("Recompute a proof receipt verdict from target-bound independent evidence")
  .argument("<receipt>", "Path to a proof-receipt/v1 JSON file")
  .option("--skill <path>", "Bind the receipt to the exact SKILL.md bytes")
  .option("-j, --json", "Emit a machine-readable verification result", false)
  .action(async (receipt: string, opts: { skill?: string; json: boolean }) => {
    const code = await runProofVerify(receipt, { skill: opts.skill, json: opts.json });
    process.exit(code);
  });

program
  .command("forge")
  .description(
    "Forge a new skill: write a SKILL.md skeleton in skills/, register it, refresh mirrors",
  )
  .argument("<name>", "Skill name (kebab-case, ≤64 chars)")
  .option("-d, --from-description <text>", "Skill description (required in non-interactive mode)")
  .option("-n, --non-interactive", "Skip interactive prompts (CI / agent-driven use)", false)
  .option("-H, --harness <name>", `Target harness: ${HARNESS_HELP}|auto`, "auto")
  .option("--forged-by <id>", "Attribution for metadata.forged-by", "skdd-cli")
  .option("--no-canonical", "Write to the harness-specific dir instead of canonical skills/")
  .option("--skip-link", "Skip the post-forge mirror refresh (canonical mode only)", false)
  .option("-g, --global", "Forge into the global colony (~/.skdd/skills/) instead of the project")
  .action(
    async (
      name: string,
      opts: {
        fromDescription?: string;
        nonInteractive: boolean;
        harness: Harness | "auto";
        forgedBy: string;
        canonical: boolean;
        skipLink: boolean;
        global: boolean;
      },
    ) => {
      const code = await runForge(name, {
        fromDescription: opts.fromDescription,
        nonInteractive: opts.nonInteractive,
        harness: oneHarness(opts.harness),
        forgedBy: opts.forgedBy,
        canonical: opts.canonical,
        skipLink: opts.skipLink,
        global: opts.global,
      });
      process.exit(code);
    },
  );

program
  .command("link")
  .description("Sync canonical skills/ into harness-specific mirrors (.claude/skills, etc.)")
  .option(
    "-m, --mode <mode>",
    "Link mode: symlink|copy|auto (default: auto — symlink on Unix, copy on Windows)",
    "auto",
  )
  .option(
    "-H, --harness <list>",
    `Comma-separated harness list: ${HARNESS_HELP}; defaults to detected`,
  )
  .option(
    "-f, --force",
    "Overwrite existing non-matching targets (e.g., a populated directory)",
    false,
  )
  .option("-q, --quiet", "Suppress per-mirror progress output", false)
  .option("-g, --global", "Link global colony (~/.skdd/skills/) into harness global dirs")
  .option(
    "--per-skill",
    "Link each colony skill individually into each harness dir (zero-drift symlinks; never overwrites or deletes unmanaged skills). Same engine as 'skdd sync --apply'.",
    false,
  )
  .option("-n, --dry-run", "With --per-skill: print the plan without changing anything", false)
  .option(
    "--reclaim-shadows",
    "With --per-skill: replace stale real-dir copies of colony skills with links (each copy is moved to .skdd-forks/ first)",
    false,
  )
  .option(
    "--adopt",
    "Copy colony skills INTO each (possibly populated) harness dir instead of symlinking the whole dir — strictly additive: never overwrites or deletes anything in the target. A same-named skill that differs is left untouched (it may be a fork) and reported for manual resolution. Prefer --per-skill: copies drift, links don't.",
    false,
  )
  .action(
    async (opts: {
      mode: LinkMode;
      harness?: string;
      force: boolean;
      quiet: boolean;
      global: boolean;
      perSkill: boolean;
      dryRun: boolean;
      reclaimShadows: boolean;
      adopt: boolean;
    }) => {
      // --per-skill also accepts custom target ids from .skdd-sync.json; runSync validates those.
      const harnesses = opts.harness
        ? opts.perSkill
          ? opts.harness.split(",").map((s) => s.trim())
          : (parseHarnessList(opts.harness) as Harness[])
        : undefined;
      const code = await runLink({
        mode: opts.mode,
        harnesses: harnesses as Harness[] | undefined,
        force: opts.force,
        quiet: opts.quiet,
        global: opts.global,
        adopt: opts.adopt,
        perSkill: opts.perSkill,
        dryRun: opts.dryRun,
        reclaimShadows: opts.reclaimShadows,
      });
      process.exit(code);
    },
  );

program
  .command("sync")
  .description(
    "Per-skill, zero-drift sync of the colony into every harness dir. Prints the plan by default; --apply executes it. Never overwrites or deletes unmanaged skills.",
  )
  .option(
    "-g, --global",
    "Sync the global colony (~/.skdd/skills/) into harness global dirs",
    false,
  )
  .option(
    "-H, --harness <list>",
    `Comma-separated harness/custom target ids (${HARNESS_HELP}, or ids from .skdd-sync.json 'targets'); defaults to every detected dir`,
  )
  .option("-a, --apply", "Execute the plan (default is a dry run)", false)
  .option("-n, --dry-run", "Only print the plan (the default; overrides --apply)", false)
  .option(
    "--reclaim-shadows",
    "Replace real-dir copies / foreign links of colony skills with colony links — each copy is moved to .skdd-forks/ first",
    false,
  )
  .option(
    "--remote",
    "First 'git pull --rebase' the colony; registry conflicts are regenerated deterministically, anything else aborts cleanly",
    false,
  )
  .option("-v, --verbose", "List every skill, including unchanged links", false)
  .option("-j, --json", "Emit the plan (and results) as JSON", false)
  .action(
    async (opts: {
      global: boolean;
      harness?: string;
      apply: boolean;
      dryRun: boolean;
      reclaimShadows: boolean;
      remote: boolean;
      verbose: boolean;
      json: boolean;
    }) => {
      const code = await runSync({
        global: opts.global,
        harnesses: opts.harness ? opts.harness.split(",").map((s) => s.trim()) : undefined,
        apply: opts.apply && !opts.dryRun,
        reclaimShadows: opts.reclaimShadows,
        remote: opts.remote,
        verbose: opts.verbose,
        json: opts.json,
      });
      process.exit(code);
    },
  );

const registry = new Command("registry").description(
  "Maintain .skills-registry.md (deterministic, merge-conflict-free)",
);

registry
  .command("rebuild")
  .description(
    "Regenerate the registry from SKILL.md frontmatter, sorted by name; keeps Source / Last Used / Uses and the Archived section, and merges git conflict markers",
  )
  .option("-g, --global", "Rebuild the global colony's registry (~/.skdd/)", false)
  .option("--check", "Exit 1 if the registry is not already in deterministic form (CI)", false)
  .option("-n, --dry-run", "Show what would change without writing", false)
  .option("-j, --json", "Emit a machine-readable report", false)
  .action(async (opts: { global: boolean; check: boolean; dryRun: boolean; json: boolean }) => {
    const code = await runRegistryRebuild(opts);
    process.exit(code);
  });

program.addCommand(registry);

program
  .command("budget")
  .alias("audit")
  .description(
    "Token-budget & sprawl audit: description footprint per harness vs listing caps, near-duplicate triggers, missing 'Use when' clauses, model-era prose, and a trim/archive shortlist",
  )
  .option("-g, --global", "Audit the global colony (~/.skdd/) and harness global dirs", false)
  .option(
    "--cap <chars>",
    "Listing cap in characters; repeatable or comma-separated (default 16000,32000; '16k' works)",
    numberList,
  )
  .option(
    "--similarity <0-1>",
    "Near-duplicate threshold: TF-IDF cosine similarity of descriptions (default 0.2)",
    Number.parseFloat,
  )
  .option("--top <n>", "Shortlist length", (v) => Number.parseInt(v, 10), 15)
  .option("--strict", "Exit 1 when the colony listing exceeds the smallest cap", false)
  .option("-j, --json", "Emit a machine-readable report", false)
  .action(
    async (opts: {
      global: boolean;
      cap?: number[];
      similarity?: number;
      top: number;
      strict: boolean;
      json: boolean;
    }) => {
      const code = await runBudget({
        global: opts.global,
        caps: opts.cap,
        similarity: opts.similarity,
        top: opts.top,
        strict: opts.strict,
        json: opts.json,
      });
      process.exit(code);
    },
  );

program
  .command("list")
  .description("List skills in the current colony")
  .option("-f, --format <fmt>", "Output format: table|json", "table")
  .option("-g, --global", "List skills in the global colony (~/.skdd/)", false)
  .action(async (opts: { format: "table" | "json"; global: boolean }) => {
    const code = await runList({ format: opts.format, global: opts.global });
    process.exit(code);
  });

program
  .command("show")
  .description("Print a skill's full SKILL.md body")
  .argument("<name>", "Skill name (kebab-case)")
  .option(
    "-f, --format <fmt>",
    "Output format: raw (default) — only raw is implemented today",
    "raw",
  )
  .action(async (name: string, opts: { format: "raw" | "rendered" }) => {
    const code = await runShow(name, { format: opts.format });
    process.exit(code);
  });

program
  .command("doctor")
  .description(
    "Health check: canonical skills/, registry, mirror drift, instruction blocks, .colony.json",
  )
  .option("-j, --json", "Emit a machine-readable JSON report instead of the human layout", false)
  .option(
    "-g, --global",
    "Check the global colony (~/.skdd/) instead of the current project",
    false,
  )
  .option(
    "--fix",
    "Repair dead symlinks (repoint colony-named ones, remove the rest with a receipt) and regenerate the registry. Never touches real files or directories.",
    false,
  )
  .option("-n, --dry-run", "Show the --fix plan without changing anything", false)
  .action(async (opts: { json: boolean; global: boolean; fix: boolean; dryRun: boolean }) => {
    const code = await runDoctor({
      json: opts.json,
      global: opts.global,
      fix: opts.fix,
      dryRun: opts.dryRun,
    });
    process.exit(code);
  });

program
  .command("import")
  .description(
    "Scan an existing project for SKILL.md duplicates across harness mirrors; --apply consolidates into canonical skills/",
  )
  .argument("[target]", "Project root to scan (defaults to current directory)")
  .option("-j, --json", "Emit a machine-readable JSON report", false)
  .option(
    "--apply",
    "Consolidate duplicates/single-source skills into canonical skills/ and refresh mirrors via a safe non-forced 'skdd link'. Leftover unrecognized files block the link; review them and rerun 'skdd link [-g] --force' to replace the dir.",
    false,
  )
  .option(
    "--canonical <dir>",
    "Override the canonical skills directory (default: 'skills' or .colony.json's canonicalSkillsDir)",
  )
  .option("--skip-link", "Skip the post-consolidation 'skdd link' step (requires --apply)", false)
  .option(
    "-g, --global",
    "Import into the global colony (~/.skdd/), scanning harness global dirs",
    false,
  )
  .action(
    async (
      target: string | undefined,
      opts: {
        json: boolean;
        apply: boolean;
        canonical?: string;
        skipLink: boolean;
        global: boolean;
      },
    ) => {
      const code = await runImport(target, {
        json: opts.json,
        apply: opts.apply,
        canonical: opts.canonical,
        skipLink: opts.skipLink,
        global: opts.global,
      });
      process.exit(code);
    },
  );

program
  .command("add")
  .description(
    "Install skills from a Commons repo (drop or single skill) with validation + provenance",
  )
  .argument("<source>", "Commons source: owner/repo, a git URL (optional #ref), or a local path")
  .argument(
    "[selector]",
    "Drop id (e.g. 2026-07-frontier) or drop/skill (e.g. 2026-07-frontier/finish-the-loop); omit for an interactive pick",
  )
  .option("-g, --global", "Install into the global colony (~/.skdd/skills/)", false)
  .option(
    "--rename <new-name>",
    "Install a single skill under a different name (collision escape hatch)",
  )
  .option("-n, --dry-run", "Show what would be installed without writing files", false)
  .option("-j, --json", "Emit a machine-readable JSON report", false)
  .option("--non-interactive", "Fail instead of prompting when no selector is given", false)
  .action(
    async (
      source: string,
      selector: string | undefined,
      opts: {
        global: boolean;
        rename?: string;
        dryRun: boolean;
        json: boolean;
        nonInteractive: boolean;
      },
    ) => {
      const code = await runAdd(source, selector, {
        global: opts.global,
        rename: opts.rename,
        dryRun: opts.dryRun,
        json: opts.json,
        nonInteractive: opts.nonInteractive,
      });
      process.exit(code);
    },
  );

program
  .command("push")
  .description(
    "Push a skill (or a whole pack) upstream to a Commons repo as a PR — new skill or evolution",
  )
  .argument("<target>", "Skill name in the colony, or a pack id shared by several local skills")
  .option(
    "--to <repo>",
    "Target Commons: owner/repo (default: config `commons` key, or a local path for --dry-run)",
  )
  .option(
    "--drop <id>",
    "Existing drop a NEW skill should join (also updates drops.json in the PR)",
  )
  .option("-g, --global", "Look for the skill in the global colony (~/.skdd/skills/)", false)
  .option(
    "-n, --dry-run",
    "Print the would-be PR (branch, title, body) without network writes",
    false,
  )
  .action(
    async (
      target: string,
      opts: { to?: string; drop?: string; global: boolean; dryRun: boolean },
    ) => {
      const code = await runPush(target, {
        to: opts.to,
        drop: opts.drop,
        global: opts.global,
        dryRun: opts.dryRun,
      });
      process.exit(code);
    },
  );

program
  .command("drops")
  .description("List the drops a Commons repo offers (default: the configured commons)")
  .option("--from <source>", "Commons source: owner/repo, git URL, or local path")
  .option("-f, --format <fmt>", "Output format: table|json", "table")
  .action(async (opts: { from?: string; format: "table" | "json" }) => {
    const code = await runDrops({ from: opts.from, format: opts.format });
    process.exit(code);
  });

// ── mcp subcommand group ─────────────────────────────────────────────────────

const mcp = new Command("mcp").description(
  "Manage the canonical MCP server registry (~/.skdd/mcp.json)",
);

mcp
  .command("list")
  .description("List all MCP servers in the canonical registry")
  .option("-f, --format <fmt>", "Output format: table|json", "table")
  .action(async (opts: { format: "table" | "json" }) => {
    const code = await runMcpList({ format: opts.format });
    process.exit(code);
  });

mcp
  .command("add <name>")
  .description("Add or update an MCP server in the canonical registry")
  .option("-c, --command <cmd>", "Executable to run (stdio server)")
  .option(
    "--args <args>",
    "Arguments for the command. Tokens are split on whitespace; quote segments that contain spaces (single or double quotes), e.g. --args '-y @pkg \"/path/with spaces\"'",
  )
  .option(
    "--env <kv>",
    "KEY=VALUE environment variable (repeatable). Specify once per variable; values may contain = or , (e.g. --env API_KEY=${MY_KEY} --env PATH=/usr/local/bin:/usr/bin)",
    (v: string, acc: string[]) => [...acc, v],
    [] as string[],
  )
  .option("-u, --url <url>", "URL of the remote MCP server")
  .option("--type <type>", "Remote server type: http|sse", "http")
  .option(
    "--headers <kv>",
    "KEY=VALUE request header (repeatable, remote only). Specify once per header; values may contain commas and = signs (e.g. --headers 'Authorization=Bearer ${TOK}' --headers 'Accept=application/json, text/event-stream')",
    (v: string, acc: string[]) => [...acc, v],
    [] as string[],
  )
  .option(
    "--hosts <list>",
    "Comma-separated host IDs to target, e.g. claude-code,droid (default: all)",
  )
  .option("--disabled", "Mark the server as disabled", false)
  .option("-f, --force", "Overwrite existing server entry", false)
  .action(
    async (
      name: string,
      opts: {
        command?: string;
        args?: string;
        env: string[];
        url?: string;
        type?: string;
        headers: string[];
        hosts?: string;
        disabled: boolean;
        force: boolean;
      },
    ) => {
      const args = opts.args ? parseShellArgs(opts.args) : undefined;
      const env = opts.env.length > 0 ? parseKvPairs(opts.env) : undefined;
      const headers = opts.headers.length > 0 ? parseKvPairs(opts.headers) : undefined;
      const hosts = opts.hosts
        ? (opts.hosts.split(",").map((h) => h.trim()) as McpHostId[])
        : undefined;
      const code = await runMcpAdd(name, {
        command: opts.command,
        args,
        env,
        url: opts.url,
        type: opts.type as "http" | "sse" | undefined,
        headers,
        hosts,
        disabled: opts.disabled || undefined,
        force: opts.force,
      });
      process.exit(code);
    },
  );

mcp
  .command("remove <name>")
  .description("Remove an MCP server from the canonical registry")
  .option("-f, --force", "Exit 0 even when the server does not exist", false)
  .action(async (name: string, opts: { force: boolean }) => {
    const code = await runMcpRemove(name, { force: opts.force });
    process.exit(code);
  });
mcp
  .command("sync")
  .description("Sync the canonical MCP registry (~/.skdd/mcp.json) to all available host configs")
  .option("-n, --dry-run", "Print planned changes without writing any files", false)
  .action(async (opts: { dryRun: boolean }) => {
    const code = await runMcpSync({ dryRun: opts.dryRun });
    process.exit(code);
  });

program.addCommand(mcp);

// ── hub ───────────────────────────────────────────────────────────────────────

program
  .command("hub")
  .description("Open the skdd TUI dashboard (skills, mirrors, MCP matrix, doctor)")
  .action(async () => {
    const code = await runHub();
    process.exit(code);
  });

// ── main ─────────────────────────────────────────────────────────────────────

program.parseAsync(process.argv).catch((err) => {
  logger.error((err as Error).message);
  process.exit(1);
});
