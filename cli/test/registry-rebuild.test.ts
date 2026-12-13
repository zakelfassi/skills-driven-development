import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runRegistryRebuild } from "../src/commands/registry.js";
import {
  parseJsonRegistry,
  parseMarkdownRegistry,
  type Registry,
  writeMarkdownRegistry,
} from "../src/lib/registry.js";
import {
  mergeRegistries,
  planRegistryRebuild,
  REBUILD_NOTE,
  splitConflict,
  writeRegistryRebuild,
} from "../src/lib/registry-rebuild.js";

const runUnix = platform() === "win32" ? it.skip : it;

const GIT_ENV_KEYS = [
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

let root: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];
let origLog: typeof console.log;
let origWarn: typeof console.warn;
let origError: typeof console.error;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "skdd-regrebuild-"));
  savedEnv = Object.fromEntries(GIT_ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_AUTHOR_NAME = "t";
  process.env.GIT_AUTHOR_EMAIL = "t@t";
  process.env.GIT_COMMITTER_NAME = "t";
  process.env.GIT_COMMITTER_EMAIL = "t@t";
  logs = [];
  origLog = console.log;
  origWarn = console.warn;
  origError = console.error;
  const push = (...args: unknown[]) => {
    logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  console.log = push as typeof console.log;
  console.warn = push as typeof console.warn;
  console.error = push as typeof console.error;
});

afterEach(() => {
  console.log = origLog;
  console.warn = origWarn;
  console.error = origError;
  for (const k of GIT_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(root, { recursive: true, force: true });
});

function skill(
  name: string,
  description: string,
  opts: { dir?: string; meta?: Record<string, string>; folder?: string } = {},
): void {
  const dir = join(root, opts.dir ?? "skills", opts.folder ?? name);
  mkdirSync(dir, { recursive: true });
  const meta = opts.meta
    ? `metadata:\n${Object.entries(opts.meta)
        .map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`)
        .join("\n")}\n`
    : "";
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${meta}---\n\n# ${name}\n`,
  );
}

function writeRegistry(text: string): void {
  writeFileSync(join(root, ".skills-registry.md"), text);
}

function readRegistry(): string {
  return readFileSync(join(root, ".skills-registry.md"), "utf8");
}

function row(name: string, source: string, lastUsed: string, uses: number, desc: string): string {
  return `| ${name} | ${source} | ${lastUsed} | ${uses} | ${desc} |`;
}

function registryText(rows: string[], archivedRows: string[] = []): string {
  const lines = [
    "# Skills Registry",
    "",
    "> hand-written",
    "",
    "## Available Skills",
    "",
    "| Skill | Source | Last Used | Uses | Description |",
    "|-------|--------|-----------|------|-------------|",
    ...rows,
  ];
  if (archivedRows.length > 0) {
    lines.push(
      "",
      "## Archived",
      "",
      "| Skill | Archived | Reason |",
      "|-------|----------|--------|",
      ...archivedRows,
    );
  }
  return `${lines.join("\n")}\n`;
}

function g(cwd: string, args: string[]) {
  const r = spawnSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "init.defaultBranch=main",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8", env: process.env },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function names(r: Registry, which: "skills" | "archived" = "skills"): string[] {
  return r[which].map((e) => e.name);
}

describe("planRegistryRebuild — ordering & determinism", () => {
  it("sorts rows by code point regardless of on-disk or hand-edited order", () => {
    for (const n of ["zeta", "alpha2", "alpha-2", "alpha", "Zulu"]) skill(n, `${n} skill.`);
    writeRegistry(
      registryText([
        row("zeta", "local", "", 1, "zeta skill."),
        row("alpha2", "local", "", 2, "alpha2 skill."),
        row("alpha", "local", "", 3, "alpha skill."),
      ]),
    );
    const plan = planRegistryRebuild(root);
    // Code point: "Z" < "a", "-" < "2" — localeCompare would put Zulu last.
    expect(names(plan.registry)).toEqual(["Zulu", "alpha", "alpha-2", "alpha2", "zeta"]);
    const rendered = parseMarkdownRegistry(plan.markdown);
    expect(names(rendered)).toEqual(["Zulu", "alpha", "alpha-2", "alpha2", "zeta"]);
  });

  it("produces byte-identical output across runs and shuffled existing registries", () => {
    for (const n of ["zeta", "alpha", "alpha-2", "alpha2", "mid"]) skill(n, `${n} skill.`);
    const rows = [
      row("zeta", "local", "2026-01-02", 4, "stale"),
      row("alpha", "forked:x", "2026-02-03", 9, "old"),
      row("alpha-2", "local", "", 0, "x"),
      row("alpha2", "local", "2025-12-12", 2, "y"),
      row("mid", "bundled", "", 1, "z"),
    ];
    const orders = [
      [0, 1, 2, 3, 4],
      [4, 3, 2, 1, 0],
      [2, 0, 4, 1, 3],
    ];
    const outputs = orders.map((order) => {
      writeRegistry(registryText(order.map((i) => rows[i]!)));
      return planRegistryRebuild(root).markdown;
    });
    expect(outputs[1]).toBe(outputs[0]);
    expect(outputs[2]).toBe(outputs[0]);

    const plan = planRegistryRebuild(root);
    writeRegistryRebuild(root, plan);
    const second = planRegistryRebuild(root);
    expect(second.changed).toBe(false);
    expect(second.markdown).toBe(readRegistry());
  });
});

describe("planRegistryRebuild — carried columns & descriptions", () => {
  it("carries Source / Last Used / Uses from existing rows and refreshes descriptions", () => {
    skill("alpha", "New alpha description.");
    writeRegistry(registryText([row("alpha", "forked:proj", "2026-03-04", 17, "Old text.")]));
    const plan = planRegistryRebuild(root);
    expect(plan.registry.skills).toEqual([
      {
        name: "alpha",
        path: "skills/alpha/SKILL.md",
        source: "forked:proj",
        lastUsed: "2026-03-04",
        uses: 17,
        description: "New alpha description.",
      },
    ]);
    expect(plan.updated).toEqual(["alpha"]);
    expect(plan.added).toEqual([]);
  });

  it("sources new skills from .colony.json forgedFrom, then metadata forged-from, else local", () => {
    skill("from-colony", "A.", { meta: { "forged-from": "meta-loses" } });
    skill("from-meta", "B.", { meta: { "forged-from": "upstream:meta" } });
    skill("plain", "C.");
    writeFileSync(
      join(root, ".colony.json"),
      JSON.stringify({
        skillRegistry: [{ name: "from-colony", forgedFrom: "colony:origin" }],
      }),
    );
    const plan = planRegistryRebuild(root);
    const src = Object.fromEntries(plan.registry.skills.map((s) => [s.name, s.source]));
    expect(src).toEqual({
      "from-colony": "colony:origin",
      "from-meta": "upstream:meta",
      plain: "local",
    });
    expect(plan.added).toEqual(["from-colony", "from-meta", "plain"]);
  });

  it("takes max(row Uses, metadata usage-count) and the later of row vs metadata last-used", () => {
    skill("meta-ahead", "A.", { meta: { "usage-count": "12", "last-used": "2026-09-01" } });
    skill("row-ahead", "B.", { meta: { "usage-count": "2", "last-used": "2026-01-01" } });
    skill("meta-only", "C.", { meta: { "usage-count": "4", "last-used": "2026-02-02" } });
    writeRegistry(
      registryText([
        row("meta-ahead", "local", "2026-08-01", 5, "A."),
        row("row-ahead", "local", "2026-10-10", 9, "B."),
      ]),
    );
    const byName = Object.fromEntries(
      planRegistryRebuild(root).registry.skills.map((s) => [s.name, s]),
    );
    expect([byName["meta-ahead"]!.uses, byName["meta-ahead"]!.lastUsed]).toEqual([
      12,
      "2026-09-01",
    ]);
    expect([byName["row-ahead"]!.uses, byName["row-ahead"]!.lastUsed]).toEqual([9, "2026-10-10"]);
    expect([byName["meta-only"]!.uses, byName["meta-only"]!.lastUsed]).toEqual([4, "2026-02-02"]);
  });

  it("existing row source beats colony provenance", () => {
    skill("alpha", "A.");
    writeFileSync(
      join(root, ".colony.json"),
      JSON.stringify({ skillRegistry: [{ name: "alpha", forgedFrom: "colony:origin" }] }),
    );
    writeRegistry(registryText([row("alpha", "hand-set", "", 2, "A.")]));
    expect(planRegistryRebuild(root).registry.skills[0]!.source).toBe("hand-set");
  });

  it("collapses whitespace and escapes pipes so descriptions round-trip", () => {
    const dir = join(root, "skills", "piper");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      "---\nname: piper\ndescription: |\n  Split   a | b\n  across\tlines.\n---\n\n# piper\n",
    );
    const plan = planRegistryRebuild(root);
    expect(plan.registry.skills[0]!.description).toBe("Split a | b across lines.");
    expect(plan.markdown).toContain("Split a \\| b across lines.");
    const parsed = parseMarkdownRegistry(plan.markdown);
    expect(parsed.skills).toHaveLength(1);
    expect(parsed.skills[0]!.description).toBe("Split a | b across lines.");
    expect(parsed.skills[0]!.uses).toBe(0);
  });
});

describe("planRegistryRebuild — archived", () => {
  it("puts archive/ dirs and metadata.status archived in ## Archived", () => {
    skill("live", "Live.");
    skill("old", "Old skill.", { dir: "archive", meta: { "archived-reason": "Superseded." } });
    skill("retired", "Retired skill.", { meta: { status: "archived" } });
    const plan = planRegistryRebuild(root);
    expect(names(plan.registry)).toEqual(["live"]);
    expect(names(plan.registry, "archived")).toEqual(["old", "retired"]);
    const old = plan.registry.archived.find((a) => a.name === "old")!;
    expect(old.description).toBe("Superseded.");
    const parsed = parseMarkdownRegistry(plan.markdown);
    expect(names(parsed, "archived")).toEqual(["old", "retired"]);
    expect(names(parsed)).toEqual(["live"]);
  });

  it("keeps existing archived rows (date + reason) even without a folder", () => {
    skill("live", "Live.");
    writeRegistry(
      registryText(
        [row("live", "local", "", 0, "Live.")],
        ["| gone | 2025-06-01 | Replaced by live. |"],
      ),
    );
    const plan = planRegistryRebuild(root);
    expect(plan.registry.archived).toEqual([
      {
        name: "gone",
        source: "archived",
        lastUsed: "2025-06-01",
        description: "Replaced by live.",
        status: "archived",
      },
    ]);
    expect(plan.markdown).toContain("| gone | 2025-06-01 | Replaced by live. |");
  });

  it("an archived folder keeps the existing row's date and reason", () => {
    skill("old", "Old.", { dir: "archive" });
    writeRegistry(registryText([], ["| old | 2024-01-01 | Hand reason. |"]));
    const a = planRegistryRebuild(root).registry.archived;
    expect(a).toHaveLength(1);
    expect(a[0]!.lastUsed).toBe("2024-01-01");
    expect(a[0]!.description).toBe("Hand reason.");
  });

  it("a revived skill (active again in skills/) leaves Archived", () => {
    skill("phoenix", "Back again.");
    writeRegistry(registryText([], ["| phoenix | 2025-01-01 | Was retired. |"]));
    const plan = planRegistryRebuild(root);
    expect(names(plan.registry)).toEqual(["phoenix"]);
    expect(plan.registry.archived).toEqual([]);
    expect(plan.markdown).not.toContain("## Archived");
  });

  it("dates a new archived folder by its last commit (same on every clone)", () => {
    g(root, ["init", "-q"]);
    skill("old", "Old.", { dir: "archive" });
    g(root, ["add", "-A"]);
    g(root, ["commit", "-q", "-m", "archive old"]);
    const expected = g(root, ["log", "-1", "--format=%cs", "--", "archive/old/SKILL.md"]).trim();
    mkdirSync(join(root, "skills"), { recursive: true });
    const a = planRegistryRebuild(root).registry.archived;
    expect(a[0]!.lastUsed).toBe(expected);
  });
});

describe("splitConflict / mergeRegistries", () => {
  it("returns null without markers", () => {
    expect(splitConflict("a\n=======\nb\n")).toBeNull();
  });

  it("splits plain markers into whole-file sides", () => {
    const text = "head\n<<<<<<< HEAD\nours1\n=======\ntheirs1\ntheirs2\n>>>>>>> abc (msg)\ntail\n";
    expect(splitConflict(text)).toEqual({
      ours: "head\nours1\ntail\n",
      theirs: "head\ntheirs1\ntheirs2\ntail\n",
    });
  });

  it("drops the diff3 base hunk", () => {
    const text =
      "a\n<<<<<<< ours\nO\n||||||| base\nB\n=======\nT\n>>>>>>> theirs\nz\n<<<<<<< ours\nO2\n=======\nT2\n>>>>>>> theirs\n";
    expect(splitConflict(text)).toEqual({ ours: "a\nO\nz\nO2\n", theirs: "a\nT\nz\nT2\n" });
  });

  const a: Registry = {
    skills: [
      { name: "alpha", source: "local", lastUsed: "2026-05-01", uses: 3, description: "short" },
      { name: "only-a", source: "local", uses: 1, description: "A." },
    ],
    archived: [{ name: "old", source: "archived", lastUsed: "2025-01-01", description: "r" }],
  };
  const b: Registry = {
    skills: [
      { name: "beta", source: "local", uses: 2, description: "B." },
      {
        name: "alpha",
        source: "forked:x",
        lastUsed: "2026-04-01",
        uses: 8,
        description: "longer description",
      },
    ],
    archived: [{ name: "old", source: "archived", lastUsed: "2025-03-01", description: "r2" }],
  };

  it("takes max uses and latest lastUsed, unions names sorted", () => {
    const m = mergeRegistries(a, b);
    expect(names(m)).toEqual(["alpha", "beta", "only-a"]);
    const alpha = m.skills[0]!;
    expect(alpha.uses).toBe(8);
    expect(alpha.lastUsed).toBe("2026-05-01");
    expect(m.archived).toHaveLength(1);
    expect(m.archived[0]!.lastUsed).toBe("2025-03-01");
  });

  it("is order-independent", () => {
    expect(mergeRegistries(a, b)).toEqual(mergeRegistries(b, a));
    expect(writeMarkdownRegistry(mergeRegistries(a, b))).toBe(
      writeMarkdownRegistry(mergeRegistries(b, a)),
    );
  });

  it("rebuilds a conflicted registry: merged stats, resolvedConflict, no markers", () => {
    skill("alpha", "Alpha.");
    skill("beta", "Beta.");
    skill("gamma", "Gamma.");
    const conflicted = [
      "# Skills Registry",
      "",
      "## Available Skills",
      "",
      "| Skill | Source | Last Used | Uses | Description |",
      "|-------|--------|-----------|------|-------------|",
      "<<<<<<< HEAD",
      row("alpha", "local", "2026-06-01", 3, "Alpha."),
      row("beta", "local", "", 1, "Beta."),
      "=======",
      row("alpha", "local", "2026-05-01", 7, "Alpha."),
      row("gamma", "local", "2026-07-01", 2, "Gamma."),
      ">>>>>>> 1234abc (machine b)",
      "",
    ].join("\n");
    writeRegistry(conflicted);
    const plan = planRegistryRebuild(root);
    expect(plan.resolvedConflict).toBe(true);
    expect(plan.changed).toBe(true);
    expect(plan.markdown).not.toMatch(/^(<{7}|={7}|>{7})/m);
    const byName = Object.fromEntries(plan.registry.skills.map((s) => [s.name, s]));
    expect(byName.alpha!.uses).toBe(7);
    expect(byName.alpha!.lastUsed).toBe("2026-06-01");
    expect(byName.beta!.uses).toBe(1);
    expect(byName.gamma!.lastUsed).toBe("2026-07-01");
    writeRegistryRebuild(root, plan);
    expect(readRegistry()).not.toContain("<<<<<<<");
    expect(planRegistryRebuild(root).resolvedConflict).toBe(false);
  });
});

describe("planRegistryRebuild — sidecar files", () => {
  it("refreshes .colony.json skills[] preserving unknown keys", () => {
    skill("alpha", "Alpha now.");
    skill("old", "Old.", { dir: "archive" });
    writeFileSync(
      join(root, ".colony.json"),
      `${JSON.stringify(
        {
          name: "mine",
          canonicalSkillsDir: "skills",
          extra: { keep: true },
          skills: [
            { name: "alpha", path: "wrong/path", description: "stale", pinned: true },
            { name: "deleted", path: "skills/deleted/SKILL.md", description: "x" },
          ],
        },
        null,
        2,
      )}\n`,
    );
    const plan = planRegistryRebuild(root);
    expect(plan.colonyJson).toBeDefined();
    expect(plan.colonyJson).toBe(planRegistryRebuild(root).colonyJson);
    writeRegistryRebuild(root, plan);
    const m = JSON.parse(readFileSync(join(root, ".colony.json"), "utf8"));
    expect(m.name).toBe("mine");
    expect(m.extra).toEqual({ keep: true });
    expect(m.canonicalSkillsDir).toBe("skills");
    expect(m.skills).toEqual([
      {
        name: "alpha",
        path: "skills/alpha/SKILL.md",
        description: "Alpha now.",
        pinned: true,
        status: "active",
      },
      { name: "old", path: "archive/old/SKILL.md", description: "Old.", status: "archived" },
    ]);
    expect(planRegistryRebuild(root).changed).toBe(false);
  });

  it("orders .colony.json skills[] active-first then archived, each by code point", () => {
    skill("zeta", "Z.");
    skill("alpha", "A.");
    skill("aardvark", "Old A.", { dir: "archive" });
    skill("middle", "Retired.", { meta: { status: "archived" } });
    writeFileSync(join(root, ".colony.json"), `${JSON.stringify({ skills: [] })}\n`);
    writeRegistryRebuild(root, planRegistryRebuild(root));
    const m = JSON.parse(readFileSync(join(root, ".colony.json"), "utf8"));
    expect(m.skills.map((s: { name: string; status: string }) => `${s.status}:${s.name}`)).toEqual([
      "active:alpha",
      "active:zeta",
      "archived:aardvark",
      "archived:middle",
    ]);
  });

  it("rewrites .skills-registry.json when present, keeping its colony header", () => {
    skill("beta", "Beta.");
    skill("alpha", "Alpha.");
    writeFileSync(
      join(root, ".skills-registry.json"),
      JSON.stringify({
        schema: "x",
        colony: { name: "mine", version: "1.2.3" },
        skills: [{ name: "stale", source: "local", description: "gone" }],
        archived: [],
      }),
    );
    const plan = planRegistryRebuild(root);
    const written = writeRegistryRebuild(root, plan);
    expect(written).toContain(join(root, ".skills-registry.json"));
    const json = parseJsonRegistry(readFileSync(join(root, ".skills-registry.json"), "utf8"));
    expect(json.colony).toEqual({ name: "mine", version: "1.2.3" });
    expect(json.skills.map((s) => s.name)).toEqual(["alpha", "beta"]);
    expect(planRegistryRebuild(root).changed).toBe(false);
  });

  it("does not create .skills-registry.json when absent", () => {
    skill("alpha", "Alpha.");
    writeRegistryRebuild(root, planRegistryRebuild(root));
    expect(existsSync(join(root, ".skills-registry.json"))).toBe(false);
  });
});

describe("planRegistryRebuild — what is indexed", () => {
  it("skips git-ignored skill dirs", () => {
    g(root, ["init", "-q"]);
    writeFileSync(join(root, ".gitignore"), "skills/vendor-x/\n");
    skill("mine", "Mine.");
    skill("vendor-x", "Vendor.");
    const plan = planRegistryRebuild(root);
    expect(names(plan.registry)).toEqual(["mine"]);
  });

  runUnix("skips symlinked canonical entries", () => {
    const outside = mkdtempSync(join(tmpdir(), "skdd-regrebuild-ext-"));
    try {
      mkdirSync(join(outside, "linked"), { recursive: true });
      writeFileSync(
        join(outside, "linked", "SKILL.md"),
        "---\nname: linked\ndescription: Linked.\n---\n",
      );
      skill("mine", "Mine.");
      symlinkSync(join(outside, "linked"), join(root, "skills", "linked"));
      expect(names(planRegistryRebuild(root).registry)).toEqual(["mine"]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("runRegistryRebuild", () => {
  it("--check exits 1 when out of date and writes nothing", async () => {
    skill("beta", "Beta.");
    skill("alpha", "Alpha.");
    const before = registryText([row("beta", "local", "", 0, "Beta.")]);
    writeRegistry(before);
    expect(await runRegistryRebuild({ cwd: root, check: true, json: true })).toBe(1);
    expect(readRegistry()).toBe(before);
    const payload = JSON.parse(logs.at(-1)!);
    expect(payload.changed).toBe(true);
    expect(payload.added).toEqual(["alpha"]);
    expect(payload.written).toEqual([]);
  });

  it("--check exits 0 once deterministic", async () => {
    skill("alpha", "Alpha.");
    writeRegistryRebuild(root, planRegistryRebuild(root));
    expect(await runRegistryRebuild({ cwd: root, check: true })).toBe(0);
  });

  it("--dry-run writes nothing and exits 0", async () => {
    skill("alpha", "Alpha.");
    expect(await runRegistryRebuild({ cwd: root, dryRun: true })).toBe(0);
    expect(existsSync(join(root, ".skills-registry.md"))).toBe(false);
  });

  it("default writes, then a second run reports unchanged", async () => {
    skill("alpha", "Alpha.");
    expect(await runRegistryRebuild({ cwd: root, json: true })).toBe(0);
    const first = JSON.parse(logs.at(-1)!);
    expect(first.changed).toBe(true);
    expect(first.written).toEqual([join(root, ".skills-registry.md")]);
    const text = readRegistry();
    expect(names(parseMarkdownRegistry(text))).toEqual(["alpha"]);

    expect(await runRegistryRebuild({ cwd: root, json: true })).toBe(0);
    const second = JSON.parse(logs.at(-1)!);
    expect(second.changed).toBe(false);
    expect(second.written).toEqual([]);
    expect(readRegistry()).toBe(text);
  });

  it("fails when the canonical dir is missing", async () => {
    expect(await runRegistryRebuild({ cwd: root })).toBe(1);
  });
});

describe("planRegistryRebuild — safety regressions", () => {
  it("keeps title, preamble and a custom ## section byte-for-byte, in place", () => {
    skill("alpha", "Alpha.");
    skill("zeta", "Zeta.");
    const custom = [
      "## Recently Forged",
      "",
      "- zeta — forged 2026-12-01 from a debugging session",
      "",
      "| Skill | Why |",
      "|-------|-----|",
      "| zeta | hand note, not a registry row |",
    ].join("\n");
    writeRegistry(
      [
        "# Skills Registry — my colony",
        "",
        "> Hand-written preamble.",
        "> Second line.",
        "",
        "## Available Skills",
        "",
        "| Skill | Source | Last Used | Uses | Description |",
        "|-------|--------|-----------|------|-------------|",
        row("zeta", "local", "", 1, "old"),
        row("alpha", "local", "", 2, "old"),
        "",
        custom,
        "",
        "## Archived",
        "",
        "| Skill | Archived | Reason |",
        "|-------|----------|--------|",
        "| gone | 2025-01-01 | Retired. |",
        "",
      ].join("\n"),
    );
    const plan = planRegistryRebuild(root);
    const md = plan.markdown;
    expect(
      md.startsWith(
        "# Skills Registry — my colony\n\n> Hand-written preamble.\n> Second line.\n\n## Available Skills",
      ),
    ).toBe(true);
    expect(md).not.toContain(REBUILD_NOTE);
    expect(md).toContain(`\n${custom}\n`);
    const iAvail = md.indexOf("## Available Skills");
    const iCustom = md.indexOf("## Recently Forged");
    const iArch = md.indexOf("## Archived");
    expect(iAvail).toBeLessThan(iCustom);
    expect(iCustom).toBeLessThan(iArch);
    // The custom table is not mistaken for registry rows.
    expect(names(plan.registry)).toEqual(["alpha", "zeta"]);
    expect(names(plan.registry, "archived")).toEqual(["gone"]);
    // Stable: writing and replanning is a no-op.
    writeRegistryRebuild(root, plan);
    expect(planRegistryRebuild(root).changed).toBe(false);
  });

  it("uses REBUILD_NOTE only when the file has no preamble", () => {
    skill("alpha", "Alpha.");
    expect(planRegistryRebuild(root).markdown).toContain(REBUILD_NOTE);
  });

  it("keeps folderless bundled rows, drops folderless local rows", () => {
    skill("alpha", "Alpha.");
    writeRegistry(
      registryText([
        row("alpha", "local", "", 0, "Alpha."),
        row("harness-builtin", "bundled", "2026-02-02", 6, "Ships with the harness."),
        row("deleted", "local", "", 3, "Folder removed."),
      ]),
    );
    const plan = planRegistryRebuild(root);
    expect(names(plan.registry)).toEqual(["alpha", "harness-builtin"]);
    const bundled = plan.registry.skills[1]!;
    expect([bundled.source, bundled.lastUsed, bundled.uses, bundled.description]).toEqual([
      "bundled",
      "2026-02-02",
      6,
      "Ships with the harness.",
    ]);
    expect(plan.removed).toEqual(["deleted"]);
  });

  runUnix("keeps the existing row of a symlinked canonical entry", () => {
    const outside = mkdtempSync(join(tmpdir(), "skdd-regrebuild-ext-"));
    try {
      mkdirSync(join(outside, "linked"), { recursive: true });
      writeFileSync(
        join(outside, "linked", "SKILL.md"),
        "---\nname: linked\ndescription: Linked.\n---\n",
      );
      skill("mine", "Mine.");
      symlinkSync(join(outside, "linked"), join(root, "skills", "linked"));
      writeRegistry(
        registryText([
          row("linked", "forked:elsewhere", "2026-03-03", 4, "Linked."),
          row("mine", "local", "", 0, "Mine."),
        ]),
      );
      const plan = planRegistryRebuild(root);
      expect(names(plan.registry)).toEqual(["linked", "mine"]);
      expect(plan.registry.skills[0]!.source).toBe("forked:elsewhere");
      expect(plan.registry.skills[0]!.uses).toBe(4);
      expect(plan.removed).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("indexes a canonical dir that is itself a skill", () => {
    mkdirSync(join(root, "solo"), { recursive: true });
    writeFileSync(join(root, "solo", "SKILL.md"), "---\nname: solo\ndescription: Solo.\n---\n");
    writeFileSync(
      join(root, ".colony.json"),
      `${JSON.stringify({ canonicalSkillsDir: "solo", skills: [{ name: "solo", path: "solo/SKILL.md", description: "Solo.", status: "active" }] }, null, 2)}\n`,
    );
    const plan = planRegistryRebuild(root);
    expect(names(plan.registry)).toEqual(["solo"]);
    expect(plan.registry.skills[0]!.path).toBe("solo/SKILL.md");
    // .colony.json already correct → untouched.
    expect(plan.colonyJson).toBeUndefined();
  });

  it("indexes nested skills with their nested path", () => {
    skill("inner", "Inner.", { folder: join("group", "inner") });
    writeFileSync(join(root, ".colony.json"), `${JSON.stringify({ skills: [] })}\n`);
    const plan = planRegistryRebuild(root);
    expect(plan.registry.skills.map((s) => [s.name, s.path])).toEqual([
      ["inner", "skills/group/inner/SKILL.md"],
    ]);
    const m = JSON.parse(plan.colonyJson!);
    expect(m.skills.map((s: { path: string }) => s.path)).toEqual(["skills/group/inner/SKILL.md"]);
  });

  it("preserves external .colony.json entries and declared draft status", () => {
    skill("alpha", "Alpha.");
    skill("beta", "Beta.", { meta: { status: "draft" } });
    const external = { name: "x", path: "vendor/x/SKILL.md", description: "Vendored.", custom: 1 };
    writeFileSync(
      join(root, ".colony.json"),
      `${JSON.stringify(
        {
          skills: [
            {
              name: "alpha",
              path: "skills/alpha/SKILL.md",
              description: "Alpha.",
              status: "draft",
            },
            external,
            { name: "stale", path: "skills/stale/SKILL.md", description: "gone" },
          ],
        },
        null,
        2,
      )}\n`,
    );
    const plan = planRegistryRebuild(root);
    const m = JSON.parse(plan.colonyJson!);
    const byName = Object.fromEntries(
      m.skills.map((s: { name: string }) => [s.name, s] as [string, Record<string, unknown>]),
    );
    expect(Object.keys(byName).sort()).toEqual(["alpha", "beta", "x"]);
    expect(byName.alpha!.status).toBe("draft");
    expect(byName.beta!.status).toBe("draft");
    expect(byName.x).toEqual(external);
  });

  it("keeps extra fields of .skills-registry.json entries", () => {
    skill("alpha", "Alpha new.");
    writeRegistry(registryText([row("alpha", "local", "", 1, "Alpha old.")]));
    writeFileSync(
      join(root, ".skills-registry.json"),
      JSON.stringify({
        schema: "x",
        colony: { name: "c", version: "1" },
        skills: [
          {
            name: "alpha",
            source: "local",
            description: "Alpha old.",
            status: "active",
            owner: "zak",
          },
        ],
        archived: [],
      }),
    );
    writeRegistryRebuild(root, planRegistryRebuild(root));
    const raw = JSON.parse(readFileSync(join(root, ".skills-registry.json"), "utf8"));
    expect(raw.skills).toHaveLength(1);
    expect(raw.skills[0]).toMatchObject({
      name: "alpha",
      path: "skills/alpha/SKILL.md",
      status: "active",
      owner: "zak",
      description: "Alpha new.",
      uses: 1,
    });
  });

  it("a JSON-only colony carries Source / Last Used / Uses from the JSON", () => {
    skill("alpha", "Alpha.");
    writeFileSync(
      join(root, ".skills-registry.json"),
      JSON.stringify({
        colony: { name: "c", version: "1" },
        skills: [
          {
            name: "alpha",
            source: "forked:upstream",
            lastUsed: "2026-04-04",
            uses: 11,
            description: "Old.",
          },
        ],
        archived: [],
      }),
    );
    const plan = planRegistryRebuild(root);
    expect(plan.registry.skills[0]).toMatchObject({
      name: "alpha",
      source: "forked:upstream",
      lastUsed: "2026-04-04",
      uses: 11,
      description: "Alpha.",
    });
    expect(plan.added).toEqual([]);
    const json = parseJsonRegistry(plan.json!);
    expect(json.skills[0]!.uses).toBe(11);
  });

  it("throws when .colony.json has conflict markers", () => {
    skill("alpha", "Alpha.");
    writeFileSync(
      join(root, ".colony.json"),
      '{\n<<<<<<< HEAD\n  "canonicalSkillsDir": "skills"\n=======\n  "canonicalSkillsDir": "playbooks"\n>>>>>>> other\n}\n',
    );
    expect(() => planRegistryRebuild(root)).toThrow(/conflict markers/);
  });
});
