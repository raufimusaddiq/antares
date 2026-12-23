// Deterministic generator for the unknown-value property tests (P-A/P-B/P-C/P-D).
// Plain code, no dependencies: fixed seeds regenerate the same programs in tests and
// in the one-off stock fixture script.

export type Fill = 0 | 1 | -5 | 7.5 | "x" | true | false;
export const FILLS: readonly Fill[] = [0, 1, -5, 7.5, "x", true, false];
export const SEEDS = [1103, 2207, 3301] as const;
export const PER_SEED = 1000;
export const QUERY_URL = "https://data.example.org/q";
export const QUERY_LINE = `q = Query("public_json", {url: "${QUERY_URL}"}, null)`;

export type Hole = "missing" | "null" | "element" | "pending";

export interface Slot {
  id: string;
  get: string;
  path: (string | number)[];
  kind: "object" | "array";
  type: "number" | "string" | "boolean";
  arr?: string;
  rows?: string;
  field?: string;
}

export const SLOTS: readonly Slot[] = [
  { id: "amount", get: "q.amount", path: ["amount"], kind: "object", type: "number" },
  { id: "label", get: "q.label", path: ["label"], kind: "object", type: "string" },
  { id: "flag", get: "q.flag", path: ["flag"], kind: "object", type: "boolean" },
  { id: "nums1", get: "q.nums[1]", path: ["nums", 1], kind: "array", type: "number", arr: "q.nums" },
  { id: "checks1", get: "q.checks[1]", path: ["checks", 1], kind: "array", type: "boolean", arr: "q.checks" },
  { id: "rowScore", get: "q.rows[1].score", path: ["rows", 1, "score"], kind: "object", type: "number", arr: "q.rows.score", rows: "q.rows", field: "score" },
  { id: "rowReady", get: "q.rows[1].ready", path: ["rows", 1, "ready"], kind: "object", type: "boolean", arr: "q.rows.ready", rows: "q.rows", field: "ready" },
  { id: "rowName", get: "q.rows[1].name", path: ["rows", 1, "name"], kind: "object", type: "string", arr: "q.rows.name", rows: "q.rows", field: "name" },
  { id: "nestedV", get: "q.nested.items[1].v", path: ["nested", "items", 1, "v"], kind: "object", type: "number", arr: "q.nested.items.v", rows: "q.nested.items", field: "v" },
];

export interface GeneratedCase {
  seed: number;
  index: number;
  id: number;
  slot: Slot;
  hole: Hole;
  source: string;
  literalSource: string;
  family: string;
  tag: string;
  aggregate: boolean;
  nullCheck: boolean;
  returns: "scalar" | "array";
}

export function baseData(): any {
  return {
    amount: 4,
    label: "Alpha",
    flag: true,
    code: "AB12",
    person: "Max",
    nums: [5, 7, 15],
    checks: [true, false, true],
    rows: [
      { name: "A", score: 5, ready: true, tag: "x" },
      { name: "B", score: 10, ready: false, tag: "y" },
      { name: "C", score: 15, ready: true, tag: "z" },
    ],
    nested: { items: [{ v: 2 }, { v: 4 }] },
    total: { first: 3, second: 8 },
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function at(value: any, path: (string | number)[]): any {
  let cur = value;
  for (let i = 0; i < path.length - 1; i++) cur = cur[path[i]];
  return cur;
}

export function dataWithHole(slot: Slot, hole: Hole): any | null {
  if (hole === "pending") return null;
  const data = clone(baseData());
  const parent = at(data, slot.path);
  const last = slot.path[slot.path.length - 1];
  if (hole === "missing") {
    if (typeof last === "string") delete parent[last];
    else parent[last] = undefined;
  } else {
    parent[last] = null;
  }
  return data;
}

export function dataWithFill(slot: Slot, fill: Fill): any {
  const data = clone(baseData());
  const parent = at(data, slot.path);
  parent[slot.path[slot.path.length - 1]] = fill;
  return data;
}

export function openuiLiteral(value: any): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return "[" + value.map(openuiLiteral).join(", ") + "]";
  return "{" + Object.entries(value).map(([k, v]) => `${k}: ${openuiLiteral(v)}`).join(", ") + "}";
}

function rngOf(seed: number, index: number) {
  let a = (seed * 2654435761 + index * 1013904223 + 0x9e3779b9) >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, list: readonly T[]): T {
  return list[Math.floor(rng() * list.length) % list.length];
}

interface Draft {
  body: string[];
  family: string;
  tag: string;
  aggregate?: boolean;
  nullCheck?: boolean;
  returns?: "scalar" | "array";
}

interface ScalarExpr {
  expr: string;
  tag: string;
  aggregate?: boolean;
  nullCheck?: boolean;
}

function scalarExprPool(A: string, type: Slot["type"]): ScalarExpr[] {
  const pool: ScalarExpr[] = [
    { expr: A, tag: "direct" },
    { expr: `"Out: " + (${A})`, tag: "concat" },
    { expr: `(${A}) + 2`, tag: "op:+" },
    { expr: `2 + (${A})`, tag: "op:+r" },
    { expr: `(${A}) - 2`, tag: "op:-" },
    { expr: `(${A}) * 2`, tag: "op:*" },
    { expr: `(${A}) / 2`, tag: "op:/" },
    { expr: `(${A}) % 3`, tag: "op:%" },
    { expr: `(${A}) == 0`, tag: "op:==" },
    { expr: `(${A}) != 0`, tag: "op:!=" },
    { expr: `(${A}) > 0`, tag: "op:>" },
    { expr: `(${A}) < 0`, tag: "op:<" },
    { expr: `(${A}) >= 0`, tag: "op:>=" },
    { expr: `(${A}) <= 0`, tag: "op:<=" },
    { expr: `(${A}) && "yes"`, tag: "op:&&" },
    { expr: `(${A}) || "fallback"`, tag: "op:||", nullCheck: true },
    { expr: `!(${A})`, tag: "op:!" },
    { expr: `-(${A})`, tag: "op:neg" },
    { expr: `(${A}) ? "yes" : "no"`, tag: "op:?" },
    { expr: `"Val: " + (${A})`, tag: "op:str+" },
    { expr: `(${A}) == null ? "empty" : "set"`, tag: "null:eq", nullCheck: true },
    { expr: `(${A}) != null ? "set" : "empty"`, tag: "null:ne", nullCheck: true },
    { expr: `(${A}) == null`, tag: "null:eqbool", nullCheck: true },
    { expr: `null == (${A})`, tag: "null:eqrev", nullCheck: true },
    { expr: `(${A}) != null`, tag: "null:nebool", nullCheck: true },
    { expr: `true ? "yes" : (${A})`, tag: "branch:then" },
    { expr: `false ? (${A}) : "no"`, tag: "branch:else" },
    { expr: `@Round(${A}, 1)`, tag: "bi:Round" },
    { expr: `@Round(${A})`, tag: "bi:Round0" },
    { expr: `@Abs(${A})`, tag: "bi:Abs" },
    { expr: `@Floor(${A})`, tag: "bi:Floor" },
    { expr: `@Ceil(${A})`, tag: "bi:Ceil" },
    { expr: `@First([${A}, 9])`, tag: "bi:First" },
    { expr: `@Last([${A}, 9])`, tag: "bi:Last" },
    { expr: `@First([9, ${A}])`, tag: "bi:FirstSkip" },
    { expr: `@Last([9, ${A}])`, tag: "bi:LastSkip" },
    { expr: `@Count([${A}, 9])`, tag: "bi:Count" },
    { expr: `@Sum([${A}, 9])`, tag: "bi:Sum", aggregate: true },
    { expr: `@Avg([${A}, 9])`, tag: "bi:Avg", aggregate: true },
    { expr: `@Min([${A}, 9])`, tag: "bi:Min", aggregate: true },
    { expr: `@Max([${A}, 9])`, tag: "bi:Max", aggregate: true },
    { expr: `"E: " + @Each([${A}, 9], n, "V " + n)`, tag: "bi:Each" },
  ];
  if (type === "string") {
    pool.push(
      { expr: `(${A}).length`, tag: "mem:length" },
      { expr: `"Len: " + (${A}).length`, tag: "mem:lenText" },
      { expr: `(${A})[0]`, tag: "idx:string" },
      { expr: `"First: " + (${A})[0]`, tag: "idx:stringText" },
      { expr: `(${A})[1]`, tag: "idx:string1" },
    );
  }
  return pool;
}

function rowSelectExprs(slot: Slot): ScalarExpr[] {
  const out: ScalarExpr[] = [];
  const A = slot.get;
  if (slot.arr) {
    out.push(
      { expr: `@First(${slot.arr})`, tag: "sel:FirstArr" },
      { expr: `@Last(${slot.arr})`, tag: "sel:LastArr" },
      { expr: `@Count(${slot.arr})`, tag: "sel:CountArr" },
      { expr: `(${slot.arr}).length`, tag: "sel:length" },
      { expr: `"Values: " + ${slot.arr}`, tag: "sel:concatArr" },
    );
  }
  if (slot.rows) {
    out.push(
      { expr: `@First(${slot.rows}).${slot.field}`, tag: "sel:FirstRow" },
      { expr: `@Last(${slot.rows}).${slot.field}`, tag: "sel:LastRow" },
      { expr: `${slot.rows}[0].${slot.field}`, tag: "sel:Row0" },
      { expr: `@Count(${slot.rows})`, tag: "sel:CountRows" },
      { expr: `${slot.rows}.${slot.field}[0]`, tag: "sel:otherMember" },
    );
    if (slot.rows === "q.rows") {
      out.push(
        { expr: `${slot.rows}[2].${slot.field}`, tag: "sel:Row2" },
        { expr: `@First(${slot.rows}).name`, tag: "sel:FirstOther" },
      );
    } else {
      out.push({ expr: `q.nested.items[0].v`, tag: "sel:FirstOther" });
    }
  }
  if (slot.id === "nums1") {
    out.push(
      { expr: `q.nums[0]`, tag: "idx:num0" },
      { expr: `q.nums[2]`, tag: "idx:num2" },
      { expr: `q.nums[0] + q.nums[2]`, tag: "idx:numSum" },
      { expr: `@First(q.nums)`, tag: "sel:FirstNums" },
      { expr: `@Last(q.nums)`, tag: "sel:LastNums" },
    );
  }
  if (slot.id === "checks1") {
    out.push(
      { expr: `q.checks[0]`, tag: "idx:chk0" },
      { expr: `q.checks[2]`, tag: "idx:chk2" },
      { expr: `@First(q.checks)`, tag: "sel:FirstChecks" },
      { expr: `@Last(q.checks)`, tag: "sel:LastChecks" },
    );
  }
  if (slot.id === "nestedV") {
    out.push(
      { expr: `q.nested.items[0].v`, tag: "sel:Nested0" },
      { expr: `q.nested.items.length`, tag: "sel:NestedLen" },
    );
  }
  if (slot.type !== "string") out.push({ expr: `"Name: " + q.label`, tag: "sel:otherField" });
  else out.push({ expr: `q.amount + 1`, tag: "sel:otherNum" });
  void A;
  return out;
}

function arrayExprPool(slot: Slot): ScalarExpr[] {
  const out: ScalarExpr[] = [];
  if (!slot.arr) return out;
  const ARR = slot.arr;
  out.push(
    { expr: `@Sum(${ARR})`, tag: "agg:Sum", aggregate: true },
    { expr: `@Avg(${ARR})`, tag: "agg:Avg", aggregate: true },
    { expr: `@Min(${ARR})`, tag: "agg:Min", aggregate: true },
    { expr: `@Max(${ARR})`, tag: "agg:Max", aggregate: true },
    { expr: `@Count(${ARR})`, tag: "agg:Count" },
    { expr: `@First(${ARR})`, tag: "agg:First" },
    { expr: `@Last(${ARR})`, tag: "agg:Last" },
    { expr: `@Round(${ARR}, 1)`, tag: "agg:Round" },
    { expr: `@Abs(${ARR})`, tag: "agg:Abs" },
    { expr: `@Floor(${ARR})`, tag: "agg:Floor" },
    { expr: `@Ceil(${ARR})`, tag: "agg:Ceil" },
    { expr: `@Count(@Each(${ARR}, n, n))`, tag: "agg:EachCount" },
  );
  if (slot.rows && slot.field) {
    const R = slot.rows;
    const F = slot.field;
    let operators: [string, string][] = [["==", "true"], ["!=", "true"], [">", "0"], ["<", "10"], [">=", "5"], ["<=", "10"]];
    if (slot.type === "string") operators = [["==", "\"x\""], ["!=", "\"x\""], ["contains", "\"B\""], ["contains", "\"x\""]];
    if (slot.type === "number") operators.push(["contains", "\"1\""]);
    out.push(
      { expr: `@Count(@Sort(${R}, "${F}", "asc"))`, tag: "flt:SortAsc", aggregate: true },
      { expr: `@Count(@Sort(${R}, "${F}", "desc"))`, tag: "flt:SortDesc", aggregate: true },
      { expr: `@Count(@Filter(${R}, "${F}", "==", null))`, tag: "flt:FilterNull", aggregate: true, nullCheck: true },
      { expr: `@Count(@Filter(${R}, "${F}", "!=", null))`, tag: "flt:FilterNotNull", aggregate: true, nullCheck: true },
    );
    for (const [op, val] of operators) {
      out.push({ expr: `@Count(@Filter(${R}, "${F}", "${op}", ${val}))`, tag: `flt:Filter:${op}`, aggregate: true });
    }
    out.push({ expr: `@Filter(${R}, "${F}", "==", null)`, tag: "flt:RawFilterNull", aggregate: true, nullCheck: true });
  }
  return out;
}

function scalarContext(rng: () => number, e: ScalarExpr): Draft {
  const kind = pick(rng, ["text", "textContent", "metric", "strike", "table", "alias"] as const);
  const expr = e.expr;
  if (kind === "alias") {
    return {
      body: ["root = Card([x])", `x = TextContent("Out: " + (${expr}))`],
      family: "text",
      tag: "ctx:alias:" + e.tag,
      aggregate: e.aggregate,
      nullCheck: e.nullCheck,
      returns: "scalar",
    };
  }
  if (kind === "text") {
    return {
      body: ["root = Card([x])", `x = TextContent("Out: " + (${expr}))`],
      family: "text",
      tag: "ctx:text:" + e.tag,
      aggregate: e.aggregate,
      nullCheck: e.nullCheck,
      returns: "scalar",
    };
  }
  if (kind === "textContent") {
    return {
      body: ["root = Card([x])", `x = Text("text", "Out: " + (${expr}), "sub")`],
      family: "text",
      tag: "ctx:Text:" + e.tag,
      aggregate: e.aggregate,
      nullCheck: e.nullCheck,
      returns: "scalar",
    };
  }
  if (kind === "metric") {
    return {
      body: [
        "root = Card([o])",
        "o = OverviewCardBlock([o1, o2])",
        `o1 = OverviewCardItem("k1", Text("text", "Title"), MetricIndicatorInline("Out: " + (${expr}), "sub"))`,
        'o2 = OverviewCardItem("k2", Text("text", "Other"), MetricIndicatorInline("1", "sub"))',
      ],
      family: "metric",
      tag: "ctx:metric:" + e.tag,
      aggregate: e.aggregate,
      nullCheck: e.nullCheck,
      returns: "scalar",
    };
  }
  if (kind === "strike") {
    return {
      body: ["root = Card([m])", `m = MetricIndicatorWithStrikethrough("Out: " + (${expr}), "sub")`],
      family: "metric",
      tag: "ctx:strike:" + e.tag,
      aggregate: e.aggregate,
      nullCheck: e.nullCheck,
      returns: "scalar",
    };
  }
  return {
    body: ["root = Card([tbl])", `tbl = Table([Col("Data", ["Out: " + (${expr})]), Col("Fixed", ["A", "B"])])`],
    family: "table",
    tag: "ctx:tableScalar:" + e.tag,
    aggregate: e.aggregate,
    nullCheck: e.nullCheck,
    returns: "scalar",
  };
}

function arrayContext(rng: () => number, slot: Slot, e: ScalarExpr): Draft {
  const kind = pick(rng, ["text", "metric", "table", "maplist", "shareChart", "seriesChart", "wholeConcat", "action"] as const);
  const expr = e.expr;
  if (kind === "text" || kind === "metric") {
    return {
      body: ["root = Card([x])", `x = TextContent("Out: " + (${expr}))`],
      family: kind,
      tag: "ctx:" + kind + ":" + e.tag,
      aggregate: e.aggregate,
      nullCheck: e.nullCheck,
      returns: e.tag.startsWith("agg:") && /^@(Sum|Avg|Min|Max|Round|Abs|Floor|Ceil)/.test(expr) ? "array" : "scalar",
    };
  }
  if (kind === "table") {
    return {
      body: ["root = Card([tbl])", `tbl = Table([Col("Data", ${expr}), Col("Fixed", [1, 2, 3])])`],
      family: "table",
      tag: "ctx:table:" + e.tag,
      aggregate: e.aggregate,
      nullCheck: e.nullCheck,
      returns: "array",
    };
  }
  if (kind === "wholeConcat" && slot.arr) {
    return {
      body: ["root = Card([x])", `x = TextContent("Values: " + ${slot.arr})`],
      family: "text",
      tag: "ctx:wholeConcat",
      aggregate: false,
      nullCheck: false,
      returns: "scalar",
    };
  }
  if (kind === "action") {
    return {
      body: [
        "root = Card([b])",
        `b = Buttons([Button("Ask", @ToAssistant("Ask " + (${expr}))), Button("Keep", @ToAssistant("Keep"))])`,
      ],
      family: "action",
      tag: "ctx:action:" + e.tag,
      aggregate: e.aggregate,
      nullCheck: e.nullCheck,
      returns: "scalar",
    };
  }
  if (kind === "shareChart" && slot.rows && slot.field) {
    const chart = pick(rng, ["PieChart", "RadialChart", "SingleStackedBarChart"] as const);
    const labels = "q.rows.name";
    const values = slot.field === "score" ? "q.rows.score"
      : slot.field === "ready" ? "[q.rows[0].ready ? 1 : 0, q.rows[1].ready ? 1 : 0, q.rows[2].ready ? 1 : 0]"
      : "q.rows.score";
    return {
      body: ["root = Card([c])", `c = ${chart}(${labels}, ${values})`],
      family: "chart:share",
      tag: "ctx:" + chart,
      aggregate: true,
      nullCheck: false,
      returns: "scalar",
    };
  }
  if (kind === "shareChart" && slot.arr) {
    const chart = pick(rng, ["PieChart", "RadialChart", "SingleStackedBarChart"] as const);
    const labels = slot.id === "nums1" || slot.id === "checks1" ? '["A", "B", "C"]' : '["A", "B"]';
    return {
      body: ["root = Card([c])", `c = ${chart}(${labels}, ${slot.arr})`],
      family: "chart:share",
      tag: "ctx:" + chart + ":arr",
      aggregate: true,
      nullCheck: false,
      returns: "scalar",
    };
  }
  if (kind === "seriesChart" && slot.rows && slot.field) {
    const chart = pick(rng, ["BarChart", "LineChart", "AreaChart", "HorizontalBarChart", "RadarChart"] as const);
    const values = slot.field === "score" ? "q.rows.score"
      : slot.field === "ready" ? "[q.rows[0].ready ? 1 : 0, q.rows[1].ready ? 1 : 0, q.rows[2].ready ? 1 : 0]"
      : "[1, 2, 3]";
    return {
      body: ["root = Card([c])", `c = ${chart}(q.rows.name, [Series("Cost", ${values})])`],
      family: "chart:series",
      tag: "ctx:" + chart + ":" + slot.field,
      aggregate: false,
      nullCheck: false,
      returns: "scalar",
    };
  }
  if (kind === "seriesChart" && slot.arr) {
    const chart = pick(rng, ["BarChart", "LineChart", "AreaChart", "HorizontalBarChart", "RadarChart"] as const);
    return {
      body: ["root = Card([c])", `c = ${chart}(["A", "B", "C"], [Series("Cost", ${slot.arr})])`],
      family: "chart:series",
      tag: "ctx:" + chart + ":arr",
      aggregate: false,
      nullCheck: false,
      returns: "scalar",
    };
  }
  return {
    body: ["root = Card([l])", `l = ListBlock(@Each(${slot.arr}, n, ListItem("Item", "Value " + n)))`],
    family: "list",
    tag: "ctx:list:" + e.tag,
    aggregate: e.aggregate,
    nullCheck: e.nullCheck,
    returns: "scalar",
  };
}

function listForSlot(slot: Slot, withAction: boolean): Draft {
  const item = (title: string, subtitle: string, actionExpr?: string) => {
    if (!withAction) return `ListItem(${title}, ${subtitle})`;
    const a = actionExpr ?? '"Ask"';
    return `ListItem(${title}, ${subtitle}, null, "Ask", @ToAssistant("Ask " + (${a})))`;
  };
  if (slot.rows && slot.field) {
    const sub = slot.field === "score" ? '"Score " + r.score'
      : slot.field === "ready" ? 'r.ready ? "Ready" : "Not ready"'
      : '"Row"';
    const actionExpr = slot.field === "score" ? "r.score" : slot.field === "ready" ? 'r.ready ? "yes" : "no"' : "r.name";
    return {
      body: ["root = Card([l])", `l = ListBlock(@Each(q.rows, r, ${item("r.name", sub, actionExpr)}))`],
      family: withAction ? "list:action" : "list",
      tag: "list:rows:" + slot.field,
      aggregate: slot.field === "score",
      nullCheck: false,
      returns: "scalar",
    };
  }
  if (slot.id === "nums1") {
    return {
      body: ["root = Card([l])", `l = ListBlock(@Each(q.nums, n, ${item('"N " + n', '"Row"', "n")}))`],
      family: withAction ? "list:action" : "list",
      tag: "list:nums",
      aggregate: false,
      nullCheck: false,
      returns: "scalar",
    };
  }
  if (slot.id === "checks1") {
    return {
      body: ["root = Card([l])", `l = ListBlock(@Each(q.checks, f, ${item('f ? "Paid" : "Not paid"', '"Row"', "f")}))`],
      family: withAction ? "list:action" : "list",
      tag: "list:checks",
      aggregate: false,
      nullCheck: false,
      returns: "scalar",
    };
  }
  if (slot.id === "nestedV") {
    return {
      body: ["root = Card([l])", `l = ListBlock(@Each(q.nested.items, it, ${item('"V " + it.v', '"Row"', "it.v")}))`],
      family: withAction ? "list:action" : "list",
      tag: "list:nested",
      aggregate: false,
      nullCheck: false,
      returns: "scalar",
    };
  }
  const A = slot.get;
  return {
    body: ["root = Card([l])", `l = ListBlock(@Each([${A}, 9], v, ${item('"V " + v', '"Row"', "v")}))`],
    family: withAction ? "list:action" : "list",
    tag: "list:scalar:" + slot.type,
    aggregate: false,
    nullCheck: false,
    returns: "scalar",
  };
}

function buildCase(seed: number, index: number): GeneratedCase {
  const rng = rngOf(seed, index);
  const slot = SLOTS[(index + seed) % SLOTS.length];
  const holes: Hole[] = slot.kind === "array" ? ["element", "pending"] : ["missing", "null", "pending"];
  const hole = holes[(index + seed + Math.floor(index / SLOTS.length)) % holes.length];
  const familyIndex = (index + seed * 3) % 14;
  const A = slot.get;
  let draft: Draft;
  switch (familyIndex) {
    case 0: {
      const e = pick(rng, scalarExprPool(A, slot.type).slice(0, 27));
      draft = scalarContext(rng, e);
      break;
    }
    case 1: {
      const e = pick(rng, scalarExprPool(A, slot.type));
      draft = scalarContext(rng, e);
      break;
    }
    case 2:
    case 3: {
      const pool = rowSelectExprs(slot);
      const e = pool.length > 0 ? pick(rng, pool) : scalarExprPool(A, slot.type)[1];
      draft = scalarContext(rng, e);
      break;
    }
    case 4:
    case 5: {
      const pool = arrayExprPool(slot);
      if (pool.length > 0) draft = arrayContext(rng, slot, pick(rng, pool));
      else draft = scalarContext(rng, scalarExprPool(A, slot.type)[1]);
      break;
    }
    case 6: {
      draft = listForSlot(slot, false);
      break;
    }
    case 7: {
      draft = listForSlot(slot, true);
      break;
    }
    case 8: {
      const pool = arrayExprPool(slot);
      if (slot.arr) draft = arrayContext(rng, slot, pool[0] ?? { expr: `@Count(${slot.arr})`, tag: "agg:Count" });
      else draft = scalarContext(rng, scalarExprPool(A, slot.type)[1]);
      break;
    }
    case 9: {
      const e = pick(rng, scalarExprPool(A, slot.type));
      const kind = pick(rng, ["action", "actionContext", "actionPlan", "actionList", "form"] as const);
      if (kind === "action") {
        draft = { body: ["root = Card([b])", `b = Buttons([Button("Ask", @ToAssistant("Ask " + (${e.expr}))), Button("Keep", @ToAssistant("Keep"))])`], family: "action", tag: "act:" + e.tag, aggregate: e.aggregate, nullCheck: e.nullCheck, returns: "scalar" };
      } else if (kind === "actionContext") {
        draft = { body: ["root = Card([b])", `b = Buttons([Button("Ask", @ToAssistant("Ask", {id: ${e.expr}})), Button("Keep", @ToAssistant("Keep"))])`], family: "action", tag: "actCtx:" + e.tag, aggregate: e.aggregate, nullCheck: e.nullCheck, returns: "scalar" };
      } else if (kind === "actionPlan") {
        draft = { body: ["root = Card([b])", `b = Buttons([Button("Ask", Action([@ToAssistant("Ask " + (${e.expr})), @OpenUrl("https://example.com/" + (${e.expr}))])), Button("Keep", @ToAssistant("Keep"))])`], family: "action", tag: "actPlan:" + e.tag, aggregate: e.aggregate, nullCheck: e.nullCheck, returns: "scalar" };
      } else if (kind === "actionList") {
        draft = { body: ["root = Card([l])", `l = ListBlock([ListItem("Row", "Detail", null, "Ask", @ToAssistant("Ask " + (${e.expr})))] )`], family: "action", tag: "actList:" + e.tag, aggregate: e.aggregate, nullCheck: e.nullCheck, returns: "scalar" };
      } else {
        draft = { body: ["root = Card([f])", `f = Form("f", Buttons([Button("Send", @ToAssistant("Send " + (${e.expr})))]), [])`], family: "action", tag: "actForm:" + e.tag, aggregate: e.aggregate, nullCheck: e.nullCheck, returns: "scalar" };
      }
      break;
    }
    case 10: {
      if (slot.kind === "object") {
        const e = pick(rng, [
          { expr: "alias", tag: "alias:direct" },
          { expr: '"Out: " + alias', tag: "alias:concat" },
          { expr: "alias + 2", tag: "alias:+" },
          { expr: 'alias ? "yes" : "no"', tag: "alias:cond" },
          { expr: "@Round(alias, 1)", tag: "alias:Round" },
          { expr: 'alias == null ? "empty" : "set"', tag: "alias:null", nullCheck: true },
        ] as ScalarExpr[]);
        draft = { body: ["root = Card([x])", `x = TextContent("Out: " + (${e.expr}))`, `alias = ${A}`], family: "named", tag: e.tag, aggregate: false, nullCheck: e.nullCheck, returns: "scalar" };
      } else if (slot.arr) {
        draft = { body: ["root = Card([x])", `x = TextContent("Out: " + @Count(alias))`, `alias = ${slot.arr}`], family: "named", tag: "alias:CountArr", aggregate: false, nullCheck: false, returns: "scalar" };
      } else draft = scalarContext(rng, scalarExprPool(A, slot.type)[1]);
      break;
    }
    case 11: {
      draft = {
        body: ["root = Card([c])", `c = Carousel([[TextContent("A " + (${A})), TextContent("A2")], [TextContent("B"), TextContent("B2")]], "card")`],
        family: "carousel",
        tag: "carousel",
        aggregate: false,
        nullCheck: false,
        returns: "scalar",
      };
      break;
    }
    case 12: {
      const e = pick(rng, scalarExprPool(A, slot.type));
      draft = {
        body: [
          "root = Card([keep, x])",
          'keep = TextContent("Length: " + code.length + ", Initial: " + person[0])',
          `x = TextContent("Out: " + (${e.expr}))`,
          'code = "AB12"',
          'person = "Max"',
        ],
        family: "text",
        tag: "namedKeeps:" + e.tag,
        aggregate: e.aggregate,
        nullCheck: e.nullCheck,
        returns: "scalar",
      };
      break;
    }
    default: {
      if (slot.arr && slot.id !== "rowReady" && slot.id !== "checks1") {
        draft = { body: ["root = Card([x])", `x = TextContent("Values: " + ${slot.arr})`], family: "text", tag: "wholeConcat:" + slot.id, aggregate: false, nullCheck: false, returns: "scalar" };
      } else if (slot.type === "string") {
        const e = pick(rng, [
          { expr: `"Len: " + (${A}).length`, tag: "mem:length" },
          { expr: `"First: " + (${A})[0]`, tag: "idx:string" },
          { expr: `"Out: " + (${A})`, tag: "concat" },
        ] as ScalarExpr[]);
        draft = { body: ["root = Card([x])", `x = TextContent("Out: " + (${e.expr}))`], family: "text", tag: e.tag, aggregate: false, nullCheck: false, returns: "scalar" };
      } else {
        draft = scalarContext(rng, pick(rng, scalarExprPool(A, slot.type)));
      }
    }
  }

  const source = [...draft.body, QUERY_LINE].join("\n");
  const literalSource = [...draft.body, `q = ${openuiLiteral(baseData())}`].join("\n");
  return {
    seed,
    index,
    id: seed * 100000 + index,
    slot,
    hole,
    source,
    literalSource,
    family: draft.family,
    tag: draft.tag,
    aggregate: !!draft.aggregate,
    nullCheck: !!draft.nullCheck,
    returns: draft.returns ?? "scalar",
  };
}

export function generateCase(seed: number, index: number): GeneratedCase {
  return buildCase(seed, index);
}

export function generateCases(): GeneratedCase[] {
  const out: GeneratedCase[] = [];
  for (const seed of SEEDS) for (let i = 0; i < PER_SEED; i++) out.push(buildCase(seed, i));
  return out;
}