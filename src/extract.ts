// Finds the places in a file where a decision was made: what it stores, calls, runs, does on
// failure, and the limits it sets. This step uses no model, so the same code always yields the
// same set of rows with the same ids.
import ts from "typescript";
import { createHash } from "node:crypto";
import { late } from "./stale";

export type Kind = "purpose" | "storage" | "network" | "process" | "failure" | "limit" | "config" | "env" | "timing" | "found" | "late";

export type Anchor = {
  id: string;
  file: string;
  unit: string;
  kind: Kind;
  sig: string;
  line: number;
  endLine: number;
  snippet: string;
  /** Changes when the code this row describes changes; an answer is only valid for the hash it was given on. */
  codeHash: string;
  unitLine: number;
  unitEndLine: number;
};

/** The statement with its type annotations removed, so a change to types alone does not re-ask a row. Falls back to the text as written when it cannot be parsed on its own. */
function untyped(text: string): string {
  const out = ts.transpileModule(`async function* w(){${text}\n}`, { fileName: "w.tsx", reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve, removeComments: true } });
  return out.diagnostics?.length ? text : out.outputText.replace(/\s+/g, " ").trim();
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

const FILE_CALL = /(^|\.)(writeFile|writeFileSync|appendFile|appendFileSync|readFile|readFileSync|rm|rmSync|unlink|unlinkSync|rename|renameSync|mkdir|mkdirSync|copyFile|copyFileSync|chmod|chmodSync)$/;
const STORE_RECEIVER = /(redis|upstash|kv|cache|db|database|prisma|supabase|drizzle|sql|keychain|vault|s3|bucket|dynamo|mongo|firestore|collection)/i;
const STORE_METHOD = /^(get|mget|hget|hgetall|lrange|smembers|scan|keys|set|setex|setnx|mset|hset|hmset|lpush|rpush|sadd|zadd|del|expire|incr|decr|insert|update|delete|upsert|create|createMany|findMany|findFirst|findUnique|put|remove|save|write|exec|execute|run|query|putObject|getObject)$/;
const LIMIT_NAME = /(max|min|limit|timeout|retry|retries|attempt|ttl|expir|size|count|ms|seconds|delay|interval|budget|threshold|window|page)/i;

function callKind(callee: string): Kind | null {
  const last = callee.split(".").pop() ?? callee;
  const receiver = callee.length > last.length ? callee.slice(0, callee.length - last.length - 1) : "";
  if (/^(fetch|\$fetch|ofetch)$/.test(callee) || /^(axios|ky|got)(\.|$)/.test(callee) || /\.fetch$/.test(callee)) return "network";
  if (/^(localStorage|sessionStorage)\./.test(callee) || FILE_CALL.test(callee) || /^Bun\.(write|file)$/.test(callee)) return "storage";
  if (receiver && STORE_RECEIVER.test(receiver) && STORE_METHOD.test(last)) return "storage";
  if (/(^|\.)(spawn|spawnSync|execSync|execFile|execFileSync)$/.test(callee) || callee === "exec" || callee === "invoke" || callee === "Bun.$") return "process";
  if (/^(setTimeout|setInterval)$/.test(callee) || /(^|\.)(sleep|delay)$/.test(callee)) return "timing";
  return null;
}

function isNumberish(n: ts.Expression): boolean {
  if (ts.isNumericLiteral(n)) return true;
  if (ts.isPrefixUnaryExpression(n)) return isNumberish(n.operand as ts.Expression);
  if (ts.isParenthesizedExpression(n)) return isNumberish(n.expression);
  if (ts.isBinaryExpression(n)) return isNumberish(n.left) && isNumberish(n.right);
  return false;
}

function unwrap(n: ts.Expression): ts.Expression {
  while (ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isParenthesizedExpression(n)) n = n.expression;
  return n;
}

/** An object whose values are all plain text, such as a table of labels or colours: wording, not a decision. */
function isLabelMap(o: ts.ObjectLiteralExpression): boolean {
  return o.properties.length > 0 && o.properties.every((p) => ts.isPropertyAssignment(p) && (ts.isStringLiteralLike(p.initializer) || ts.isJsxElement(p.initializer) || ts.isJsxSelfClosingElement(p.initializer)));
}

function isFunction(n: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(n) || ts.isFunctionExpression(n);
}

/** A function, possibly wrapped in a call such as memo(...) or useCallback(...). */
function holdsFunction(n: ts.Expression): boolean {
  const e = unwrap(n);
  if (isFunction(e)) return true;
  return ts.isCallExpression(e) && e.arguments.some((a) => isFunction(unwrap(a)));
}

function containsFunction(n: ts.Node): boolean {
  let found = false;
  const walk = (c: ts.Node) => {
    if (found) return;
    if (isFunction(c)) found = true;
    else ts.forEachChild(c, walk);
  };
  walk(n);
  return found;
}

export function extract(file: string, text: string): Anchor[] {
  const scriptKind = /\.(tsx|jsx)$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind);
  const lines = text.split("\n");
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const out: Anchor[] = [];
  const seen = new Map<string, number>();

  const add = (unit: { name: string; node: ts.Node }, kind: Kind, node: ts.Node, sig: string, hashSource: string) => {
    const key = `${file}|${unit.name}|${kind}|${sig}`;
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    const line = lineOf(node.getStart(sf));
    const endLine = Math.min(lineOf(node.getEnd()), line + 7);
    out.push({
      id: hash(`${key}|${nth}`),
      file,
      unit: unit.name,
      kind,
      sig,
      line,
      endLine,
      snippet: lines.slice(line - 1, endLine).join("\n"),
      codeHash: hash(hashSource),
      unitLine: lineOf(unit.node.getStart(sf)),
      unitEndLine: lineOf(unit.node.getEnd()),
    });
  };

  /** The statement around a node, plus the conditions it sits under, so a changed `if` re-asks the row. */
  const context = (node: ts.Node, root: ts.Node): { stmt: ts.Node; hashSource: string } => {
    let stmt: ts.Node = node;
    while (stmt.parent && stmt !== root && !(stmt.kind >= ts.SyntaxKind.FirstStatement && stmt.kind <= ts.SyntaxKind.LastStatement) && !ts.isCatchClause(stmt)) stmt = stmt.parent;
    const stmtText = norm(stmt.getText(sf));
    const own = stmtText.length <= 400 ? stmtText : norm(node.getText(sf));
    const conditions: string[] = [];
    for (let p: ts.Node = node; p.parent && p !== root; p = p.parent) {
      const parent = p.parent;
      if (ts.isIfStatement(parent)) conditions.push(`${parent.elseStatement === p ? "else " : ""}if ${norm(parent.expression.getText(sf))}`);
      else if (ts.isConditionalExpression(parent) && parent.condition !== p) conditions.push(`${parent.whenFalse === p ? "not " : ""}${norm(parent.condition.getText(sf))}`);
      else if (ts.isBinaryExpression(parent) && parent.right === p && (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)) conditions.push(`${parent.operatorToken.getText(sf)} ${norm(parent.left.getText(sf))}`);
      else if (ts.isCatchClause(parent)) conditions.push("catch");
      else if (ts.isWhileStatement(parent) || ts.isDoStatement(parent)) conditions.push(`while ${norm(parent.expression.getText(sf))}`);
      else if (ts.isForStatement(parent)) conditions.push(`for ${norm(parent.condition?.getText(sf) ?? "")}`);
    }
    return { stmt: stmtText.length <= 400 ? stmt : node, hashSource: `${untyped(own)}|${conditions.join("|")}` };
  };

  const scan = (unit: { name: string; node: ts.Node }) => {
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const callee = clip(norm(n.expression.getText(sf)), 80);
        const isPromiseCatch = ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "catch";
        const kind = isPromiseCatch ? "failure" : callKind(callee);
        if (kind) {
          const first = n.arguments[0];
          const arg = first && (ts.isStringLiteralLike(first) || ts.isTemplateExpression(first)) ? clip(norm(first.getText(sf)), 60) : "";
          const extra = kind === "timing" && n.arguments[1] ? norm(n.arguments[1].getText(sf)) : "";
          const { stmt, hashSource } = context(n, unit.node);
          add(unit, kind, stmt, isPromiseCatch ? "promise catch" : `${callee}(${arg}${extra ? `,${extra}` : ""})`, hashSource);
        }
      } else if (ts.isNewExpression(n) && /^(WebSocket|EventSource|XMLHttpRequest)$/.test(n.expression.getText(sf))) {
        const { stmt, hashSource } = context(n, unit.node);
        add(unit, "network", stmt, `new ${n.expression.getText(sf)}`, hashSource);
      } else if (ts.isPropertyAccessExpression(n) && /^(process\.env|Bun\.env|import\.meta\.env)$/.test(norm(n.expression.getText(sf)))) {
        const { stmt, hashSource } = context(n, unit.node);
        add(unit, "env", stmt, n.name.text, hashSource);
      } else if (ts.isCatchClause(n)) {
        add(unit, "failure", n, "catch", norm(n.getText(sf)));
      } else if (ts.isThrowStatement(n)) {
        const { hashSource } = context(n, unit.node);
        add(unit, "failure", n, `throw ${clip(norm(n.expression.getText(sf)), 80)}`, hashSource);
      } else if (n !== unit.node && ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isNumberish(unwrap(n.initializer)) && LIMIT_NAME.test(n.name.text)) {
        add(unit, "limit", n, n.name.text, norm(n.getText(sf)));
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(unit.node, visit);
  };

  const hasJsx = (n: ts.Node): boolean => {
    let found = false;
    const walk = (c: ts.Node) => {
      if (found) return;
      if (ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c) || ts.isJsxFragment(c)) found = true;
      else ts.forEachChild(c, walk);
    };
    walk(n);
    return found;
  };

  /** A unit gets a purpose row when it does something an owner could disagree with: it has an
   *  effect, it is logic of some size, or it is a large screen. Small display-only pieces are skipped. */
  const unitOf = (name: string, node: ts.Node, withPurpose = true) => {
    const unit = { name, node };
    const before = out.length;
    scan(unit);
    // One row per request: everything its answer changes is one decision for the owner.
    const byRequest = new Map<string, { first: ts.Node; targets: string[]; text: string[] }>();
    for (const l of late(sf, node)) {
      let stmt: ts.Node = l.write;
      while (stmt.parent && !ts.isStatement(stmt) && !ts.isCallExpression(stmt.parent)) stmt = stmt.parent;
      const g = byRequest.get(l.request) ?? { first: stmt, targets: [], text: [] };
      if (!g.targets.includes(l.target)) g.targets.push(l.target);
      g.text.push(norm(stmt.getText(sf)).slice(0, 200));
      byRequest.set(l.request, g);
    }
    for (const [request, g] of byRequest) add(unit, "late", g.first, request, `${request}|${g.targets.join(",")}|${g.text.join("|")}`);
    const span = lineOf(node.getEnd()) - lineOf(node.getStart(sf)) + 1;
    const worth = out.length > before || span >= 40 || (span >= 8 && !hasJsx(node));
    if (withPurpose && worth) add(unit, "purpose", node, "purpose", norm(node.getText(sf)));
  };

  for (const s of sf.statements) {
    if (ts.isFunctionDeclaration(s) && s.body) unitOf(s.name?.text ?? "default", s);
    else if (ts.isClassDeclaration(s)) {
      const cls = s.name?.text ?? "default";
      for (const m of s.members) {
        if (ts.isConstructorDeclaration(m) && m.body) unitOf(`${cls}.constructor`, m);
        else if ((ts.isMethodDeclaration(m) || ts.isGetAccessor(m) || ts.isSetAccessor(m)) && m.body) unitOf(`${cls}.${m.name.getText(sf)}`, m);
      }
    } else if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        const name = d.name.text;
        const init = unwrap(d.initializer);
        if (holdsFunction(d.initializer)) unitOf(name, d);
        else if (isNumberish(init) || (/^[A-Z][A-Z0-9_]*$/.test(name) && (ts.isStringLiteralLike(init) || ts.isArrayLiteralExpression(init) || (ts.isObjectLiteralExpression(init) && !isLabelMap(init))))) {
          const unit = { name, node: d };
          add(unit, "config", d, name, norm(d.getText(sf)));
          scan(unit);
        } else scan({ name, node: d });
      }
    } else if (ts.isExportAssignment(s)) unitOf("default", s, containsFunction(s));
    else if (ts.isExpressionStatement(s)) {
      const e = s.expression;
      let name = "(top level)";
      if (ts.isCallExpression(e)) {
        const first = e.arguments[0];
        name = clip(norm(e.expression.getText(sf)), 40) + (first && ts.isStringLiteralLike(first) ? ` ${first.text}` : "");
      }
      unitOf(name, s, containsFunction(s));
    }
  }
  return out;
}
