# Generating a worksheet

Run the nobug checkout’s `sheet` executable from the Git repository under review. Install its dependencies in the nobug checkout. Keep the worksheet and the owner's answers in the target repository.

1. Identify the change the owner wants reviewed. Use `sheet scan --base <commit>` for a known base, optionally followed by paths. Verify the base resolves with Git first. Use `sheet scan --all` for a requested full scan. The extractor currently covers JavaScript and TypeScript. Identify relevant files outside its scope at handoff.
2. Let the extractor identify rows and the wording command describe them. Read the surrounding code, previous implementation, and relevant callers before interpreting a finding. If scanning fails or produces a partial sheet, resolve the error or report which files still need review.
3. Review each row as a decision the owner can actually make. Use these writing rules alongside the generation prompt in [src/fill.ts](src/fill.ts).
   - Describe observable behavior. For changed behavior, say what happened before and what happens now. Preserve meaningful values, timing, conditions, and exceptions.
   - State the implied choice as “Assumes you want …”. A model switch implies a choice of model. Quality, speed, and cost comparisons need independent evidence.
   - Give one concrete upside and one concrete downside. Say when each would matter. Identify missing evidence or say when no clear consequence is visible. Keep preferences separate from what the code demonstrates.
   - Lead with the broadest statement the evidence supports. Only ask narrower questions when an exception changes the decision or the owner rejects the broad statement.
4. Run `sheet open` and share the local address. Leave Yes, No, and notes to the owner. Preserve existing answers. For a rejected decision, `sheet no` prints the requested change.
5. After an authorized implementation change, rescan the same scope. Use `sheet rules` to identify approved decisions missing linked checks. Use `sheet check --base <commit> --checks` with the original scope for review status. A linked check still needs to run. Report uncovered cases and measured performance separately from assumptions.
