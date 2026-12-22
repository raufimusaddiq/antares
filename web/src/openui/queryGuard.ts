// Truthful live data over OpenUI's native Renderer. Before a Query has live data its
// value is null (the app neutralizes the model's defaults); expressions over it must not
// branch, add or concatenate guesses. Scalar props render null/missing query fields as the
// quiet native placeholder "—"; a component whose typed data (chart series, table rows,
// actions) depends on a Query becomes a native TextContent("—") until every needed field is
// live. A live fetch's values stay as written and a failed refresh never clears them.
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";

type Ast =
  | { k: "Str"; raw: string }
  | { k: "Num"; raw: string }
  | { k: "Bool"; raw: string }
  | { k: "Null" }
  | { k: "Raw"; code: string }
  | { k: "Ref"; name: string }
  | { k: "Member"; obj: Ast; field: string }
  | { k: "Index"; obj: Ast; index: Ast }
  | { k: "Call"; name: string; args: Ast[] }
  | { k: "Named"; key: string; value: Ast }
  | { k: "Arr"; els: Ast[] }
  | { k: "Obj"; entries: Array<[string, Ast]> }
  | { k: "Unary"; op: string; operand: Ast }
  | { k: "Binary"; op: string; left: Ast; right: Ast }
  | { k: "Ternary"; cond: Ast; then: Ast; else: Ast };

interface Tok { t: "id" | "str" | "num" | "op"; v: string }

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") {
      const q = c;
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === q) { j++; break; }
        j++;
      }
      out.push({ t: "str", v: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let j = i + 1;
      while (j < src.length && /[0-9.eE+-]/.test(src[j])) {
        if ((src[j] === "+" || src[j] === "-") && !/[eE]/.test(src[j - 1])) break;
        j++;
      }
      out.push({ t: "num", v: src.slice(i, j) });
      i = j;
      continue;
    }
    if (c === "@" || /[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
      out.push({ t: "id", v: src.slice(i, j) });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["==", "!=", ">=", "<=", "&&", "||"].includes(two)) {
      out.push({ t: "op", v: two });
      i += 2;
      continue;
    }
    if ("()[]{}.,?:+-*/%!<>=".includes(c)) {
      out.push({ t: "op", v: c });
      i++;
      continue;
    }
    throw new Error("unexpected char " + c);
  }
  return out;
}

function parseAst(src: string): Ast {
  const toks = lex(src);
  let pos = 0;
  const cur = () => toks[pos];
  const eat = (v: string) => {
    if (toks[pos]?.v !== v) throw new Error("expected " + v + " got " + toks[pos]?.v);
    pos++;
  };
  const parseExpr = (): Ast => {
    const cond = parseBin(0);
    if (cur()?.v === "?") {
      pos++;
      const then = parseExpr();
      eat(":");
      const els = parseExpr();
      return { k: "Ternary", cond, then, else: els };
    }
    return cond;
  };
  const parseBin = (min: number): Ast => {
    let left = parseUnary();
    for (;;) {
      const tok = cur();
      if (!tok || tok.t !== "op") break;
      const p = prec(tok.v);
      if (p === 0 || p <= min) break;
      pos++;
      const right = parseBin(p);
      left = { k: "Binary", op: tok.v, left, right };
    }
    return left;
  };
  const parseUnary = (): Ast => {
    const tok = cur();
    if (tok?.v === "!" || tok?.v === "-") {
      pos++;
      return { k: "Unary", op: tok.v, operand: parseUnary() };
    }
    return parsePostfix();
  };
  const parsePostfix = (): Ast => {
    let left = parsePrimary();
    for (;;) {
      const tok = cur();
      if (tok?.v === ".") {
        pos++;
        const field = cur();
        if (!field || field.t !== "id") throw new Error("bad member");
        pos++;
        left = { k: "Member", obj: left, field: field.v };
      } else if (tok?.v === "[") {
        pos++;
        const idx = parseExpr();
        eat("]");
        left = { k: "Index", obj: left, index: idx };
      } else break;
    }
    return left;
  };
  const parsePrimary = (): Ast => {
    const tok = cur();
    if (!tok) throw new Error("unexpected end");
    if (tok.t === "str") { pos++; return { k: "Str", raw: tok.v }; }
    if (tok.t === "num") { pos++; return { k: "Num", raw: tok.v }; }
    if (tok.t === "id") {
      pos++;
      if (tok.v === "true" || tok.v === "false") return { k: "Bool", raw: tok.v };
      if (tok.v === "null") return { k: "Null" };
      if (cur()?.v === "(") {
        pos++;
        const args: Ast[] = [];
        while (cur()?.v !== ")") {
          if (!cur()) throw new Error("unclosed call");
          if (cur()!.v === ",") { pos++; continue; }
          const key = cur();
          if (key?.t === "id" && toks[pos + 1]?.v === ":") {
            pos += 2;
            args.push({ k: "Named", key: key.v, value: parseExpr() });
          } else {
            args.push(parseExpr());
          }
          if (cur()?.v === ",") pos++;
        }
        eat(")");
        return { k: "Call", name: tok.v, args };
      }
      return { k: "Ref", name: tok.v };
    }
    if (tok.v === "(") {
      pos++;
      const e = parseExpr();
      eat(")");
      return e;
    }
    if (tok.v === "[") {
      pos++;
      const els: Ast[] = [];
      while (cur()?.v !== "]") {
        if (!cur()) throw new Error("unclosed array");
        if (cur()!.v === ",") { pos++; continue; }
        els.push(parseExpr());
        if (cur()?.v === ",") pos++;
      }
      eat("]");
      return { k: "Arr", els };
    }
    if (tok.v === "{") {
      pos++;
      const entries: Array<[string, Ast]> = [];
      while (cur()?.v !== "}") {
        if (!cur()) throw new Error("unclosed object");
        if (cur()!.v === ",") { pos++; continue; }
        const keyTok = cur();
        if (keyTok.t !== "id" && keyTok.t !== "str") throw new Error("bad key");
        pos++;
        if (cur()?.v !== ":") throw new Error("expected colon");
        pos++;
        entries.push([keyTok.v, parseExpr()]);
        if (cur()?.v === ",") pos++;
      }
      eat("}");
      return { k: "Obj", entries };
    }
    throw new Error("unexpected token " + tok.v);
  };
  const result = parseExpr();
  if (pos !== toks.length) throw new Error("trailing tokens");
  return result;
}

function prec(v: string): number {
  if (v === "||") return 1;
  if (v === "&&") return 2;
  if (v === "==" || v === "!=") return 3;
  if ([">", "<", ">=", "<="].includes(v)) return 4;
  if (v === "+" || v === "-") return 5;
  if (v === "*" || v === "/" || v === "%") return 6;
  return 0;
}

function printAst(a: Ast): string {
  switch (a.k) {
    case "Str": case "Num": case "Bool": return a.raw;
    case "Null": return "null";
    case "Raw": return a.code;
    case "Ref": return a.name;
    case "Member": return `${asOperand(printAst(a.obj))}.${a.field}`;
    case "Index": return `${asOperand(printAst(a.obj))}[${printAst(a.index)}]`;
    case "Call": return `${a.name}(${a.args.map(printAst).join(", ")})`;
    case "Named": return `${a.key}: ${printAst(a.value)}`;
    case "Arr": return `[${a.els.map(printAst).join(", ")}]`;
    case "Obj": return `{${a.entries.map(([k, v]) => `${k}: ${printAst(v)}`).join(", ")}}`;
    case "Unary": return `${a.op}${asOperand(printAst(a.operand))}`;
    case "Binary": return `(${printAst(a.left)} ${a.op} ${printAst(a.right)})`;
    case "Ternary": return `(${printAst(a.cond)} ? ${printAst(a.then)} : ${printAst(a.else)})`;
  }
}

function asOperand(s: string): string {
  if (/^[A-Za-z_$@][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[[^\]]*\])*$/.test(s)) return s;
  return `(${s})`;
}

function isStringish(a: Ast): boolean {
  if (a.k === "Str") return true;
  if (a.k === "Binary") return a.op === "+" && (isStringish(a.left) || isStringish(a.right));
  if (a.k === "Ternary") return isStringish(a.then) || isStringish(a.else);
  return false;
}
function isConcat(a: Ast): boolean {
  return a.k === "Binary" && a.op === "+" && (isStringish(a.left) || isStringish(a.right));
}

function refsOf(a: Ast): Set<string> {
  const out = new Set<string>();
  const walk = (x: Ast) => {
    switch (x.k) {
      case "Ref": out.add(x.name); break;
      case "Call": for (const arg of x.args) walk(arg); break;
      case "Named": walk(x.value); break;
      case "Member": walk(x.obj); break;
      case "Index": walk(x.obj); walk(x.index); break;
      case "Unary": walk(x.operand); break;
      case "Binary": walk(x.left); walk(x.right); break;
      case "Ternary": walk(x.cond); walk(x.then); walk(x.else); break;
      case "Arr": for (const e of x.els) walk(e); break;
      case "Obj": for (const [, v] of x.entries) walk(v); break;
    }
  };
  walk(a);
  return out;
}

function containsComponentCall(a: Ast, names: Set<string>): boolean {
  let found = false;
  const walk = (x: Ast) => {
    if (found) return;
    switch (x.k) {
      case "Call":
        if (!x.name.startsWith("@") && names.has(x.name)) { found = true; return; }
        for (const arg of x.args) walk(arg);
        break;
      case "Named": walk(x.value); break;
      case "Member": walk(x.obj); break;
      case "Index": walk(x.obj); walk(x.index); break;
      case "Unary": walk(x.operand); break;
      case "Binary": walk(x.left); walk(x.right); break;
      case "Ternary": walk(x.cond); walk(x.then); walk(x.else); break;
      case "Arr": for (const e of x.els) walk(e); break;
      case "Obj": for (const [, v] of x.entries) walk(v); break;
    }
  };
  walk(a);
  return found;
}

const BUILDING = new Set([
  "Col", "Series", "Slice", "ScatterSeries", "Point", "SelectItem", "CheckBoxItem", "RadioItem", "SwitchItem",
  "ListItem", "FollowUpItem", "SectionItem", "TabItem", "AccordionItem", "StepsItem", "ChipItem", "OptionCard",
  "SnippetCardItem", "OverviewCardItem", "ContextCardItem", "CompositeCardItem", "VisualCardItem",
]);

interface Stmt { name: string; rhs: string; ast: Ast; component: boolean }

function splitStatements(source: string): Stmt[] | null {
  const out: Stmt[] = [];
  const stack: string[] = [];
  let start = 0;
  const push = (rawStart: number, rawEnd: number) => {
    let a = rawStart, b = rawEnd;
    while (a < b && /\s/.test(source[a])) a++;
    while (b > a && /\s/.test(source[b - 1])) b--;
    if (b <= a) return;
    const text = source.slice(a, b);
    const m = /^([A-Za-z_]\w*)\s*=/.exec(text);
    if (!m) return;
    out.push({ name: m[1], rhs: text.slice(m[0].length).trim(), ast: { k: "Null" }, component: false });
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '"' || c === "'") {
      const q = c;
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === "\\") { j += 2; continue; }
        if (source[j] === q) break;
        j++;
      }
      i = Math.min(j, source.length - 1);
      continue;
    }
    if ("([{".includes(c)) stack.push(c);
    else if (")]}".includes(c)) stack.pop();
    else if (c === "\n" && stack.length === 0) {
      push(start, i);
      start = i + 1;
    }
  }
  push(start, source.length);
  if (out.length === 0) return null;
  try {
    for (const s of out) s.ast = parseAst(s.rhs);
  } catch {
    return null;
  }
  return out;
}

const infoCache = new WeakMap<object, { names: Set<string>; defs: Record<string, any> }>();
function libInfo(lib: any) {
  let cached = infoCache.get(lib);
  if (!cached) {
    const names = new Set<string>(Object.keys(lib.components ?? {}));
    let defs: Record<string, any> = {};
    try {
      const schema = lib.toJSONSchema();
      defs = schema.$defs ?? schema.definitions ?? {};
    } catch { /* ignore */ }
    cached = { names, defs };
    infoCache.set(lib, cached);
  }
  return cached;
}

export function guardQueryValues(source: string, lib: any = openuiChatLibrary): string {
  const stmts = splitStatements(source);
  if (!stmts) return source;
  const info = libInfo(lib);
  const byName = new Map(stmts.map((s) => [s.name, s]));
  const queryNames = new Set(stmts.filter((s) => s.ast.k === "Call" && s.ast.name === "Query").map((s) => s.name));
  if (queryNames.size === 0) return source;
  for (const s of stmts) s.component = containsComponentCall(s.ast, info.names);

  const depsMemo = new Map<string, Set<string>>();
  const visitingDeps = new Set<string>();
  const depsOfStmt = (name: string): Set<string> => {
    const memo = depsMemo.get(name);
    if (memo) return memo;
    if (visitingDeps.has(name)) return new Set();
    visitingDeps.add(name);
    const out = new Set<string>();
    for (const r of refsOf(byName.get(name)?.ast ?? { k: "Null" })) {
      if (queryNames.has(r)) out.add(r);
      else if (byName.has(r)) for (const q of depsOfStmt(r)) out.add(q);
    }
    visitingDeps.delete(name);
    depsMemo.set(name, out);
    return out;
  };
  const depsOf = (a: Ast): Set<string> => {
    const out = new Set<string>();
    for (const r of refsOf(a)) {
      if (queryNames.has(r)) out.add(r);
      else if (byName.has(r)) for (const q of depsOfStmt(r)) out.add(q);
    }
    return out;
  };
  const depends = (a: Ast) => depsOf(a).size > 0;
  const PH = JSON.stringify("—");

  const merge = (arr: string[]) => [...new Set(arr.filter(Boolean))];

  const internalExpr = (a: Ast): string => {
    switch (a.k) {
      case "Str": case "Num": case "Bool": return a.raw;
      case "Null": return "null";
      case "Raw": return a.code;
      case "Ref": return a.name;
      case "Member": return `${asOperand(internalExpr(a.obj))}.${a.field}`;
      case "Index": return `${asOperand(internalExpr(a.obj))}[${internalExpr(a.index)}]`;
      case "Call": {
        const inner = `${a.name}(${a.args.map((x) => internalExpr(x)).join(", ")})`;
        const gs = merge(a.args.map((x) => missingGuard(x)).filter(Boolean) as string[]);
        if (!gs.length) return inner;
        return `(${gs.map((g) => `(${g})`).join(" || ")} ? null : ${inner})`;
      }
      case "Named": return `${a.key}: ${internalExpr(a.value)}`;
      case "Arr": return `[${a.els.map(internalExpr).join(", ")}]`;
      case "Obj": return `{${a.entries.map(([k, v]) => `${k}: ${internalExpr(v)}`).join(", ")}}`;
      case "Unary": {
        const x = internalExpr(a.operand);
        return `(${x} == null ? null : ${a.op}${asOperand(x)})`;
      }
      case "Binary": {
        const L = internalExpr(a.left);
        const R = internalExpr(a.right);
        if (a.op === "||") return `(${L} == null ? null : (${L} || ${R}))`;
        if (a.op === "&&") return `(${L} == null ? null : (${L} && ${R}))`;
        return `(${L} == null || ${R} == null ? null : (${L} ${a.op} ${R}))`;
      }
      case "Ternary": {
        const C = internalExpr(a.cond);
        return `(${C} == null ? null : (${C} ? ${internalExpr(a.then)} : ${internalExpr(a.else)}))`;
      }
    }
  };

  const textOf = (a: Ast): string => {
    if (a.k === "Str" || a.k === "Num" || a.k === "Bool" || a.k === "Raw") return a.k === "Raw" ? a.code : a.raw;
    if (a.k === "Null") return "null";
    if (isConcat(a) && a.k === "Binary") return `(${textOf(a.left)} + ${textOf(a.right)})`;
    if (a.k === "Ternary") {
      const C = internalExpr(a.cond);
      return `((${C}) == null ? ${PH} : ((${C}) ? ${textOf(a.then)} : ${textOf(a.else)}))`;
    }
    if (a.k === "Member" || a.k === "Index" || a.k === "Ref") {
      const V = internalExpr(a);
      return `((${V}) == null ? ${PH} : ${V})`;
    }
    const V = internalExpr(a);
    return `((${V}) == null ? ${PH} : ${V})`;
  };

  function missingGuard(a: Ast, depth = 0): string | null {
    if (!depends(a)) return null;
    if (a.k === "Ref" && depth < 12) {
      const st = byName.get(a.name);
      if (st && !st.component) {
        const inner = missingGuard(st.ast, depth + 1);
        if (inner) return inner;
      }
    }
    if (a.k === "Arr") {
      const parts = a.els.map(missingGuard).filter(Boolean) as string[];
      return parts.length ? parts.map((p) => `(${p})`).join(" || ") : null;
    }
    if (a.k === "Obj") {
      const parts = a.entries.map(([, v]) => missingGuard(v)).filter(Boolean) as string[];
      return parts.length ? parts.map((p) => `(${p})`).join(" || ") : null;
    }
    return `((${internalExpr(a)}) == null)`;
  }

  function queryRootGuards(a: Ast): string[] {
    const paths: string[] = [];
    const walk = (node: Ast): void => {
      const rootOf = (n: Ast): Ast | null => {
        if (n.k === "Ref" && queryNames.has(n.name)) return n;
        if (n.k === "Member") return rootOf(n.obj) ? n : null;
        if (n.k === "Index") return rootOf(n.obj) ? n : null;
        return null;
      };
      const p = rootOf(node);
      if (p) {
        paths.push(`(${printAst(p)}) == null`);
        if (p.k === "Index") walk(p.index);
        return;
      }
      switch (node.k) {
        case "Call": for (const x of node.args) walk(x); break;
        case "Named": walk(node.value); break;
        case "Member": walk(node.obj); break;
        case "Index": walk(node.obj); walk(node.index); break;
        case "Unary": walk(node.operand); break;
        case "Binary": walk(node.left); walk(node.right); break;
        case "Ternary": walk(node.cond); walk(node.then); walk(node.else); break;
        case "Arr": for (const e of node.els) walk(e); break;
        case "Obj": for (const [, v] of node.entries) walk(v); break;
        case "Ref":
          if (queryNames.has(node.name) || byName.has(node.name)) paths.push(`(${node.name}) == null`);
          break;
      }
    };
    walk(a);
    return [...new Set(paths)];
  }

  const propSpecsCache = new Map<string, Array<{ name: string; kind: string }>>();
  function propSpecs(component: string) {
    const cached = propSpecsCache.get(component);
    if (cached) return cached;
    const out: Array<{ name: string; kind: string }> = [];
    const props = info.defs[component]?.properties;
    if (props) {
      for (const [name, raw] of Object.entries(props as Record<string, any>)) {
        const p = raw && typeof raw === "object" ? raw : {};
        const ref = String(p.$ref ?? "");
        let kind = "other";
        if (["src", "url", "href"].includes(name) || /ActionExpression$/.test(ref) || name === "action" || name === "actions" || name === "image") kind = "url";
        else if (Array.isArray(p.enum) && p.enum.every((x: unknown) => typeof x === "string")) kind = "enum";
        else if (p.type === "string") kind = "string";
        else if (p.type === "array") kind = "array";
        else if (p.type === "object") kind = "object";
        out.push({ name, kind });
      }
    }
    propSpecsCache.set(component, out);
    return out;
  }

  const stmtMemo = new Map<string, { code: string; guards: string[]; building: boolean }>();
  const stmtBusy = new Set<string>();

  interface RewriteResult { code: string; guards: string[]; hasNonComponentDep: boolean }

  const processStatement = (name: string): { code: string; guards: string[]; building: boolean } => {
    const memo = stmtMemo.get(name);
    if (memo) return memo;
    const st = byName.get(name)!;
    if (stmtBusy.has(name)) return { code: st.rhs, guards: [], building: false };
    stmtBusy.add(name);
    let result: { code: string; guards: string[]; building: boolean };
    if (!st.component) {
      const code = !depends(st.ast) ? st.rhs : isConcat(st.ast) ? textOf(st.ast) : internalExpr(st.ast);
      result = { code, guards: [], building: false };
    } else {
      const isRoot = name === "root";
      const topCall = st.ast.k === "Call" && info.names.has(st.ast.name) ? st.ast : null;
      const building = topCall ? BUILDING.has(topCall.name) : false;
      const r = rewriteComponentAst(st.ast, { isRoot, building });
      const guards = r.guards;
      const wrapped = !building && !isRoot && guards.length
        ? `(${merge(guards).join(" || ")} ? TextContent(${PH}) : ${r.code})`
        : r.code;
      result = { code: wrapped, guards, building };
    }
    stmtBusy.delete(name);
    stmtMemo.set(name, result);
    return result;
  };

  const rewriteNested = (a: Ast): RewriteResult => {
    switch (a.k) {
      case "Ref": {
        if (queryNames.has(a.name)) return { code: a.name, guards: [], hasNonComponentDep: true };
        const st = byName.get(a.name);
        if (st) {
          if (!st.component) return { code: a.name, guards: [], hasNonComponentDep: depends(a) };
          const topCall = st.ast.k === "Call" && info.names.has(st.ast.name) ? st.ast : null;
          const building = topCall ? BUILDING.has(topCall.name) : false;
          if (building) {
            const r = processStatement(a.name);
            return { code: a.name, guards: r.guards, hasNonComponentDep: false };
          }
          processStatement(a.name);
          return { code: a.name, guards: [], hasNonComponentDep: false };
        }
        return { code: a.name, guards: [], hasNonComponentDep: false };
      }
      case "Call": {
        if (!a.name.startsWith("@") && info.names.has(a.name)) {
          const building = BUILDING.has(a.name);
          const r = rewriteComponentAst(a, { isRoot: false, building });
          if (building) return { code: r.code, guards: r.guards, hasNonComponentDep: false };
          return { code: r.code, guards: [], hasNonComponentDep: false };
        }
        let guards: string[] = [];
        let dep = false;
        const args = a.args.map((arg): Ast => {
          const r = rewriteNested(arg);
          guards = guards.concat(r.guards);
          dep ||= r.hasNonComponentDep;
          if (arg.k === "Named") return { k: "Named", key: arg.key, value: { k: "Raw", code: r.code } };
          return { k: "Raw", code: r.code };
        });
        const noComp = !containsComponentCall(a, info.names);
        return { code: `${a.name}(${args.map(printAst).join(", ")})`, guards, hasNonComponentDep: dep || (noComp && depends(a)) };
      }
      case "Named": {
        const r = rewriteNested(a.value);
        return { code: `${a.key}: ${r.code}`, guards: r.guards, hasNonComponentDep: r.hasNonComponentDep };
      }
      case "Member": {
        const r = rewriteNested(a.obj);
        return { code: `${asOperand(r.code)}.${a.field}`, guards: r.guards, hasNonComponentDep: r.hasNonComponentDep || depends(a) };
      }
      case "Index": {
        const o = rewriteNested(a.obj);
        const x = rewriteNested(a.index);
        return { code: `${asOperand(o.code)}[${x.code}]`, guards: o.guards.concat(x.guards), hasNonComponentDep: o.hasNonComponentDep || x.hasNonComponentDep || depends(a) };
      }
      case "Unary": {
        const r = rewriteNested(a.operand);
        return { code: `${a.op}${asOperand(r.code)}`, guards: r.guards, hasNonComponentDep: r.hasNonComponentDep || depends(a) };
      }
      case "Binary": {
        const l = rewriteNested(a.left);
        const r = rewriteNested(a.right);
        return { code: `(${l.code} ${a.op} ${r.code})`, guards: l.guards.concat(r.guards), hasNonComponentDep: l.hasNonComponentDep || r.hasNonComponentDep };
      }
      case "Ternary": {
        const c = rewriteNested(a.cond);
        const t = rewriteNested(a.then);
        const e = rewriteNested(a.else);
        return { code: `(${c.code} ? ${t.code} : ${e.code})`, guards: c.guards.concat(t.guards, e.guards), hasNonComponentDep: c.hasNonComponentDep || t.hasNonComponentDep || e.hasNonComponentDep };
      }
      case "Arr": {
        let guards: string[] = [];
        let dep = false;
        const els = a.els.map((el) => {
          const r = rewriteNested(el);
          guards = guards.concat(r.guards);
          dep ||= r.hasNonComponentDep;
          return r.code;
        });
        return { code: `[${els.join(", ")}]`, guards, hasNonComponentDep: dep };
      }
      case "Obj": {
        let guards: string[] = [];
        let dep = false;
        const entries = a.entries.map(([k, v]) => {
          const r = rewriteNested(v);
          guards = guards.concat(r.guards);
          dep ||= r.hasNonComponentDep;
          return `${k}: ${r.code}`;
        });
        return { code: `{${entries.join(", ")}}`, guards, hasNonComponentDep: dep };
      }
      default:
        return { code: printAst(a), guards: [], hasNonComponentDep: false };
    }
  };

  function rewriteComponentAst(a: Ast, opts: { isRoot: boolean; building: boolean }): { code: string; guards: string[] } {
    if (a.k !== "Call" || !info.names.has(a.name)) {
      const r = rewriteNested(a);
      return { code: r.code, guards: r.guards };
    }
    const specs = propSpecs(a.name);
    let guards: string[] = [];
    let positional = 0;
    const outArgs = a.args.map((arg): string => {
      let key: string | null = null;
      let valAst: Ast = arg;
      if (arg.k === "Named") {
        key = arg.key;
        valAst = arg.value;
      } else {
        key = specs[positional]?.name ?? null;
        positional++;
      }
      const spec = specs.find((s) => s.name === key);
      const dep = depends(valAst);
      let code: string;
      if (!spec || spec.kind === "string") {
        if (!dep) {
          // Still rewrite any nested component calls (e.g. inside a string-ish expression is rare).
          code = containsComponentCall(valAst, info.names) ? rewriteNested(valAst).code : printAst(valAst);
        } else if (spec?.kind === "string" && !containsComponentCall(valAst, info.names)) {
          code = textOf(valAst);
        } else if (containsComponentCall(valAst, info.names)) {
          const r = rewriteNested(valAst);
          code = r.code;
          guards = guards.concat(r.guards);
          if (r.hasNonComponentDep) {
            const g = missingGuard(valAst);
            if (g) guards.push(g);
          }
        } else {
          // Unknown prop: treat as typed data.
          const g = missingGuard(valAst);
          if (g) guards.push(g);
          code = printAst(valAst);
        }
      } else if (spec.kind === "url") {
        if (dep) {
          const gs = queryRootGuards(valAst);
          if (gs.length) guards = guards.concat(gs);
          else {
            const g = missingGuard(valAst);
            if (g) guards.push(g);
          }
        }
        code = printAst(valAst);
      } else {
        const r = rewriteNested(valAst);
        code = r.code;
        guards = guards.concat(r.guards);
        if (dep && r.hasNonComponentDep) {
          const g = missingGuard(valAst);
          if (g) guards.push(g);
        } else if (dep && !containsComponentCall(valAst, info.names) && spec.kind !== "array" && spec.kind !== "object" && spec.kind !== "other" && spec.kind !== "enum") {
          const g = missingGuard(valAst);
          if (g) guards.push(g);
        }
      }
      return arg.k === "Named" ? `${arg.key}: ${code}` : code;
    });
    const callCode = `${a.name}(${outArgs.join(", ")})`;
    const unique = merge(guards);
    if (!opts.building && !opts.isRoot && unique.length) {
      return { code: `(${unique.map((g) => `(${g})`).join(" || ")} ? TextContent(${PH}) : ${callCode})`, guards: [] };
    }
    return { code: callCode, guards: unique };
  }

  const out: string[] = [];
  for (const s of stmts) {
    if (queryNames.has(s.name)) {
      out.push(`${s.name} = ${s.rhs}`);
      continue;
    }
    const r = processStatement(s.name);
    out.push(`${s.name} = ${r.code}`);
  }
  return out.join("\n") + (source.endsWith("\n") ? "\n" : "");
}
