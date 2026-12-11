// Serves the worksheet page on this machine only and writes each answer straight to the sheet file.
import path from "node:path";
import { load, save, ordered } from "./store";
import { checks } from "./checks";

export async function serve(root: string) {
  const page = Bun.file(path.join(import.meta.dir, "ui.html"));
  const assets = new Map([
    ["/highlight.js", "highlight.min.js"],
    ["/syntax-light.css", "styles/github.min.css"],
    ["/syntax-dark.css", "styles/github-dark.min.css"],
  ]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(process.env.SHEET_PORT ?? 0),
    async fetch(req) {
      const url = new URL(req.url);
      const asset = assets.get(url.pathname);
      if (asset) return new Response(Bun.file(import.meta.resolveSync("@highlightjs/cdn-assets/" + asset)));
      if (url.pathname === "/") return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/api/sheet") {
        const sheet = await load(root);
        return Response.json({ repo: path.basename(root), rows: ordered(sheet), answers: sheet.answers, checks: Object.fromEntries(checks(root)) });
      }
      if (url.pathname === "/api/answer" && req.method === "POST") {
        const body = (await req.json()) as { id: string; answer: "yes" | "no" | null; note?: string };
        const sheet = await load(root);
        const row = sheet.rows[body.id];
        if (!row) return new Response("No such row", { status: 404 });
        if (body.answer === null) delete sheet.answers[body.id];
        else if (body.answer === "yes" || body.answer === "no") sheet.answers[body.id] = { answer: body.answer, note: body.answer === "no" ? (body.note ?? "").trim() : "", codeHash: row.codeHash };
        else return new Response("Bad answer", { status: 400 });
        await save(root, sheet);
        return Response.json({ ok: true });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  const address = `http://127.0.0.1:${server.port}/`;
  console.log(`Worksheet: ${address}  (Ctrl+C to stop)`);
  if (!process.env.SHEET_NO_OPEN) Bun.spawn(["open", address]);
}
