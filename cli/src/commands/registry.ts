import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { skddHome, tildify } from "../lib/global.js";
import { logger, pc } from "../lib/logger.js";
import {
  planRegistryRebuild,
  registryDriftSummary,
  writeRegistryRebuild,
} from "../lib/registry-rebuild.js";
import { colonyCanonicalPath } from "../lib/sync-config.js";

export interface RegistryRebuildOptions {
  cwd?: string;
  global?: boolean;
  /** Exit 1 if the registry is not already in its deterministic form (CI / pre-commit). */
  check?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

export async function runRegistryRebuild(opts: RegistryRebuildOptions = {}): Promise<number> {
  const root = opts.global ? skddHome() : resolve(opts.cwd ?? process.cwd());
  if (!existsSync(colonyCanonicalPath(root))) {
    logger.error(`Canonical skills directory missing: ${tildify(colonyCanonicalPath(root))}`);
    return 1;
  }
  const plan = planRegistryRebuild(root);
  const write = !opts.check && !opts.dryRun && plan.changed;
  const written = write ? writeRegistryRebuild(root, plan) : [];

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          root,
          changed: plan.changed,
          resolvedConflict: plan.resolvedConflict,
          active: plan.registry.skills.length,
          archived: plan.registry.archived.length,
          added: plan.added,
          removed: plan.removed,
          updated: plan.updated,
          duplicates: plan.duplicates,
          written,
        },
        null,
        2,
      ),
    );
  } else {
    logger.heading(`skdd registry rebuild${opts.global ? " -g" : ""}`);
    logger.dim(
      `${plan.registry.skills.length} active · ${plan.registry.archived.length} archived · sorted by name`,
    );
    if (plan.resolvedConflict) {
      logger.warn("merge conflict markers found — merged both sides (max uses, latest date)");
    }
    for (const [label, names] of [
      ["+ added", plan.added],
      ["- removed", plan.removed],
      ["~ updated", plan.updated],
    ] as const) {
      if (names.length > 0) console.log(`  ${label.padEnd(10)} ${names.join(", ")}`);
    }
    if (plan.duplicates.length > 0) {
      logger.warn(`defined more than once (first wins): ${plan.duplicates.join(", ")}`);
    }
    if (!plan.changed) logger.success("Registry already deterministic — nothing to write.");
    else if (written.length > 0) {
      logger.success(`Wrote ${written.map((p) => tildify(p)).join(", ")}`);
    } else {
      const what = registryDriftSummary(plan) || "format";
      logger.info(
        `${pc.bold(opts.check ? "Out of date" : "Dry run")} — ${what}. Run ${pc.cyan(`skdd registry rebuild${opts.global ? " -g" : ""}`)} to write it.`,
      );
    }
  }
  return opts.check && plan.changed ? 1 : 0;
}
