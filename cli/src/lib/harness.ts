import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export type Harness =
  | "claude"
  | "codex"
  | "cursor"
  | "copilot"
  | "gemini"
  | "antigravity"
  | "opencode"
  | "goose"
  | "amp"
  | "droid"
  | "omp"
  | "openclaw"
  | "hermes"
  | "agents";

export interface HarnessProfile {
  id: Harness;
  label: string;
  /**
   * Project-scope skills dir, relative to the project root. `null` for
   * global-only harnesses (OpenClaw, Hermes) that have no per-project dir.
   */
  skillsDir: string | null;
  globalSkillsDir: string; // tilde-relative; resolved by lib/global.ts::globalSkillsDir()
  instructionFile: string; // relative to project root
  instructionHint: string; // what to tell users to add
}

export const HARNESSES: Record<Harness, HarnessProfile> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    skillsDir: ".claude/skills",
    globalSkillsDir: "~/.claude/skills",
    instructionFile: "CLAUDE.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  codex: {
    id: "codex",
    label: "OpenAI Codex",
    skillsDir: ".codex/skills",
    globalSkillsDir: "~/.codex/skills",
    instructionFile: "AGENTS.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  cursor: {
    id: "cursor",
    label: "Cursor",
    skillsDir: ".cursor/skills",
    globalSkillsDir: "~/.cursor/skills",
    instructionFile: ".cursor/rules/skills.mdc",
    instructionHint: "Add a rules file with alwaysApply: true",
  },
  copilot: {
    id: "copilot",
    label: "GitHub Copilot",
    skillsDir: ".github/skills",
    globalSkillsDir: "~/.copilot/skills",
    instructionFile: ".github/copilot-instructions.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  gemini: {
    id: "gemini",
    label: "Gemini CLI",
    skillsDir: ".gemini/skills",
    globalSkillsDir: "~/.gemini/skills",
    instructionFile: "AGENTS.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  opencode: {
    id: "opencode",
    label: "OpenCode",
    skillsDir: ".opencode/skills",
    globalSkillsDir: "~/.config/opencode/skills",
    instructionFile: "AGENTS.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  goose: {
    id: "goose",
    label: "Goose",
    skillsDir: ".goose/skills",
    globalSkillsDir: "~/.agents/skills",
    instructionFile: "AGENTS.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  amp: {
    id: "amp",
    label: "Amp",
    skillsDir: ".amp/skills",
    globalSkillsDir: "~/.config/agents/skills",
    instructionFile: "AGENTS.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  droid: {
    id: "droid",
    label: "Factory Droid",
    skillsDir: ".factory/skills",
    globalSkillsDir: "~/.factory/skills",
    instructionFile: "AGENTS.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  antigravity: {
    id: "antigravity",
    label: "Google Antigravity",
    skillsDir: ".agent/skills",
    globalSkillsDir: "~/.gemini/antigravity/skills",
    instructionFile: "AGENTS.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  omp: {
    id: "omp",
    label: "Oh My Pi (omp)",
    skillsDir: ".omp/skills",
    globalSkillsDir: "~/.omp/agent/skills",
    instructionFile: "AGENTS.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  openclaw: {
    id: "openclaw",
    label: "OpenClaw",
    skillsDir: null,
    globalSkillsDir: "~/.openclaw/skills",
    instructionFile: "AGENTS.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  hermes: {
    id: "hermes",
    label: "Hermes Agent",
    skillsDir: null,
    globalSkillsDir: "~/.hermes/skills",
    instructionFile: "AGENTS.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
  agents: {
    id: "agents",
    label: ".agents (shared)",
    skillsDir: ".agents/skills",
    globalSkillsDir: "~/.agents/skills",
    instructionFile: "AGENTS.md",
    instructionHint: "Add a `## Skills` section pointing at `.skills-registry.md`",
  },
};

export const HARNESS_IDS = Object.keys(HARNESSES) as Harness[];

/** Alternate names users type for a harness (`--harness factory` → droid). */
export const HARNESS_ALIASES: Record<string, Harness> = {
  "claude-code": "claude",
  factory: "droid",
  agy: "antigravity",
  "oh-my-pi": "omp",
  pi: "omp",
  "gemini-cli": "gemini",
  "github-copilot": "copilot",
};

/** Resolve a user-typed harness name (id or alias, case-insensitive). */
export function normalizeHarness(name: string): Harness | null {
  const key = name.trim().toLowerCase();
  if ((HARNESS_IDS as string[]).includes(key)) return key as Harness;
  return HARNESS_ALIASES[key] ?? null;
}

/**
 * Parse a comma-separated `--harness` list into harness ids. Unknown names
 * throw with the full list of valid ids, instead of crashing later on an
 * undefined profile. `extra` admits custom target ids from `.skdd-sync.json`.
 */
export function parseHarnessList(input: string, extra: string[] = []): string[] {
  const out: string[] = [];
  for (const raw of input.split(",")) {
    const name = raw.trim();
    if (!name) continue;
    const id = normalizeHarness(name) ?? (extra.includes(name) ? name : null);
    if (!id) {
      const valid = [...HARNESS_IDS, ...extra].join(", ");
      throw new Error(`Unknown harness '${name}'. Valid: ${valid}`);
    }
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** Harness ids with a project-scope skills dir (excludes global-only harnesses). */
export function projectHarnessIds(): Harness[] {
  return HARNESS_IDS.filter((h) => HARNESSES[h].skillsDir !== null);
}

/** Project-scope skills dir for a harness; throws for global-only harnesses. */
export function projectSkillsDir(harness: Harness): string {
  const dir = HARNESSES[harness].skillsDir;
  if (dir === null) {
    throw new Error(
      `${HARNESSES[harness].label} has no project-scope skills dir — it is global-only. Use --global (-g).`,
    );
  }
  return dir;
}

const HARNESS_MARKERS: Array<[Harness, string[]]> = [
  ["claude", [".claude/skills", "CLAUDE.md", ".claude"]],
  ["cursor", [".cursor/skills", ".cursor/rules", ".cursor"]],
  ["copilot", [".github/copilot-instructions.md", ".github/skills"]],
  ["codex", [".codex/skills", ".codex"]],
  ["gemini", [".gemini/skills", ".gemini"]],
  ["opencode", [".opencode/skills", ".opencode"]],
  ["goose", [".goose/skills", ".goose"]],
  ["amp", [".amp/skills", ".amp"]],
  ["droid", [".factory/skills", ".factory"]],
  // v2 harnesses go last so single-harness detection order for existing projects is unchanged.
  ["omp", [".omp/skills"]],
  ["antigravity", [".agent/skills"]],
  ["agents", [".agents/skills"]],
];

export function detectHarness(cwd: string): Harness | null {
  const root = resolve(cwd);
  for (const [harness, markers] of HARNESS_MARKERS) {
    if (markers.some((marker) => existsSync(join(root, marker)))) {
      return harness;
    }
  }
  return null;
}

/**
 * Return every harness whose marker files/dirs exist in the project.
 * Used by `skdd link` to mirror the canonical `skills/` directory into
 * each harness-expected location at once.
 */
export function detectAllHarnesses(cwd: string): Harness[] {
  const root = resolve(cwd);
  const found: Harness[] = [];
  for (const [harness, markers] of HARNESS_MARKERS) {
    if (markers.some((marker) => existsSync(join(root, marker)))) {
      found.push(harness);
    }
  }
  return found;
}

export function resolveHarness(
  cwd: string,
  explicit: Harness | "auto" | undefined,
): HarnessProfile {
  if (explicit && explicit !== "auto") {
    const profile = HARNESSES[explicit];
    if (!profile)
      throw new Error(`Unknown harness '${explicit}'. Valid: ${HARNESS_IDS.join(", ")}`);
    return profile;
  }
  const detected = detectHarness(cwd);
  if (detected) return HARNESSES[detected];
  // Default to Claude Code if nothing detected
  return HARNESSES.claude;
}
