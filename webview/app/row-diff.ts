import type { SqlRow, SqlScalar } from "./tools/data-values.ts";

export type RowDiff = { added: SqlRow[]; changed: { row: SqlRow; was: SqlRow }[]; removed: SqlRow[] };

const cell = (row: SqlRow, column: string): SqlScalar => row[column] ?? null;
const key = (row: SqlRow, columns: readonly string[]) => JSON.stringify(columns.map(column => cell(row, column)));

function byId(rows: readonly SqlRow[]): Map<SqlScalar, SqlRow> | undefined {
  const found = new Map<SqlScalar, SqlRow>();
  for (const row of rows) {
    if (row.id === null || row.id === undefined) return;
    found.set(row.id, row);
  }
  return found.size === rows.length ? found : undefined;
}

/** By the column `id` when both results have unique ids, else by content with a count of duplicates. The order is no change. */
export function diffRows(before: readonly SqlRow[], after: readonly SqlRow[]): RowDiff {
  const diff: RowDiff = { added: [], changed: [], removed: [] };
  const old = byId(before), now = byId(after);
  const [first, second] = [before[0] ?? after[0] ?? {}, after[0] ?? before[0] ?? {}];
  const columns = Object.keys(second).filter(column => Object.hasOwn(first, column)).sort();
  if (old && now) {
    for (const [id, row] of now) {
      const previous = old.get(id);
      if (!previous) { diff.added.push(row); continue; }
      const changed = columns.filter(column => previous[column] !== row[column]);
      if (changed.length) diff.changed.push({ row, was: Object.fromEntries(changed.map(column => [column, cell(previous, column)])) });
    }
    for (const [id, row] of old) if (!now.has(id)) diff.removed.push(row);
    return diff;
  }
  const counts = new Map<string, number>();
  const count = (text: string, by: number) => counts.set(text, (counts.get(text) ?? 0) + by);
  for (const row of before) count(key(row, columns), 1);
  for (const row of after) {
    const text = key(row, columns);
    if (counts.get(text)) count(text, -1);
    else diff.added.push(row);
  }
  for (const row of before) {
    const text = key(row, columns);
    if (!counts.get(text)) continue;
    diff.removed.push(row);
    count(text, -1);
  }
  return diff;
}

export function diffLines({ added, changed, removed }: RowDiff): string[] {
  return [
    ...added.map(row => JSON.stringify({ added: row })),
    ...changed.map(({ row, was }) => JSON.stringify({ changed: row, was })),
    ...removed.map(row => JSON.stringify({ removed: row })),
  ];
}
