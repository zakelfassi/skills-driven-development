import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ensureGlobalColony, skddHome } from "../lib/global.js";
import { type Harness, projectSkillsDir, resolveHarness } from "../lib/harness.js";
import { logger } from "../lib/logger.js";
import {
  EMPTY_REGISTRY_MD,
  renderCanonicalInstructionBlock,
  renderHarnessInstructionBlock,
  SKILLFORGE_STUB,
} from "../lib/templates.js";
import { runLink } from "./link.js";

export interface InitOptions {
  cwd?: string;
  harness?: Harness | "auto";
  force?: boolean;
  /**
   * When true (default), scaffold the canonical `skills/` directory and link harness
   * mirrors into it. When false, fall back to the flat per-harness layout for users who
   * explicitly don't want symlinks or the canonical source-of-truth.
   */
  canonical?: boolean;
  /**
   * When true, initialize the global colony at ~/.skdd/ instead of the project root.
   * Skips instruction file scaffolding (no project instruction file in global mode).
   */
  global?: boolean;
}

export async function runInit(opts: InitOptions = {}): Promise<number> {
  if (opts.global) {
    return runInitGlobal(opts);
  }

  const cwd = resolve(opts.cwd ?? process.cwd());
  const profile = resolveHarness(cwd, opts.harness);
  const harnessDir = projectSkillsDir(profile.id); // global-only harnesses throw: use -g
  const canonical = opts.canonical !== false; // default true

  logger.heading(`skdd init — ${profile.label}${canonical ? " (canonical)" : " (flat)"}`);
  logger.dim(`project: ${cwd}`);
  if (canonical) {
    logger.dim(`canonical: skills/`);
    logger.dim(`mirror:    ${harnessDir}`);
  } else {
    logger.dim(`skills dir: ${harnessDir}`);
  }
  logger.dim(`instruction file: ${profile.instructionFile}`);
  console.log("");

  const skillsDir = canonical ? "skills" : harnessDir;
  const skillforgeDir = join(cwd, skillsDir, "skillforge");
  const skillforgePath = join(skillforgeDir, "SKILL.md");

  // 1. Create skills directory and skillforge stub
  if (!existsSync(skillforgeDir)) {
    mkdirSync(skillforgeDir, { recursive: true });
    logger.success(`created ${skillsDir}/skillforge/`);
  } else {
    logger.dim(`exists: ${skillsDir}/skillforge/`);
  }
  if (!existsSync(skillforgePath) || opts.force) {
    writeFileSync(skillforgePath, SKILLFORGE_STUB);
    logger.success(
      `wrote ${skillsDir}/skillforge/SKILL.md (stub — replace with the full version when ready)`,
    );
  } else {
    logger.dim(`exists: ${skillsDir}/skillforge/SKILL.md (pass --force to overwrite)`);
  }

  // 2. Create empty registry
  const registryPath = join(cwd, ".skills-registry.md");
  if (!existsSync(registryPath)) {
    writeFileSync(registryPath, EMPTY_REGISTRY_MD);
    logger.success(`created .skills-registry.md`);
  } else {
    logger.dim(`exists: .skills-registry.md`);
  }

  // 3. Ensure instruction file has the skills block
  const instructionPath = join(cwd, profile.instructionFile);
  const block = canonical
    ? renderCanonicalInstructionBlock("skills", harnessDir, ".skills-registry.md", profile.label)
    : renderHarnessInstructionBlock(harnessDir, ".skills-registry.md");
  const instructionDir = dirname(instructionPath);
  if (!existsSync(instructionDir)) {
    mkdirSync(instructionDir, { recursive: true });
  }
  if (!existsSync(instructionPath)) {
    writeFileSync(instructionPath, `# Agent Instructions\n\n${block}`);
    logger.success(`created ${profile.instructionFile} with skills block`);
  } else {
    const existing = readFileSync(instructionPath, "utf8");
    if (existing.includes("## Skills") && existing.includes(".skills-registry.md")) {
      logger.dim(`exists: ${profile.instructionFile} (skills block already present)`);
    } else {
      appendFileSync(instructionPath, `\n\n${block}`);
      logger.success(`appended skills block to ${profile.instructionFile}`);
    }
  }

  // 4. If canonical, run `link` to materialize the harness mirror
  if (canonical) {
    console.log("");
    logger.heading("Linking harness mirror");
    const linkCode = await runLink({
      cwd,
      harnesses: [profile.id],
      mode: "auto",
      quiet: false,
    });
    if (linkCode !== 0) {
      logger.warn(
        "Link step returned non-zero. The canonical skills/ directory is ready, but the harness mirror may need attention. Re-run `skdd link` to retry.",
      );
    }
  }

  console.log("");
  logger.heading("Next steps");
  logger.info(`1. Pull the full skillforge instead of the stub:`);
  logger.dim(
    `   curl -fsSL https://raw.githubusercontent.com/zakelfassi/skills-driven-development/main/skillforge/SKILL.md -o ${skillsDir}/skillforge/SKILL.md`,
  );
  logger.info(`2. Open this project with ${profile.label} and ask: "What skills are available?"`);
  logger.info(`3. Forge your first skill: "Forge a skill for <your repeated task>."`);
  logger.info(`4. See docs/configuration.md for per-harness details.`);

  return 0;
}

async function runInitGlobal(opts: InitOptions): Promise<number> {
  const home = skddHome();

  logger.heading("skdd init --global");
  logger.dim(`global colony: ${home}`);
  console.log("");

  // 1. Ensure ~/.skdd/ structure exists (skills/, .skills-registry.md)
  ensureGlobalColony();
  logger.success(`global colony ready at ${home}`);

  // 2. Seed skillforge stub in global skills/
  const skillforgeDir = join(home, "skills", "skillforge");
  const skillforgePath = join(skillforgeDir, "SKILL.md");
  if (!existsSync(skillforgeDir)) {
    mkdirSync(skillforgeDir, { recursive: true });
    logger.success("created skills/skillforge/");
  } else {
    logger.dim("exists: skills/skillforge/");
  }
  if (!existsSync(skillforgePath) || opts.force) {
    writeFileSync(skillforgePath, SKILLFORGE_STUB);
    logger.success("wrote skills/skillforge/SKILL.md (stub)");
  } else {
    logger.dim("exists: skills/skillforge/SKILL.md (pass --force to overwrite)");
  }

  // 3. Run global link to materialize harness mirrors (no instruction file in global mode)
  // Forward an explicit --harness so `skdd init -g --harness droid` links the right harness
  // even when the harness global parent dir is absent (explicit overrides auto-detection).
  const explicitHarnesses =
    opts.harness && opts.harness !== "auto" ? ([opts.harness] as Harness[]) : undefined;
  console.log("");
  logger.heading("Linking global harness mirrors");
  const linkCode = await runLink({
    global: true,
    mode: "auto",
    quiet: false,
    harnesses: explicitHarnesses,
  });
  if (linkCode !== 0) {
    logger.warn(
      "Link step returned non-zero. The global skills/ directory is ready, but some harness mirrors may need attention. Re-run `skdd link -g` to retry.",
    );
  }

  console.log("");
  logger.heading("Next steps");
  logger.info("1. Pull the full skillforge instead of the stub:");
  logger.dim(
    `   curl -fsSL https://raw.githubusercontent.com/zakelfassi/skills-driven-development/main/skillforge/SKILL.md -o ${home}/skills/skillforge/SKILL.md`,
  );
  logger.info("2. Forge a global skill: skdd forge -g <name>");
  logger.info("3. Check global health: skdd doctor -g");
  logger.info("4. See docs/global-colony.md for per-harness global path details.");

  return 0;
}
