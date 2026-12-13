import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { confirm, input } from "@inquirer/prompts";
import { skddHome } from "../lib/global.js";
import { type Harness, projectSkillsDir, resolveHarness } from "../lib/harness.js";
import { logger } from "../lib/logger.js";
import { addRegistryEntry } from "../lib/registry.js";
import { NAME_MAX_LENGTH, NAME_REGEX } from "../lib/spec.js";
import { renderSkillSkeleton } from "../lib/templates.js";
import { runLink } from "./link.js";

export interface ForgeOptions {
  cwd?: string;
  fromDescription?: string;
  nonInteractive?: boolean;
  harness?: Harness | "auto";
  forgedBy?: string;
  /**
   * When true (default), write the skill to the canonical `skills/<name>/` and then
   * run `skdd link` to refresh the harness mirror. When false, write to the harness's
   * native skills directory (flat layout).
   */
  canonical?: boolean;
  /**
   * Skip the post-forge link step (useful in tests or CI pipelines that manage
   * mirrors out-of-band).
   */
  skipLink?: boolean;
  /**
   * When true, forge the skill into the global colony (~/.skdd/skills/) instead of
   * the project canonical dir, and run `skdd link --global` to refresh global mirrors.
   */
  global?: boolean;
}

export async function runForge(name: string, opts: ForgeOptions = {}): Promise<number> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const globalHome = opts.global ? skddHome() : null;
  const profile = resolveHarness(cwd, opts.harness);
  const canonical = opts.canonical !== false; // default true

  // Validate name
  const nameError = validateName(name);
  if (nameError) {
    logger.error(nameError);
    return 1;
  }

  // In global mode, skills go to ~/.skdd/skills/<name>/
  const registryRoot = globalHome ?? cwd;
  const skillsRoot = globalHome
    ? join(globalHome, "skills")
    : canonical
      ? "skills"
      : projectSkillsDir(profile.id);
  const skillDir = globalHome ? join(skillsRoot, name) : join(cwd, skillsRoot, name);
  const skillPath = join(skillDir, "SKILL.md");

  if (existsSync(skillPath)) {
    logger.error(`Skill already exists: ${skillsRoot}/${name}/SKILL.md`);
    logger.dim(`Use \`skdd forge\` with a different name, or edit the file directly.`);
    return 1;
  }

  let description = opts.fromDescription ?? "";
  if (!description) {
    if (opts.nonInteractive) {
      logger.error(`--non-interactive requires --from-description="..."`);
      return 1;
    }
    description = await input({
      message: `Description (1-1024 chars, include trigger language like "Use when ..."):`,
      validate: (value) => {
        if (!value || value.length === 0) return "Description is required";
        if (value.length > 1024) return "Description must be ≤1024 characters";
        if (!/use when|when asked|triggers?/i.test(value))
          return 'Include trigger language, e.g., "Use when …"';
        return true;
      },
    });
  }

  const forgedBy = opts.forgedBy ?? "skdd-cli";
  const forgedFrom = new Date().toISOString().slice(0, 10);
  let forgedReason = "";
  if (!opts.nonInteractive) {
    forgedReason = await input({
      message: "Why are you forging this skill? (one sentence, optional)",
      default: "",
    });
  }

  const body = renderSkillSkeleton({
    name,
    description,
    forgedBy,
    forgedFrom,
    forgedReason: forgedReason || undefined,
  });
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(skillPath, body);
  logger.success(`forged ${skillsRoot}/${name}/SKILL.md`);

  // Register in the registry (global or project)
  try {
    addRegistryEntry(registryRoot, {
      name,
      source: "local",
      path: `${skillsRoot}/${name}/SKILL.md`,
      lastUsed: forgedFrom,
      uses: 0,
      description,
      status: "active",
    });
    logger.success(`registered ${name} in .skills-registry.md`);
  } catch (err) {
    logger.warn(`skill written but registry update failed: ${(err as Error).message}`);
  }

  // Refresh harness mirrors so the new skill is visible through the conventional path.
  if (!opts.skipLink) {
    if (opts.global) {
      const explicitHarnesses =
        opts.harness && opts.harness !== "auto" ? ([opts.harness] as Harness[]) : undefined;
      const linkCode = await runLink({
        global: true,
        mode: "auto",
        quiet: true,
        harnesses: explicitHarnesses,
      });
      if (linkCode === 0) {
        logger.dim("refreshed global harness mirrors");
      } else {
        logger.warn(
          "skill written but global mirror refresh returned non-zero. Run `skdd link -g` to retry.",
        );
      }
    } else if (canonical) {
      const linkCode = await runLink({
        cwd,
        harnesses: [profile.id],
        mode: "auto",
        quiet: true,
      });
      if (linkCode === 0) {
        logger.dim(`refreshed ${profile.skillsDir ?? profile.id} mirror`);
      } else {
        logger.warn(
          `skill written but mirror refresh returned non-zero. Run \`skdd link\` to retry.`,
        );
      }
    }
  }

  if (!opts.nonInteractive) {
    const openNext = await confirm({
      message: `Fill in Inputs/Steps/Conventions/Edge Cases now?`,
      default: true,
    });
    if (openNext) {
      logger.info(`Open ${skillPath} in your editor.`);
    }
  }

  return 0;
}

function validateName(name: string): string | null {
  if (!name) return "Skill name is required";
  if (name.length > NAME_MAX_LENGTH) return `Name must be ≤${NAME_MAX_LENGTH} characters`;
  if (!NAME_REGEX.test(name)) return `Name must be lowercase kebab-case (${NAME_REGEX})`;
  return null;
}
