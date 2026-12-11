// Asks a model to put each anchor into one plain sentence. The model never decides which rows
// exist; it only words the ones extract.ts found.
import type { Anchor } from "./extract";

/** Raise when the wording rules change, so existing rows are worded again. */
export const WORDING = 4;

export type Wording = { claim: string; example: string; benefit: string; drawback: string };

const RULES = `You are writing rows of an engineering worksheet. The owner of this product will read each row and answer yes or no to "is this what I want?". They will not read the code, so each row must stand on its own.

For each numbered item write:
- claim: one plain-English sentence, at most 16 words, stating what the code does at that point as behaviour. Include the actual values that matter (numbers, durations, service names). State it as a fact. No function or variable names unless a user would see them. No hedging. One point only: the most consequential one.
- example: the intent this code presumes, at most 12 words, as "Assumes you want ...". State what the owner would have to want for this code to be right, in the plainest terms. For a simple change this is simply the change as a wish: "Assumes you want Neon as the model." Do not speculate about quality, risk or consequences ("Assumes Neon is as good as Argon" is wrong). Never use "".

- benefit and drawback: give one short, concrete consequence on each side of this decision for the person using the software. Explain when it matters. Keep these separate from the assumption. Only discuss consequences supported by the supplied code. If there is no evident benefit or drawback, say so. If a comparison needs evidence such as model benchmarks or observed latency, name what is unknown. Never invent a rationale, measurements or a compensating advantage.

What each kind of item should say:
- purpose: what this whole unit achieves for the user or caller.
- storage: what is read or written, where, under what key, and how long it is kept.
- network: what is sent where, and what is done with the answer.
- process: what is run and with what.
- failure: what happens when this fails, or what makes it fail.
- limit, config: the value and what it controls.
- env: what the setting controls and what happens when it is missing.
- timing: how long, and what waits on it.
- late: the named request was made for one particular item, such as one chat. When its answer comes back, this line changes what is on screen or where the user is, and nothing checks the user is still on that item. Say which answer, what it changes, and "even if the user has moved to another <item>". The intent line is "Assumes you want a late answer to apply even after the user moves on."

An item marked CHANGED existed before this change. Its claim states only the difference, as "Was X. Now Y." Never mention what stayed the same, and never write "unchanged".

When the code leaves something out that an owner would care about, say so plainly, for example "with no expiry", "with no retry", "without telling the user".

Return only a JSON array with one object per item, in order: [{"n": 1, "claim": "...", "example": "...", "benefit": "...", "drawback": "..."}]`;

export type Item = Anchor & { was?: string };
export type Batch = { file: string; unit: string; unitLine: number; source: string; items: Item[] };

export function prompt(batches: Batch[]): string {
  let n = 0;
  const parts = batches.map((b) => {
    const numbered = b.source.split("\n").map((l, i) => `${String(b.unitLine + i).padStart(5)}  ${l}`).join("\n");
    const items = b.items.map((a) => `${++n}. [${a.kind}] line ${a.line}: ${a.kind === "purpose" ? "the whole unit" : a.snippet.split("\n")[0]!.trim().slice(0, 160)}${a.was === undefined ? "" : `\n   CHANGED. Before this change it was:\n${a.was.split("\n").map((l) => `   | ${l}`).join("\n")}`}`).join("\n");
    return `FILE ${b.file}\nUNIT ${b.unit}\n${numbered}\n\nITEMS\n${items}`;
  });
  return `${RULES}\n\n${parts.join("\n\n---\n\n")}\n`;
}

async function run(text: string): Promise<string> {
  const command = (process.env.SHEET_LLM ?? "claude -p").split(/\s+/);
  const proc = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(text);
  proc.stdin.end();
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${command[0]} exited ${code}: ${err.trim().split("\n").at(-1) ?? ""}`);
  return out;
}

function parse(out: string, count: number): Wording[] | null {
  const start = out.indexOf("[");
  const end = out.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  try {
    const arr = JSON.parse(out.slice(start, end + 1)) as { n?: number; claim?: string; example?: string; benefit?: string; drawback?: string }[];
    if (!Array.isArray(arr) || arr.length !== count) return null;
    const byN = new Map(arr.map((x) => [x.n, x]));
    const result: Wording[] = [];
    for (let i = 1; i <= count; i++) {
      const x = byN.get(i);
      if (!x || typeof x.claim !== "string" || !x.claim.trim()) return null;
      if (typeof x.benefit !== "string" || !x.benefit.trim() || typeof x.drawback !== "string" || !x.drawback.trim()) return null;
      result.push({ benefit: x.benefit.trim(), drawback: x.drawback.trim(), claim: x.claim.trim(), example: typeof x.example === "string" ? x.example.trim() : "" });
    }
    return result;
  } catch {
    return null;
  }
}

/** Words every item in the batches, in order. Tries twice before giving up on a group. */
export async function word(batches: Batch[]): Promise<Wording[]> {
  const count = batches.reduce((n, b) => n + b.items.length, 0);
  const text = prompt(batches);
  for (let attempt = 0; attempt < 2; attempt++) {
    const parsed = parse(await run(text), count);
    if (parsed) return parsed;
  }
  throw new Error(`The model did not return ${count} rows for ${batches[0]!.file}`);
}
