// Ties each row to the tests and models that enforce it. A check claims a row by carrying
// `sheet:<row id>` in a comment; nothing else links them, so the link survives renames and moves.
import type { Row } from "./store";

const MARK = /sheet:([0-9a-f]{12})/g;

/** Row id → files that claim to check it. */
export function checks(root: string): Map<string, string[]> {
  const r = Bun.spawnSync(["git", "grep", "-I", "--untracked", "-o", "-E", "sheet:[0-9a-f]{12}", "--", ".", ":!.worksheet"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const found = new Map<string, string[]>();
  for (const line of r.stdout.toString().split("\n")) {
    const at = line.indexOf(":");
    if (at < 0) continue;
    const file = line.slice(0, at);
    for (const m of line.slice(at + 1).matchAll(MARK)) {
      const list = found.get(m[1]!) ?? [];
      if (!list.includes(file)) list.push(file);
      found.set(m[1]!, list);
    }
  }
  return found;
}

/** What to hand a coding agent so every approved row ends up enforced by a check. */
export function brief(rows: Row[]): string {
  const list = rows.map((r) => `- sheet:${r.id}  ${r.file}:${r.line}\n  Rule: ${r.claim}${r.example ? `\n  ${r.example}` : ""}`).join("\n\n");
  return `The owner approved each rule below as what this code must do. Write a check for every one, so a later change that breaks a rule fails in CI.

Which tool:
- Tear (https://raw.githubusercontent.com/anomalyco/tear/dev/skills/tear/SKILL.md) for behaviour of the running code: retries, reconnects, timing, ordering of requests, races, what happens on failure. Drive the code itself; stand in only for outside services.
- TLA+ for a rule about a protocol with several steps or parties, where every order of events must be covered: nothing lost, nothing done twice, no early success, survives a crash. Keep the model small and name each invariant after its rule.
- A plain test when the rule is a fixed value or a single input and output.

For every check:
1. Put the row's marker in a comment beside it, exactly as written here, for example // sheet:0123456789ab. One check may carry several markers.
2. Break the code on purpose and confirm the check fails, then restore it. A check that cannot fail does not count.
3. Do not change the code to make a check pass. If the code breaks an approved rule, stop and report it.
4. When a check turns up a case no rule covers, do not decide it yourself. Put it to the owner with:
   sheet ask <file>:<line> "<what the code does in that case, one plain sentence, at most 16 words>"

Rules without a check:

${list}
`;
}
