// Finds replies that can land after the user has moved on: a request made for one item (a chat,
// a project, a file) whose answer later changes the screen or the route with no check that the
// item is still the current one. The code has no line for the missing check, so nothing else
// in the extractor can see it.
import ts from "typescript";

export type Late = { write: ts.Node; request: string; target: string };

const GUARD = /\.current\b|cancel|abort|stale|alive|mounted|active|ignore|latest|token|seq/i;
const fn = (n: ts.Node): n is ts.FunctionLikeDeclaration => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export function late(sf: ts.SourceFile, unit: ts.Node): Late[] {
  // State setters declared in this unit: const [value, setValue] = useState(...)
  const setters = new Set<string>();
  const collect = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isArrayBindingPattern(n.name) && n.initializer && ts.isCallExpression(n.initializer) && /^(React\.)?use(State|Reducer)$/.test(n.initializer.expression.getText(sf))) {
      const second = n.name.elements[1];
      if (second && ts.isBindingElement(second) && ts.isIdentifier(second.name)) setters.add(second.name.text);
    }
    ts.forEachChild(n, collect);
  };
  collect(unit);

  /** A request made for a particular item: it is called with at least one variable. */
  const keyed = (call: ts.CallExpression) => call.arguments.some((a) => !ts.isLiteralExpression(a) && !isFnLike(a) && !ts.isObjectLiteralExpression(a));
  const isFnLike = (n: ts.Node) => ts.isArrowFunction(n) || ts.isFunctionExpression(n);
  const requestOf = (e: ts.Expression): ts.CallExpression | undefined => {
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
    return ts.isCallExpression(e) ? e : undefined;
  };
  const name = (call: ts.CallExpression) => norm(call.expression.getText(sf)).slice(0, 60);

  /** What a node changes that the user can see: a state setter call or a change of route. */
  const target = (n: ts.Node): string | undefined => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && setters.has(n.expression.text)) return n.expression.text;
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && /^(window\.)?location\.(hash|href|pathname)$/.test(norm(n.left.getText(sf)))) return norm(n.left.getText(sf));
    if (ts.isCallExpression(n) && /^(navigate|router\.(push|replace)|history\.(pushState|replaceState))$/.test(norm(n.expression.getText(sf)))) return norm(n.expression.getText(sf));
    return undefined;
  };

  /** True when something between `from` and the write checks that the request is still wanted. */
  const guarded = (write: ts.Node, owner: ts.Node, from: number) => {
    for (let p: ts.Node = write; p !== owner && p.parent; p = p.parent) {
      const up = p.parent;
      if (ts.isIfStatement(up) && up.expression.getStart(sf) >= from && GUARD.test(up.expression.getText(sf))) return true;
      if (ts.isConditionalExpression(up) && GUARD.test(up.condition.getText(sf))) return true;
      if (ts.isBinaryExpression(up) && up.right === p && GUARD.test(up.left.getText(sf))) return true;
    }
    // An early exit placed after the reply and before the write: if (id !== currentRef.current) return;
    let found = false;
    const walk = (n: ts.Node) => {
      if (found || n.getStart(sf) >= write.getStart(sf)) return;
      if (n !== owner && fn(n)) return;
      if (ts.isIfStatement(n) && n.getStart(sf) >= from && GUARD.test(n.expression.getText(sf)) && /\b(return|throw|continue|break)\b/.test(n.thenStatement.getText(sf))) found = true;
      else ts.forEachChild(n, walk);
    };
    walk(owner);
    return found;
  };

  const out: Late[] = [];
  const writesIn = (root: ts.Node, owner: ts.Node, from: number, request: string, own = true) => {
    const walk = (n: ts.Node) => {
      // A function defined here runs later still; the ones passed straight to a setter run now.
      if (n !== root && fn(n) && !(ts.isCallExpression(n.parent) && target(n.parent))) return;
      const t = n.getStart(sf) >= from ? target(n) : undefined;
      if (t && !guarded(n, owner, from)) out.push({ write: n, request, target: t });
      ts.forEachChild(n, walk);
    };
    if (own) walk(root);
  };

  const visit = (n: ts.Node) => {
    if (fn(n) && n.body) {
      // await request(x); … write
      const awaits: { end: number; request: string }[] = [];
      const find = (c: ts.Node) => {
        if (c !== n && fn(c)) return;
        if (ts.isAwaitExpression(c)) {
          const call = requestOf(c.expression);
          awaits.push({ end: c.getEnd(), request: call && keyed(call) ? name(call) : "" });
        }
        ts.forEachChild(c, find);
      };
      find(n.body);
      const first = awaits.find((a) => a.request);
      if (first) {
        const walk = (c: ts.Node) => {
          if (c !== n && fn(c) && !(ts.isCallExpression(c.parent) && target(c.parent))) return;
          const t = c.getStart(sf) >= first.end ? target(c) : undefined;
          if (t) {
            const before = awaits.filter((a) => a.request && a.end <= c.getStart(sf)).at(-1)!;
            if (!guarded(c, n, first.end)) out.push({ write: c, request: before.request, target: t });
          }
          ts.forEachChild(c, walk);
        };
        walk(n.body);
      }
    }
    // request(x).then(cb) / .catch(cb) / .finally(cb)
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(then|catch|finally)$/.test(n.expression.name.text)) {
      let root: ts.Expression = n.expression.expression;
      while (ts.isCallExpression(root) && ts.isPropertyAccessExpression(root.expression) && /^(then|catch|finally)$/.test(root.expression.name.text)) root = root.expression.expression;
      const call = requestOf(root);
      if (call && keyed(call)) {
        for (const cb of n.arguments) {
          if (ts.isIdentifier(cb) && setters.has(cb.text)) out.push({ write: cb, request: name(call), target: cb.text });
          else if (isFnLike(cb)) writesIn(cb, cb, cb.getStart(sf), name(call));
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(unit);
  // One entry per write: nested functions can reach the same node twice.
  const seen = new Set<ts.Node>();
  // A write that passes a sequence number or token along leaves the check to whoever receives it.
  const passesToken = (n: ts.Node) => ts.isCallExpression(n) && n.arguments.some((a) => /\b(seq|token|requestId|generation)\b/i.test(a.getText(sf)));
  return out.filter((l) => !seen.has(l.write) && seen.add(l.write) && !passesToken(l.write));
}
