import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runBudget } from "../src/commands/budget.js";
import {
  buildShortlist,
  DEFAULT_SIMILARITY,
  type DuplicatePair,
  estimateTokens,
  listedChars,
  measureSkill,
  nearDuplicates,
  type SkillFootprint,
  sharedTriggers,
} from "../src/lib/budget.js";
import { SKDD_HOME_ENV } from "../src/lib/global.js";
import type { RegistryEntry } from "../src/lib/registry.js";

const runUnix = platform() === "win32" ? it.skip : it;

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "skdd-budget-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function writeSkill(parent: string, dir: string, content: string): string {
  const p = join(parent, dir);
  mkdirSync(p, { recursive: true });
  writeFileSync(join(p, "SKILL.md"), content);
  return p;
}

function skillMd(name: string, description: string, body = "# Body\n", extra = ""): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${extra}---\n\n${body}`;
}

/** 1-based line number of the first line of `content` equal to `line` (after trim). */
function lineOf(content: string, line: string): number {
  const i = content.split("\n").findIndex((l) => l.trim() === line);
  if (i < 0) throw new Error(`line not found: ${line}`);
  return i + 1;
}

function fp(over: Partial<SkillFootprint> & { name: string }): SkillFootprint {
  const description = over.description ?? `Does ${over.name}. Use when needed.`;
  return {
    dir: `/x/${over.name}`,
    description,
    chars: [...over.name].length + [...description].length,
    hidden: false,
    hasTrigger: true,
    modelEra: [],
    ...over,
  };
}

describe("measureSkill", () => {
  it("counts code points of name + whitespace-collapsed description", () => {
    // "🚀" is 2 UTF-16 units but 1 code point; "é" is 1 either way.
    const desc = "Launch   café\n  rockets 🚀 fast. Use when launching.";
    const dir = writeSkill(tmp, "launch", skillMd("launch", desc));
    const f = measureSkill(dir, "fallback")!;
    expect(f.name).toBe("launch");
    expect(f.description).toBe("Launch café rockets 🚀 fast. Use when launching.");
    const expected = [..."launch"].length + [...f.description].length;
    expect(f.chars).toBe(expected);
    expect(f.chars).toBe("launch".length + f.description.length - 1);
  });

  it("falls back to the directory name when frontmatter has no name", () => {
    const dir = writeSkill(tmp, "nameless", "---\ndescription: Use when testing.\n---\n\n# x\n");
    const f = measureSkill(dir, "nameless")!;
    expect(f.name).toBe("nameless");
    expect(f.chars).toBe("nameless".length + "Use when testing.".length);
  });

  it("returns null without a SKILL.md", () => {
    mkdirSync(join(tmp, "empty"));
    expect(measureSkill(join(tmp, "empty"), "empty")).toBeNull();
  });

  it("marks disable-model-invocation skills hidden and listedChars excludes them", () => {
    const shown = measureSkill(
      writeSkill(tmp, "shown", skillMd("shown", "Visible. Use when visible.")),
      "shown",
    )!;
    const hidden = measureSkill(
      writeSkill(
        tmp,
        "hidden",
        skillMd(
          "hidden",
          "Invisible. Use when invisible.",
          "# x\n",
          "disable-model-invocation: true\n",
        ),
      ),
      "hidden",
    )!;
    expect(shown.hidden).toBe(false);
    expect(hidden.hidden).toBe(true);
    expect(hidden.chars).toBeGreaterThan(0);
    expect(listedChars([shown, hidden])).toBe(shown.chars);
  });

  it.each([
    ["Format reports. Use when a report is due.", true],
    ["Format reports. USE WHEN: a report is due.", true],
    ["Format reports. Triggers on report, summary.", true],
    ["Formats JSON files with two-space indentation and sorted keys.", false],
  ])("hasTrigger(%j) = %s", (desc, expected) => {
    const dir = writeSkill(tmp, "t", skillMd("t", desc));
    expect(measureSkill(dir, "t")!.hasTrigger).toBe(expected);
  });

  it("reports model-era rules with file line numbers (frontmatter counted)", () => {
    const body = [
      "# Prose",
      "",
      "Always delegate to subagents for research.",
      "You have 50k tokens remaining.",
      "Do not think about edge cases.",
      "- Answer immediately",
      "Write no more than 12 words per sentence.",
      "",
    ].join("\n");
    const content = skillMd("era", "Era prose. Use when testing.", body);
    const dir = writeSkill(tmp, "era", content);
    const f = measureSkill(dir, "era")!;
    const hits = f.modelEra.map((m) => [m.rule.split(" ")[0], m.line]);
    expect(hits).toEqual([
      ["R1", lineOf(content, "Always delegate to subagents for research.")],
      ["R2", lineOf(content, "You have 50k tokens remaining.")],
      ["R5", lineOf(content, "Do not think about edge cases.")],
      ["R5", lineOf(content, "- Answer immediately")],
      ["R6", lineOf(content, "Write no more than 12 words per sentence.")],
    ]);
    // Frontmatter is 4 lines + blank line → the first body line is file line 6.
    expect(lineOf(content, "# Prose")).toBe(6);
    expect(f.modelEra[0]!.text).toBe("Always delegate to subagents for research.");
  });

  it("does not flag benign prose that merely contains the trigger words", () => {
    const body = [
      "# Benign",
      "",
      "Record the answer immediately before moving on.",
      "record the answer immediately before moving on",
      "Repeat without thinking twice is a bad habit; repeat without thinking.",
      "Thinking about tokens is fine.",
      "",
    ].join("\n");
    const dir = writeSkill(tmp, "benign", skillMd("benign", "Benign. Use when testing.", body));
    expect(measureSkill(dir, "benign")!.modelEra).toEqual([]);
  });
});

describe("estimateTokens", () => {
  it("is ceil(chars / 4)", () => {
    expect(estimateTokens(0)).toBe(0);
    expect(estimateTokens(1)).toBe(1);
    expect(estimateTokens(4)).toBe(1);
    expect(estimateTokens(5)).toBe(2);
    expect(estimateTokens(16_001)).toBe(4001);
  });
});

describe("nearDuplicates", () => {
  const distinct: Array<[string, string]> = [
    [
      "bake-bread",
      "Knead sourdough loaves, proof overnight, and bake crusty bread in a dutch oven.",
    ],
    ["tune-guitar", "Tune six-string guitars by ear using harmonics and fret references."],
    [
      "water-plants",
      "Water houseplants according to soil moisture, sunlight, and seasonal humidity.",
    ],
    ["file-taxes", "Prepare quarterly estimated payments and annual returns for freelancers."],
    ["plan-trip", "Book flights, hotels, and itineraries for multi-city vacations abroad."],
    ["fix-bike", "Adjust derailleurs, true wheels, and replace brake pads on bicycles."],
    ["brew-coffee", "Grind beans, weigh doses, and pour espresso shots with crema."],
    ["train-dog", "Teach puppies sit, stay, and recall with clicker rewards."],
  ];
  const twins: Array<[string, string]> = [
    [
      "zellige-grout",
      "Restore zellige mosaic grout around cracked tesselation tiles, regrouting the zellige panel.",
    ],
    [
      "zellige-repair",
      "Repair a zellige mosaic panel: regrouting cracked tesselation tiles and grout seams.",
    ],
  ];
  const corpus = [...distinct, ...twins].map(([name, description]) => fp({ name, description }));

  it("finds the pair sharing rare vocabulary and nothing else at the default threshold", () => {
    const pairs = nearDuplicates(corpus);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.a).toBe("zellige-grout");
    expect(pairs[0]!.b).toBe("zellige-repair");
    expect(pairs[0]!.similarity).toBeGreaterThanOrEqual(DEFAULT_SIMILARITY);
    expect(pairs[0]!.similarity).toBeLessThanOrEqual(1 + 1e-9);
  });

  it("respects the threshold parameter", () => {
    const [pair] = nearDuplicates(corpus);
    expect(nearDuplicates(corpus, pair!.similarity + 1e-6)).toEqual([]);
    expect(nearDuplicates(corpus, pair!.similarity - 1e-6)).toHaveLength(1);
  });

  it("sorts pairs by similarity, highest first", () => {
    const withPartial = [
      ...corpus,
      fp({
        name: "zellige-photo",
        description: "Photograph a zellige panel for a catalogue with daylight lamps.",
      }),
    ];
    const pairs = nearDuplicates(withPartial, 0.01);
    expect(pairs.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < pairs.length; i++) {
      expect(pairs[i - 1]!.similarity).toBeGreaterThanOrEqual(pairs[i]!.similarity);
    }
    expect([pairs[0]!.a, pairs[0]!.b]).toEqual(["zellige-grout", "zellige-repair"]);
  });

  it("skips skills whose description has no content words", () => {
    const pairs = nearDuplicates(
      [fp({ name: "a", description: "" }), fp({ name: "b", description: "" })],
      0,
    );
    expect(pairs).toEqual([]);
  });
});

describe("sharedTriggers", () => {
  it("reports a quoted phrase claimed by two skills, case-insensitive, straight or curly quotes", () => {
    const skills = [
      fp({ name: "zeta", description: 'Use when someone says "Review the Work" after a batch.' }),
      fp({ name: "alpha", description: "Triggers on “review the work” and “ship it now”." }),
      fp({ name: "mid", description: 'Use when someone says "ship it later".' }),
    ];
    expect(sharedTriggers(skills)).toEqual([
      { phrase: "review the work", skills: ["alpha", "zeta"] },
    ]);
  });

  it("does not report a phrase claimed twice by the same skill", () => {
    const skills = [fp({ name: "solo", description: 'Use on "deploy now" or "Deploy Now".' })];
    expect(sharedTriggers(skills)).toEqual([]);
  });
});

describe("buildShortlist", () => {
  const now = new Date("2026-12-12T00:00:00Z");

  it("adds a trim item for descriptions over 400 chars with savings = len - 300", () => {
    const long = `${"x".repeat(440)} Use when testing.`;
    const items = buildShortlist([fp({ name: "long", description: long })], [], [], now);
    const trim = items.filter((i) => i.action === "trim");
    expect(trim).toEqual([expect.objectContaining({ skill: "long", savings: long.length - 300 })]);
    const short = `${"x".repeat(380)} Use when.`;
    expect(short.length).toBeLessThanOrEqual(400);
    expect(
      buildShortlist([fp({ name: "short", description: short })], [], [], now).filter(
        (i) => i.action === "trim",
      ),
    ).toEqual([]);
  });

  it("emits one merge item per duplicate pair, saving the smaller listing", () => {
    const a = fp({ name: "a", description: "Short one. Use when." });
    const b = fp({ name: "b", description: "A noticeably longer description here. Use when." });
    const dups: DuplicatePair[] = [
      { a: "a", b: "b", similarity: 0.5 },
      { a: "b", b: "a", similarity: 0.5 },
    ];
    const merges = buildShortlist([a, b], dups, [], now).filter((i) => i.action === "merge");
    expect(merges).toEqual([
      expect.objectContaining({ skill: "a + b", savings: Math.min(a.chars, b.chars) }),
    ]);
  });

  it("archives only with registry evidence: lastUsed ≥180 days and uses ≤1", () => {
    const names = ["exact180", "day179", "old-many", "never-dated", "old-zero", "hidden-old"];
    const skills = names.map((name) => fp({ name, hidden: name === "hidden-old" }));
    const registry: RegistryEntry[] = [
      { name: "exact180", source: "local", description: "", lastUsed: "2026-06-15", uses: 1 },
      { name: "day179", source: "local", description: "", lastUsed: "2026-06-16", uses: 0 },
      { name: "old-many", source: "local", description: "", lastUsed: "2025-01-01", uses: 2 },
      { name: "never-dated", source: "local", description: "", uses: 0 },
      { name: "old-zero", source: "local", description: "", lastUsed: "2025-01-01" },
      { name: "hidden-old", source: "local", description: "", lastUsed: "2025-01-01", uses: 0 },
      { name: "not-in-colony", source: "local", description: "", lastUsed: "2025-01-01", uses: 0 },
    ];
    const archived = buildShortlist(skills, [], registry, now)
      .filter((i) => i.action === "archive")
      .map((i) => [i.skill, i.savings]);
    expect(archived.sort()).toEqual([
      ["exact180", skills[0]!.chars],
      ["old-zero", skills[4]!.chars],
    ]);
  });

  it("never shortlists hidden skills", () => {
    const hidden = fp({
      name: "hidden",
      hidden: true,
      hasTrigger: false,
      description: "y".repeat(600),
      modelEra: [{ rule: "R1 standing delegation", line: 7, text: "Always delegate" }],
    });
    expect(buildShortlist([hidden], [], [], now)).toEqual([]);
  });

  it("sorts items by savings descending", () => {
    const skills = [
      fp({ name: "mid", description: `${"m".repeat(500)} Use when.` }),
      fp({ name: "big", description: `${"b".repeat(900)} Use when.` }),
      fp({ name: "small", description: `${"s".repeat(420)} Use when.` }),
      fp({ name: "untriggered", hasTrigger: false, description: "Plain." }),
    ];
    const items = buildShortlist(skills, [], [], now);
    expect(items.map((i) => i.skill)).toEqual(["big", "mid", "small", "untriggered"]);
    for (let i = 1; i < items.length; i++) {
      expect(items[i - 1]!.savings).toBeGreaterThanOrEqual(items[i]!.savings);
    }
  });
});

describe("runBudget --global --json", () => {
  let colony: string;
  let home: string;
  let prevSkddHome: string | undefined;
  let prevHome: string | undefined;
  let logs: string[];
  let orig: { log: typeof console.log; warn: typeof console.warn; error: typeof console.error };

  beforeEach(() => {
    colony = join(tmp, "colony");
    home = join(tmp, "home");
    mkdirSync(join(colony, "skills"), { recursive: true });
    mkdirSync(home, { recursive: true });
    prevSkddHome = process.env[SKDD_HOME_ENV];
    prevHome = process.env.HOME;
    process.env[SKDD_HOME_ENV] = colony;
    process.env.HOME = home;
    writeSkill(
      join(colony, "skills"),
      "alpha",
      skillMd("alpha", "Alpha does alpha things. Use when alpha is needed."),
    );
    writeSkill(
      join(colony, "skills"),
      "beta",
      skillMd("beta", "Beta is manual only.", "# b\n", "disable-model-invocation: true\n"),
    );
    logs = [];
    orig = { log: console.log, warn: console.warn, error: console.error };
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
    if (prevSkddHome === undefined) delete process.env[SKDD_HOME_ENV];
    else process.env[SKDD_HOME_ENV] = prevSkddHome;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  });

  interface TargetRow {
    id: string;
    state: string;
    skills: number;
    chars: number;
    tokens: number;
  }
  interface BudgetReport {
    caps: number[];
    colony: { skills: number; listed: number; hidden: number; chars: number; tokens: number };
    targets: TargetRow[];
  }

  function report(): BudgetReport {
    const json = logs.find((l) => l.trimStart().startsWith("{"));
    expect(json).toBeDefined();
    return JSON.parse(json!) as BudgetReport;
  }

  const alphaChars = "alpha".length + "Alpha does alpha things. Use when alpha is needed.".length;
  const extraDesc = "Extra unmanaged codex-only skill. Use when codex needs it.";
  const extraChars = "extra".length + extraDesc.length;

  runUnix("reports colony totals and what each harness dir actually loads", async () => {
    // ~/.codex/skills: per-skill link to the colony + an unmanaged skill of its own.
    const codexSkills = join(home, ".codex", "skills");
    mkdirSync(codexSkills, { recursive: true });
    symlinkSync(join(colony, "skills", "alpha"), join(codexSkills, "alpha"));
    writeSkill(codexSkills, "extra", skillMd("extra", extraDesc));
    // ~/.claude/skills: whole-dir symlink mirror of the colony.
    mkdirSync(join(home, ".claude"), { recursive: true });
    symlinkSync(join(colony, "skills"), join(home, ".claude", "skills"));

    const code = await runBudget({ global: true, json: true });
    expect(code).toBe(0);
    const r = report();
    expect(r.caps).toEqual([16000, 32000]);
    expect(r.colony).toEqual({
      skills: 2,
      listed: 1,
      hidden: 1,
      chars: alphaChars,
      tokens: Math.ceil(alphaChars / 4),
    });
    const byId = Object.fromEntries(r.targets.map((t) => [t.id, t]));
    expect(Object.keys(byId).sort()).toEqual(["claude", "codex"]);
    expect(byId.claude.state).toBe("mirror");
    expect(byId.claude.chars).toBe(r.colony.chars);
    expect(byId.claude.skills).toBe(1);
    expect(byId.codex.chars).toBe(alphaChars + extraChars);
    expect(byId.codex.chars).toBeGreaterThan(r.colony.chars);
    expect(byId.codex.skills).toBe(2);
    expect(byId.codex.tokens).toBe(Math.ceil((alphaChars + extraChars) / 4));
  });

  runUnix("sorts custom caps ascending", async () => {
    expect(await runBudget({ global: true, json: true, caps: [32000, 8000, 20000] })).toBe(0);
    expect(report().caps).toEqual([8000, 20000, 32000]);
  });

  runUnix("--strict exits 1 only when the colony exceeds the smallest cap", async () => {
    expect(await runBudget({ global: true, json: true, strict: true })).toBe(0);
    expect(await runBudget({ global: true, json: true, strict: true, caps: [alphaChars] })).toBe(0);
    expect(
      await runBudget({ global: true, json: true, strict: true, caps: [100000, alphaChars - 1] }),
    ).toBe(1);
    expect(await runBudget({ global: true, json: true, caps: [alphaChars - 1] })).toBe(0);
  });
});
