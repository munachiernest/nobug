# nobug

Turn a JavaScript or TypeScript change into a worksheet the product owner can review. Each generated row shows what the code does, what it assumes the owner wants, an upside, a downside, and the relevant source.

## Try it

Install Bun and Git. The default wording command is an authenticated Claude CLI. To use another local command, set `SHEET_LLM` to a command that reads the prompt on stdin and writes the requested JSON to stdout. The wording command receives source snippets from the target repository.

From the nobug checkout:

```sh
bun install --frozen-lockfile
export PATH="$PWD:$PATH"
cd /path/to/your/project
sheet
```

The command opens a local review page and saves answers under `.worksheet/sheet.json` in the project being reviewed. Use `sheet open` to revisit it. For a whole-repository scan, run `sheet --all`.

## Give this to your coding agent

> Generate a nobug worksheet for the current change. Follow AGENTS.md in the nobug checkout. Open the worksheet for my review and leave the decisions to me.

The [agent instructions](AGENTS.md) cover scope, wording, evidence, and handoff. The Coverage tab counts review decisions and links to checks. Run those checks separately to learn whether they pass.
