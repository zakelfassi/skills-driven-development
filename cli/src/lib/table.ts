// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escape sequences is the point
const ANSI = /\x1b\[[0-9;]*m/g;

/** Printable width of a string, ignoring ANSI color codes. */
export function visibleWidth(s: string): number {
  return [...s.replace(ANSI, "")].length;
}

export type Align = "left" | "right";

/**
 * Render rows as an aligned plain-text table. Columns are separated by two
 * spaces; `align` marks numeric columns right-aligned. Width is computed on
 * visible characters so colored cells line up.
 */
export function renderTable(header: string[], rows: string[][], align: Align[] = []): string[] {
  const all = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...all.map((r) => visibleWidth(r[i] ?? ""))));
  const fmt = (row: string[]) =>
    row
      .map((cell, i) => {
        const pad = " ".repeat(widths[i]! - visibleWidth(cell));
        return align[i] === "right" ? pad + cell : cell + pad;
      })
      .join("  ")
      .trimEnd();
  return [fmt(header), fmt(widths.map((w) => "─".repeat(w))), ...rows.map(fmt)];
}
