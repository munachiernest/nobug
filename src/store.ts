// The worksheet lives in the repo it describes, at .worksheet/sheet.json, so rows and answers
// carry over between runs and only changed code is asked about again.
import path from "node:path";
import { mkdir } from "node:fs/promises";
import type { Anchor } from "./extract";

/** `before` and `beforeHash` are set when the row's code already existed at the base and this change altered it. */
export type Row = Anchor & { claim: string; example: string; benefit?: string; drawback?: string; before?: string; beforeHash?: string; wording?: number };
export type Answer = { answer: "yes" | "no"; note: string; codeHash: string };
export type Sheet = { version: 1; rows: Record<string, Row>; answers: Record<string, Answer> };

export const sheetPath = (root: string) => path.join(root, ".worksheet", "sheet.json");

export async function load(root: string): Promise<Sheet> {
  const f = Bun.file(sheetPath(root));
  if (!(await f.exists())) return { version: 1, rows: {}, answers: {} };
  return (await f.json()) as Sheet;
}

const sorted = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));

export async function save(root: string, sheet: Sheet) {
  await mkdir(path.dirname(sheetPath(root)), { recursive: true });
  await Bun.write(sheetPath(root), `${JSON.stringify({ version: 1, rows: sorted(sheet.rows), answers: sorted(sheet.answers) }, null, 2)}\n`);
}

export type Status = "todo" | "yes" | "no";

/** An answer only counts while the code it was given on is unchanged. */
export function status(sheet: Sheet, id: string): Status {
  const a = sheet.answers[id];
  const r = sheet.rows[id];
  return a && r && a.codeHash === r.codeHash ? a.answer : "todo";
}

export function ordered(sheet: Sheet): Row[] {
  return Object.values(sheet.rows).sort((a, b) => (a.file === b.file ? a.line - b.line || (a.id < b.id ? -1 : 1) : a.file < b.file ? -1 : 1));
}
