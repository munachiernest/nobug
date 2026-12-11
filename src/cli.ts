#!/usr/bin/env bun
// sheet: turn a code change into plain statements you answer yes or no.
//   sheet                 scan the current change, then open the page
//   sheet scan [options]  --base <ref>  compare against this commit (default: where the branch left the default branch)
//                         --all         every source file, not only the change
//                         [paths…]      limit to these files or folders
//   sheet open            open the page
//   sheet check [--base <ref>] [--all]   exit 1 unless every row in the change is on the sheet and answered yes
//                         --checks      also fail when an approved row has no test or model enforcing it
//   sheet no              print the rows answered no, with what was wanted
//   sheet rules           print the approved rows that have no check yet, as a brief for a coding agent
//   sheet ask <file>:<line> "<statement>"   add a row for a case a check turned up
import path from "node:path";
import { extract, type Anchor } from "./extract";
import { word, type Batch, WORDING } from "./fill";
import { load, save, status, ordered, type Sheet, type Row } from "./store";
import { serve } from "./server";
import { checks, brief } from "./checks";
import { createHash } from "node:crypto";

const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const SKIP = /(^|\/)(node_modules|dist|build|out|target|vendor|\.next|\.worksheet|coverage)\/|\.d\.ts$|\.(test|spec|bench|tear|system)\.[a-z]+$|(^|\/)tear-[\w-]+\.[a-z]+$|\.config\.[a-z]+$/;

function git(root: string, args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 ? r.stdout.toString() : "";
}

function repoRoot(): string {
  const r = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error("Run sheet inside a git repository.");
  return r.stdout.toString().trim();
}

function defaultBase(root: string): string {
  const head = git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).trim();
  for (const ref of [head, "origin/main", "origin/master", "origin/dev", "main", "master"]) {
    if (!ref) continue;
    const base = git(root, ["merge-base", "HEAD", ref]).trim();
    if (base) return base;
  }
  return "HEAD";
}

type Ranges = Map<string, [number, number][] | "all">;

/** Lines added or changed since base, including uncommitted work and new files. */
function changed(root: string, base: string): Ranges {
  const ranges: Ranges = new Map();
  let file = "";
  for (const line of git(root, ["diff", "-U0", "--no-color", "--no-renames", base, "--"]).split("\n")) {
    if (line.startsWith("+++ ")) file = line.slice(4) === "/dev/null" ? "" : line.slice(6);
    else if (file && line.startsWith("@@")) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      const list = (ranges.get(file) as [number, number][] | undefined) ?? [];
      list.push(count === 0 ? [start, start + 1] : [start, start + count - 1]);
      ranges.set(file, list);
    }
  }
  for (const f of git(root, ["ls-files", "--others", "--exclude-standard"]).split("\n")) if (f) ranges.set(f, "all");
  return ranges;
}

/** The same file's anchors as they were at base, so a row is asked only for what this change altered. */
function atBase(root: string, base: string, file: string): Map<string, Anchor & { unitSource: string }> {
  const text = git(root, ["show", `${base}:${file}`]);
  const lines = text.split("\n");
  return new Map((text ? extract(file, text) : []).map((a) => [a.id, { ...a, unitSource: lines.slice(a.unitLine - 1, Math.min(a.unitEndLine, a.unitLine + 149)).join("\n") }]));
}

const touches = (r: [number, number][] | "all" | undefined, from: number, to: number) => r === "all" || (r?.some(([a, b]) => a <= to && b >= from) ?? false);

async function scan(root: string, args: string[]) {
  const all = args.includes("--all");
  const baseAt = args.indexOf("--base");
  const base = baseAt >= 0 ? args[baseAt + 1]! : defaultBase(root);
  const paths = args.filter((a, i) => !a.startsWith("--") && (baseAt < 0 || i !== baseAt + 1)).map((p) => path.relative(root, path.resolve(p)));
  const within = (f: string) => paths.length === 0 || paths.some((p) => p === "" || f === p || f.startsWith(`${p}/`));

  const ranges = all ? null : changed(root, base);
  const tracked = git(root, ["ls-files", "--cached", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
  const files = (ranges ? [...ranges.keys()] : tracked).filter((f) => SOURCE.test(f) && !SKIP.test(f) && within(f));

  const sheet = await load(root);
  const todo: { anchor: Anchor; source: string; was?: string }[] = [];
  const befores = new Map<string, { before: string; beforeHash: string }>();
  let kept = 0;
  const present = new Set(tracked);

  for (const file of files) {
    const f = Bun.file(path.join(root, file));
    const text = (await f.exists()) ? await f.text() : "";
    const anchors = text ? extract(file, text) : [];
    const ids = new Set(anchors.map((a) => a.id));
    for (const row of Object.values(sheet.rows)) if (row.file === file && row.kind !== "found" && !ids.has(row.id)) delete sheet.rows[row.id];
    const lines = text.split("\n");
    const prior = ranges ? atBase(root, base, file) : new Map();
    for (const a of anchors) {
      const old = sheet.rows[a.id];
      const was = prior.get(a.id);
      const altered = was && was.codeHash !== a.codeHash ? was : undefined;
      if (altered) befores.set(a.id, { before: altered.snippet, beforeHash: altered.codeHash });
      const inChange = !ranges || (a.kind === "purpose" ? touches(ranges.get(file), a.unitLine, a.unitEndLine) : touches(ranges.get(file), a.line, a.endLine));
      if (was && !altered && !(old && sheet.answers[a.id])) {
        // Its behaviour is as it was at base and nobody has ruled on it: not part of this change.
        if (old) delete sheet.rows[a.id];
      } else if (old && old.codeHash === a.codeHash && old.beforeHash === altered?.codeHash && old.wording === WORDING) {
        sheet.rows[a.id] = { ...a, claim: old.claim, example: old.example, benefit: old.benefit, drawback: old.drawback, wording: WORDING, ...befores.get(a.id) };
        kept++;
      } else if (old || inChange)
        todo.push({ anchor: a, source: lines.slice(a.unitLine - 1, Math.min(a.unitEndLine, a.unitLine + 399)).join("\n"), was: altered && (a.kind === "purpose" ? altered.unitSource : altered.snippet) });
    }
  }
  for (const row of Object.values(sheet.rows)) if (row.kind !== "found" && !present.has(row.file)) delete sheet.rows[row.id];

  // One request per group of units, a few hundred lines each, so wording has the surrounding code.
  const units = new Map<string, Batch>();
  for (const { anchor, source, was } of todo) {
    const key = `${anchor.file}|${anchor.unit}|${anchor.unitLine}`;
    const b = units.get(key) ?? { file: anchor.file, unit: anchor.unit, unitLine: anchor.unitLine, source, items: [] };
    b.items.push({ ...anchor, was });
    units.set(key, b);
  }
  const groups: Batch[][] = [];
  let size = 0;
  for (const b of units.values()) {
    const cost = b.source.split("\n").length + b.items.length * 4;
    if (!groups.length || size + cost > 500) {
      groups.push([]);
      size = 0;
    }
    groups.at(-1)!.push(b);
    size += cost;
  }

  let done = 0;
  const failed: string[] = [];
  const total = todo.length;
  if (total) process.stderr.write(`Wording ${total} row${total === 1 ? "" : "s"}…\n`);
  const queue = [...groups];
  await Promise.all(
    Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let g = queue.shift(); g; g = queue.shift()) {
        try {
          const words = await word(g);
          let i = 0;
          for (const b of g) for (const { was: _, ...a } of b.items) sheet.rows[a.id] = { ...a, ...words[i++]!, wording: WORDING, ...befores.get(a.id) };
          done += words.length;
        } catch (e) {
          failed.push((e as Error).message);
        }
        await save(root, sheet);
        if (process.stderr.isTTY) process.stderr.write(`\r${done}/${total}`);
      }
    }),
  );
  if (total && process.stderr.isTTY) process.stderr.write("\n");
  await save(root, sheet);
  for (const f of failed) console.error(f);
  report(sheet, `${files.length} file${files.length === 1 ? "" : "s"} scanned, ${done} row${done === 1 ? "" : "s"} written, ${kept} unchanged`);
  if (failed.length) process.exitCode = 1;
}

// The merge gate. Reads the code again, with no model, so a sheet that lags the code cannot pass.
async function check(root: string, args: string[]): Promise<boolean> {
  const all = args.includes("--all");
  const baseAt = args.indexOf("--base");
  const base = baseAt >= 0 ? args[baseAt + 1]! : defaultBase(root);
  const ranges = all ? null : changed(root, base);
  const tracked = git(root, ["ls-files", "--cached", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
  const files = (ranges ? [...ranges.keys()] : tracked).filter((f) => SOURCE.test(f) && !SKIP.test(f));
  const sheet = await load(root);
  const c = { yes: 0, no: 0, todo: 0, unscanned: 0 };
  const open: string[] = [];
  const approved: Row[] = [];
  for (const file of files) {
    const f = Bun.file(path.join(root, file));
    if (!(await f.exists())) continue;
    const prior = ranges ? atBase(root, base, file) : new Map();
    for (const a of extract(file, await f.text())) {
      const row = sheet.rows[a.id];
      if (prior.get(a.id)?.codeHash === a.codeHash) continue;
      const inChange = !ranges || (a.kind === "purpose" ? touches(ranges.get(file), a.unitLine, a.unitEndLine) : touches(ranges.get(file), a.line, a.endLine));
      if (!inChange && (!row || row.codeHash === a.codeHash)) continue;
      const ans = sheet.answers[a.id];
      const state = row?.codeHash !== a.codeHash ? "unscanned" : ans?.codeHash === a.codeHash ? ans.answer : "todo";
      c[state]++;
      if (state === "yes") approved.push(row!);
      else open.push(`  ${state.padEnd(9)} ${file}:${a.line}  ${state === "unscanned" ? `${a.kind} in ${a.unit}` : row!.claim}`);
    }
  }
  // Cases a check turned up stay open until the owner rules on them, whatever the change touches.
  for (const row of Object.values(sheet.rows)) {
    if (row.kind !== "found") continue;
    const state = status(sheet, row.id);
    c[state]++;
    if (state !== "yes") open.push(`  ${state.padEnd(9)} ${row.file}:${row.line}  ${row.claim}`);
    else approved.push(row);
  }
  if (args.includes("--checks")) {
    const have = checks(root);
    for (const row of approved) if (!have.has(row.id)) open.push(`  no check  ${row.file}:${row.line}  ${row.claim}`);
    console.log(`Approved rows with a check: ${approved.filter((r) => have.has(r.id)).length} of ${approved.length}.`);
  }
  console.log(`${c.yes + c.no + c.todo + c.unscanned} rows in this change. Yes: ${c.yes}. No: ${c.no}. To answer: ${c.todo}. Not on the sheet yet: ${c.unscanned}.`);
  if (open.length) console.log(open.join("\n"));
  if (c.unscanned) console.log("Run `sheet` to add the missing rows.");
  return open.length === 0;
}

function counts(sheet: Sheet) {
  const c = { todo: 0, yes: 0, no: 0 };
  for (const id of Object.keys(sheet.rows)) c[status(sheet, id)]++;
  return c;
}

function report(sheet: Sheet, lead?: string) {
  const c = counts(sheet);
  console.log(`${lead ? `${lead}. ` : ""}To answer: ${c.todo}. Yes: ${c.yes}. No: ${c.no}.`);
}

function printNo(sheet: Sheet) {
  const rows = ordered(sheet).filter((r) => status(sheet, r.id) === "no");
  if (!rows.length) return console.log("No rows are answered no.");
  console.log("The owner reviewed what this code does and rejected these points. Change the code so each one behaves as wanted.\n");
  for (const r of rows) console.log(`- ${r.file}:${r.line}\n  Does now: ${r.claim}\n  Wanted: ${sheet.answers[r.id]!.note || "(not stated; ask)"}\n`);
}

const [command = "", ...rest] = process.argv.slice(2);
const root = repoRoot();
if (command === "scan") await scan(root, rest);
else if (command === "open") await serve(root);
else if (command === "check") {
  if (!(await check(root, rest))) process.exit(1);
} else if (command === "no") printNo(await load(root));
else if (command === "rules") {
  const sheet = await load(root);
  const have = checks(root);
  const bare = ordered(sheet).filter((r) => status(sheet, r.id) === "yes" && !have.has(r.id));
  console.log(bare.length ? brief(bare) : "Every approved row has a check.");
} else if (command === "ask") {
  const m = /^(.+):(\d+)$/.exec(rest[0] ?? "");
  const claim = (rest[1] ?? "").trim();
  if (!m || !claim) {
    console.error('Usage: sheet ask <file>:<line> "<statement>"');
    process.exit(3);
  }
  const file = path.relative(root, path.resolve(m[1]!));
  const line = Number(m[2]);
  const id = createHash("sha256").update(`${file}|found|${claim}`).digest("hex").slice(0, 12);
  const sheet = await load(root);
  const text = await Bun.file(path.join(root, file)).text().catch(() => "");
  const snippet = text.split("\n").slice(Math.max(0, line - 3), line + 4).join("\n");
  sheet.rows[id] = { id, file, unit: "", kind: "found", sig: claim, line, endLine: line, snippet, codeHash: id, unitLine: line, unitEndLine: line, claim, example: "", wording: WORDING };
  await save(root, sheet);
  console.log(`Added sheet:${id}`);
}
else if (command === "" || command.startsWith("--") ) {
  await scan(root, command ? [command, ...rest] : rest);
  await serve(root);
} else {
  console.error('Usage: sheet [scan [--base <ref>] [--all] [paths…] | open | check [--base <ref>] [--all] [--checks] | no | rules | ask <file>:<line> "<statement>"]');
  process.exit(3);
}
