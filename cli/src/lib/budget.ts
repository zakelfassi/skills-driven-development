import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import matter from "gray-matter";
import type { RegistryEntry } from "./registry.js";
import { byCodePoint } from "./sync-config.js";

/** Common skill-listing caps (characters of name + description). */
export const DEFAULT_CAPS = [16_000, 32_000];
/** Descriptions longer than this are trim candidates; the trim target is TRIM_TO. */
export const LONG_DESCRIPTION = 400;
export const TRIM_TO = 300;
/** TF-IDF cosine; calibrated on a 166-skill colony where 0.2+ pairs were all real overlaps. */
export const DEFAULT_SIMILARITY = 0.2;

export interface SkillFootprint {
  name: string;
  dir: string;
  description: string;
  /** Code points of name + description — what a harness puts in its skill listing. */
  chars: number;
  /** `disable-model-invocation: true` — harnesses keep these out of the listing. */
  hidden: boolean;
  hasTrigger: boolean;
  /** Model-era rule hits in the SKILL.md body (codes from fable-5-2-prompt-audit). */
  modelEra: Array<{ rule: string; line: number; text: string }>;
}

/** Rough tokens for English prose: ~4 characters per token. Always shown as ≈. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

const TRIGGER =
  /\b(use (it |this |this skill )?(when|whenever|for|to|before|after|on|if|once)|use when|triggers?\b|invoke when|when (you|the user|asked|someone|zak)|not for:?)/i;

/**
 * Mechanical, conservative patterns for instructions written for earlier models
 * (R-codes follow the fable-5-2-prompt-audit checklist). A hit is a prompt for
 * review, not a verdict — that skill decides with context.
 */
const MODEL_ERA: Array<[string, RegExp]> = [
  [
    "R1 standing delegation",
    /\b(always|must|should always)\s+(delegate|spawn|use\s+(a\s+)?sub-?agents?)\b|\bspawn (a )?sub-?agents? for (each|every)\b/i,
  ],
  ["R2 token budget in prompt", /\b(you have|remaining|budget of)\s+~?[\d,.]+\s*k?\s+tokens\b/i],
  [
    "R5 think-less instruction",
    /\b(do not|don't|never)\s+(think|deliberate|overthink)\b|^\s*(?:[-*]\s+)?(?:just\s+)?(?:respond|answer|reply)\s+(?:immediately|right away|straight away|without (?:thinking|deliberating|reasoning))\b|\bskip (?:the |your )?(?:thinking|reasoning)\b/i,
  ],
  [
    "R6 hard sentence cap",
    /\b(no more than|at most|max(imum)?( of)?|under|fewer than)\s+\d+\s+words?\s+(per|a|each|in a)\s+sentence\b|\bone (instruction|idea|point) per sentence\b/i,
  ],
];

export function measureSkill(dir: string, fallbackName: string): SkillFootprint | null {
  const md = join(dir, "SKILL.md");
  if (!existsSync(md)) return null;
  let fm: Record<string, unknown> = {};
  let body = "";
  let offset = 0; // frontmatter lines, so reported line numbers match the file
  try {
    const raw = readFileSync(md, "utf8");
    const parsed = matter(raw);
    fm = parsed.data as Record<string, unknown>;
    body = parsed.content;
    offset = raw.split(/\r?\n/).length - body.split(/\r?\n/).length;
  } catch {
    return null; // unparseable: the harness can't load it either (doctor reports it)
  }
  const name = typeof fm.name === "string" && fm.name ? fm.name : fallbackName;
  const description = String(fm.description ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const modelEra: SkillFootprint["modelEra"] = [];
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const [rule, re] of MODEL_ERA) {
      if (re.test(lines[i]!)) {
        modelEra.push({ rule, line: offset + i + 1, text: lines[i]!.trim().slice(0, 120) });
      }
    }
  }
  return {
    name,
    dir,
    description,
    chars: [...name].length + [...description].length,
    hidden: fm["disable-model-invocation"] === true,
    hasTrigger: TRIGGER.test(description),
    modelEra,
  };
}

/**
 * Footprint of every loadable skill directly inside `dir` (following symlinks),
 * i.e. what one harness actually sees. Dot-entries are skipped.
 */
export function measureDir(dir: string): SkillFootprint[] {
  let names: string[];
  try {
    names = readdirSync(dir).sort(byCodePoint);
  } catch {
    return [];
  }
  const out: SkillFootprint[] = [];
  for (const n of names) {
    if (n.startsWith(".")) continue;
    const p = join(dir, n);
    try {
      if (!statSync(p).isDirectory()) continue;
    } catch {
      continue; // dead link
    }
    const f = measureSkill(p, n);
    if (f) out.push(f);
  }
  return out;
}

export function listedChars(skills: SkillFootprint[]): number {
  return skills.reduce((n, s) => n + (s.hidden ? 0 : s.chars), 0);
}

// ── near duplicates ──────────────────────────────────────────────────────────

const STOP = new Set(
  (
    "a an and are as at be by for from has have in into is it its of on or that the this to was were " +
    "will with when use used using skill skills agent agents your you via any all each one not run " +
    "runs before after what who how why which than then them they their there these those also can " +
    "should must about over only more most other such like just make makes"
  ).split(" "),
);

function contentWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .map((w) => w.replace(/^-+|-+$/g, ""))
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

export interface DuplicatePair {
  a: string;
  b: string;
  /** TF-IDF cosine similarity of description words (0..1). */
  similarity: number;
}

/**
 * Pairs of skills whose descriptions compete for the same trigger. TF-IDF
 * cosine: words every skill uses ("review", "agent") count for little, rare
 * shared words ("pre-mortem", "shadow-copy") count for a lot — so two long
 * descriptions only score high when they promise the same specific job.
 */
export function nearDuplicates(
  skills: SkillFootprint[],
  threshold = DEFAULT_SIMILARITY,
): DuplicatePair[] {
  const docs = skills.map((s) => contentWords(s.description));
  const df = new Map<string, number>();
  for (const d of docs) for (const w of new Set(d)) df.set(w, (df.get(w) ?? 0) + 1);
  const n = docs.length;
  const vectors = docs.map((d) => {
    const tf = new Map<string, number>();
    for (const w of d) tf.set(w, (tf.get(w) ?? 0) + 1);
    const v = new Map<string, number>();
    let norm = 0;
    for (const [w, c] of tf) {
      const x = c * Math.log(1 + n / df.get(w)!);
      v.set(w, x);
      norm += x * x;
    }
    return { v, norm: Math.sqrt(norm) };
  });
  const pairs: DuplicatePair[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = vectors[i]!;
      const b = vectors[j]!;
      if (a.norm === 0 || b.norm === 0) continue;
      let dot = 0;
      const [small, large] = a.v.size <= b.v.size ? [a.v, b.v] : [b.v, a.v];
      for (const [w, x] of small) dot += x * (large.get(w) ?? 0);
      const sim = dot / (a.norm * b.norm);
      if (sim >= threshold) {
        pairs.push({ a: skills[i]!.name, b: skills[j]!.name, similarity: sim });
      }
    }
  }
  return pairs.sort((x, y) => y.similarity - x.similarity || byCodePoint(x.a, y.a));
}

/** Quoted trigger phrases ("review the work") claimed by more than one skill. */
export function sharedTriggers(
  skills: SkillFootprint[],
): Array<{ phrase: string; skills: string[] }> {
  const owners = new Map<string, Set<string>>();
  for (const s of skills) {
    for (const m of s.description.matchAll(/["“]([^"”]{4,80})["”]/g)) {
      const phrase = m[1]!.toLowerCase().trim();
      owners.set(phrase, (owners.get(phrase) ?? new Set()).add(s.name));
    }
  }
  return [...owners]
    .filter(([, names]) => names.size > 1)
    .map(([phrase, names]) => ({ phrase, skills: [...names].sort(byCodePoint) }))
    .sort((x, y) => byCodePoint(x.phrase, y.phrase));
}

// ── shortlist ────────────────────────────────────────────────────────────────

export type ShortlistAction = "trim" | "merge" | "add-trigger" | "review-prose" | "archive";

export interface ShortlistItem {
  skill: string;
  action: ShortlistAction;
  reason: string;
  /** Estimated listing characters saved. */
  savings: number;
}

/** Days since a `YYYY-MM-DD` date, or null when unparseable. */
function daysSince(date: string | undefined, now: Date): number | null {
  if (!date) return null;
  const t = Date.parse(date);
  return Number.isNaN(t) ? null : Math.floor((now.getTime() - t) / 86_400_000);
}

/**
 * Rank concrete moves by how much listing budget they free. Archive candidates
 * need registry evidence (no recorded use in 180+ days) — absence of data is
 * never treated as disuse.
 */
export function buildShortlist(
  skills: SkillFootprint[],
  duplicates: DuplicatePair[],
  registry: RegistryEntry[],
  now = new Date(),
): ShortlistItem[] {
  const items: ShortlistItem[] = [];
  const byName = new Map(skills.map((s) => [s.name, s]));
  for (const s of skills) {
    if (s.hidden) continue;
    if (s.description.length > LONG_DESCRIPTION) {
      items.push({
        skill: s.name,
        action: "trim",
        reason: `${s.description.length}-char description — tighten to ≤${TRIM_TO}, move detail into the body`,
        savings: s.description.length - TRIM_TO,
      });
    }
    if (!s.hasTrigger) {
      items.push({
        skill: s.name,
        action: "add-trigger",
        reason: "no 'Use when…' clause — harnesses can't tell when to load it",
        savings: 0,
      });
    }
    if (s.modelEra.length > 0) {
      items.push({
        skill: s.name,
        action: "review-prose",
        reason: `${[...new Set(s.modelEra.map((m) => m.rule))].join(", ")} (line ${s.modelEra[0]!.line}) — check with fable-5-2-prompt-audit`,
        savings: 0,
      });
    }
  }
  const merged = new Set<string>();
  for (const d of duplicates) {
    const key = [d.a, d.b].sort(byCodePoint).join("|");
    if (merged.has(key)) continue;
    merged.add(key);
    const a = byName.get(d.a);
    const b = byName.get(d.b);
    items.push({
      skill: `${d.a} + ${d.b}`,
      action: "merge",
      reason: `${Math.round(d.similarity * 100)}% description overlap — merge, or sharpen each trigger`,
      savings: Math.min(a?.chars ?? 0, b?.chars ?? 0),
    });
  }
  for (const r of registry) {
    const s = byName.get(r.name);
    const age = daysSince(r.lastUsed, now);
    if (s && !s.hidden && age !== null && age >= 180 && (r.uses ?? 0) <= 1) {
      items.push({
        skill: r.name,
        action: "archive",
        reason: `last used ${age}d ago (${r.uses ?? 0} recorded use) — archive frees its whole listing`,
        savings: s.chars,
      });
    }
  }
  return items.sort((x, y) => y.savings - x.savings || byCodePoint(x.skill, y.skill));
}
