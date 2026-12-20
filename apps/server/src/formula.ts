// An interpreted expression language for database formulas. User input is only ever parsed
// into this AST and walked, never handed to eval, and regular expressions are left out on
// purpose: a bad pattern could hang the server.

export type FormulaValue = string | number | boolean | Date | null | FormulaValue[];

export class FormulaError extends Error {}

type Node =
  | { kind: "literal"; value: FormulaValue }
  | { kind: "list"; items: Node[] }
  | { kind: "name"; name: string }
  | { kind: "unary"; op: string; operand: Node }
  | { kind: "binary"; op: string; left: Node; right: Node }
  | { kind: "ternary"; test: Node; then: Node; otherwise: Node }
  | { kind: "call"; name: string; args: Node[] };

interface Token {
  type: "number" | "string" | "name" | "op" | "end";
  value: string;
}

const MAX_LENGTH = 20_000;
const MAX_DEPTH = 200;
const MAX_STEPS = 200_000;
const MAX_LIST = 10_000;
const TWO_CHAR_OPS = new Set(["==", "!=", ">=", "<=", "&&", "||"]);
const ONE_CHAR_OPS = new Set("+-*/%^<>!?:(),.[]".split(""));
const INFIX_WORDS = new Map([
  ["and", "&&"],
  ["or", "||"],
]);

function tokenize(source: string): Token[] {
  if (source.length > MAX_LENGTH) throw new FormulaError("Formula is too long");
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (/\s/.test(c)) {
      i += 1;
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
      const start = i;
      while (/[0-9.]/.test(source[i] ?? "")) i += 1;
      if (/[eE]/.test(source[i] ?? "") && /[0-9+-]/.test(source[i + 1] ?? "")) {
        i += 2;
        while (/[0-9]/.test(source[i] ?? "")) i += 1;
      }
      tokens.push({ type: "number", value: source.slice(start, i) });
    } else if (c === '"' || c === "“" || c === "'") {
      const close = c === "“" ? "”" : c;
      let value = "";
      i += 1;
      while (i < source.length && source[i] !== close) {
        if (source[i] === "\\" && i + 1 < source.length) {
          const next = source[i + 1]!;
          value += next === "n" ? "\n" : next === "t" ? "\t" : next;
          i += 2;
        } else {
          value += source[i];
          i += 1;
        }
      }
      if (i >= source.length) throw new FormulaError("Text is missing its closing quote");
      i += 1;
      tokens.push({ type: "string", value });
    } else if (/[\p{L}_]/u.test(c)) {
      const start = i;
      while (/[\p{L}\p{N}_]/u.test(source[i] ?? "")) i += 1;
      tokens.push({ type: "name", value: source.slice(start, i) });
    } else if (TWO_CHAR_OPS.has(source.slice(i, i + 2))) {
      tokens.push({ type: "op", value: source.slice(i, i + 2) });
      i += 2;
    } else if (ONE_CHAR_OPS.has(c)) {
      tokens.push({ type: "op", value: c });
      i += 1;
    } else {
      throw new FormulaError(`Unexpected character "${c}"`);
    }
  }
  tokens.push({ type: "end", value: "" });
  return tokens;
}

const BINARY_PRECEDENCE = new Map([
  ["||", 1],
  ["&&", 2],
  ["==", 3],
  ["!=", 3],
  ["<", 4],
  ["<=", 4],
  [">", 4],
  [">=", 4],
  ["+", 5],
  ["-", 5],
  ["*", 6],
  ["/", 6],
  ["%", 6],
  ["^", 7],
]);

class Parser {
  private index = 0;
  private depth = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): Node {
    const node = this.expression();
    if (this.peek().type !== "end") throw new FormulaError(`Unexpected "${this.peek().value}"`);
    return node;
  }

  private peek(): Token {
    return this.tokens[this.index]!;
  }

  private isOp(value: string): boolean {
    const token = this.peek();
    return token.type === "op" && token.value === value;
  }

  private expect(value: string): void {
    if (!this.isOp(value)) throw new FormulaError(`Expected "${value}"`);
    this.index += 1;
  }

  private nested<T>(parse: () => T): T {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) throw new FormulaError("Formula is nested too deeply");
    const result = parse();
    this.depth -= 1;
    return result;
  }

  private expression(): Node {
    return this.nested(() => {
      const test = this.binary(1);
      if (!this.isOp("?")) return test;
      this.index += 1;
      const then = this.expression();
      this.expect(":");
      return { kind: "ternary", test, then, otherwise: this.expression() };
    });
  }

  private binary(minimum: number): Node {
    let left = this.unary();
    for (;;) {
      const token = this.peek();
      // "and" and "or" are operators only here, between values, so and(a, b) still reads as a call.
      const op = token.type === "op" ? token.value : token.type === "name" ? INFIX_WORDS.get(token.value) : undefined;
      const precedence = op === undefined ? undefined : BINARY_PRECEDENCE.get(op);
      if (op === undefined || precedence === undefined || precedence < minimum) return left;
      this.index += 1;
      // Exponents read right to left: 2 ^ 3 ^ 2 is 2 ^ 9.
      const right = this.binary(op === "^" ? precedence : precedence + 1);
      left = { kind: "binary", op, left, right };
    }
  }

  private unary(): Node {
    const token = this.peek();
    const notWord = token.type === "name" && token.value === "not" && this.tokens[this.index + 1]?.value !== "(";
    if (notWord || this.isOp("!") || this.isOp("-") || this.isOp("+")) {
      const op = notWord ? "!" : token.value;
      this.index += 1;
      return this.nested(() => ({ kind: "unary", op, operand: this.unary() }));
    }
    return this.postfix();
  }

  // value.fn(a) is the same call as fn(value, a), the method style Notion's formulas use.
  private postfix(): Node {
    let node = this.primary();
    while (this.isOp(".")) {
      this.index += 1;
      const token = this.peek();
      if (token.type !== "name") throw new FormulaError("Expected a function name after the dot");
      this.index += 1;
      const args = this.isOp("(") ? this.args() : [];
      node = { kind: "call", name: token.value, args: [node, ...args] };
    }
    return node;
  }

  private args(): Node[] {
    this.expect("(");
    const args: Node[] = [];
    if (!this.isOp(")")) {
      args.push(this.expression());
      while (this.isOp(",")) {
        this.index += 1;
        args.push(this.expression());
      }
    }
    this.expect(")");
    return args;
  }

  private primary(): Node {
    const token = this.peek();
    if (token.type === "number") {
      this.index += 1;
      const value = Number(token.value);
      if (Number.isNaN(value)) throw new FormulaError(`Invalid number "${token.value}"`);
      return { kind: "literal", value };
    }
    if (token.type === "string") {
      this.index += 1;
      return { kind: "literal", value: token.value };
    }
    if (token.type === "name") {
      this.index += 1;
      if (this.isOp("(")) return { kind: "call", name: token.value, args: this.args() };
      if (token.value === "true") return { kind: "literal", value: true };
      if (token.value === "false") return { kind: "literal", value: false };
      if (token.value === "null" || token.value === "empty") return { kind: "literal", value: null };
      return { kind: "name", name: token.value };
    }
    if (this.isOp("(")) {
      this.index += 1;
      const node = this.expression();
      this.expect(")");
      return node;
    }
    if (this.isOp("[")) {
      this.index += 1;
      const items: Node[] = [];
      if (!this.isOp("]")) {
        items.push(this.expression());
        while (this.isOp(",")) {
          this.index += 1;
          items.push(this.expression());
        }
      }
      this.expect("]");
      return { kind: "list", items };
    }
    throw new FormulaError(token.type === "end" ? "Formula ended unexpectedly" : `Unexpected "${token.value}"`);
  }
}

export type ParsedFormula = Node;

export function parseFormula(source: string): ParsedFormula {
  return new Parser(tokenize(source)).parse();
}

const isDate = (value: FormulaValue): value is Date => value instanceof Date;

function isEmpty(value: FormulaValue): boolean {
  if (value === null || value === "" || value === false || value === 0) return true;
  return Array.isArray(value) && value.length === 0;
}

function truthy(value: FormulaValue): boolean {
  return !isEmpty(value);
}

function toNumber(value: FormulaValue): number {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (isDate(value)) return value.getTime();
  if (value === null || value === "") return 0;
  if (typeof value === "string") {
    const parsed = Number(value.replace(/,/g, ""));
    if (!Number.isNaN(parsed)) return parsed;
  }
  throw new FormulaError(`"${display(value)}" isn't a number`);
}

function validDate(date: Date): Date {
  if (Number.isNaN(date.getTime())) throw new FormulaError("That date is out of range");
  return date;
}

function toDate(value: FormulaValue): Date {
  if (isDate(value)) return validDate(value);
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  throw new FormulaError(`"${display(value)}" isn't a date`);
}

const pad = (n: number) => String(n).padStart(2, "0");

export function display(value: FormulaValue): string {
  if (value === null) return "";
  if (isDate(value)) {
    const day = `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;
    const hasTime = value.getUTCHours() !== 0 || value.getUTCMinutes() !== 0;
    return hasTime ? `${day} ${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}` : day;
  }
  if (Array.isArray(value)) return value.map(display).join(", ");
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(10)));
  return String(value);
}

function equal(a: FormulaValue, b: FormulaValue): boolean {
  if (isDate(a) && isDate(b)) return a.getTime() === b.getTime();
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => equal(item, b[i]!));
  return a === b;
}

function compare(a: FormulaValue, b: FormulaValue): number {
  if (isDate(a) || isDate(b)) return toDate(a).getTime() - toDate(b).getTime();
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return toNumber(a) - toNumber(b);
}

const UNIT_MS = new Map([
  ["second", 1000],
  ["seconds", 1000],
  ["minute", 60_000],
  ["minutes", 60_000],
  ["hour", 3_600_000],
  ["hours", 3_600_000],
  ["day", 86_400_000],
  ["days", 86_400_000],
  ["week", 604_800_000],
  ["weeks", 604_800_000],
]);

function addToDate(date: Date, amount: number, unit: string): Date {
  const ms = UNIT_MS.get(unit);
  if (ms !== undefined) return validDate(new Date(date.getTime() + amount * ms));
  const result = new Date(date.getTime());
  const months = /^(month|months)$/.test(unit) ? amount : /^(quarter|quarters)$/.test(unit) ? amount * 3 : /^(year|years)$/.test(unit) ? amount * 12 : null;
  if (months === null) throw new FormulaError(`Unknown date unit "${unit}"`);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  // Jan 31 plus one month lands on the last day of February, not in March.
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return validDate(result);
}

function dateBetween(a: Date, b: Date, unit: string): number {
  const ms = UNIT_MS.get(unit);
  if (ms !== undefined) return Math.trunc((a.getTime() - b.getTime()) / ms);
  const months = (a.getUTCFullYear() - b.getUTCFullYear()) * 12 + a.getUTCMonth() - b.getUTCMonth();
  if (/^(month|months)$/.test(unit)) return months;
  if (/^(quarter|quarters)$/.test(unit)) return Math.trunc(months / 3);
  if (/^(year|years)$/.test(unit)) return Math.trunc(months / 12);
  throw new FormulaError(`Unknown date unit "${unit}"`);
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function formatDate(date: Date, pattern: string): string {
  const tokens: Record<string, string> = {
    YYYY: String(date.getUTCFullYear()),
    YY: String(date.getUTCFullYear()).slice(-2),
    MMMM: MONTHS[date.getUTCMonth()]!,
    MMM: MONTHS[date.getUTCMonth()]!.slice(0, 3),
    MM: pad(date.getUTCMonth() + 1),
    M: String(date.getUTCMonth() + 1),
    dddd: DAYS[date.getUTCDay()]!,
    ddd: DAYS[date.getUTCDay()]!.slice(0, 3),
    DD: pad(date.getUTCDate()),
    D: String(date.getUTCDate()),
    HH: pad(date.getUTCHours()),
    H: String(date.getUTCHours()),
    hh: pad(date.getUTCHours() % 12 || 12),
    h: String(date.getUTCHours() % 12 || 12),
    mm: pad(date.getUTCMinutes()),
    ss: pad(date.getUTCSeconds()),
    A: date.getUTCHours() < 12 ? "AM" : "PM",
  };
  return pattern.replace(/YYYY|YY|MMMM|MMM|MM|M|dddd|ddd|DD|D|HH|H|hh|h|mm|ss|A/g, (token) => tokens[token]!);
}

function flatNumbers(args: FormulaValue[]): number[] {
  return args.flatMap((arg) => (Array.isArray(arg) ? arg.filter((item) => item !== null) : [arg])).map(toNumber);
}

function roundTo(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function asList(value: FormulaValue): FormulaValue[] {
  return Array.isArray(value) ? value : value === null ? [] : [value];
}

function limited(value: string): string {
  if (value.length > 1_000_000) throw new FormulaError("Text result is too long");
  return value;
}

const FUNCTIONS: Record<string, (args: FormulaValue[], now: Date) => FormulaValue> = {
  empty: ([a]) => isEmpty(a ?? null),
  length: ([a]) => (Array.isArray(a) ? a.length : display(a ?? null).length),
  format: ([a]) => display(a ?? null),
  toNumber: ([a]) => toNumber(a ?? null),
  add: ([a, b]) => (typeof a === "string" || typeof b === "string" ? limited(display(a ?? null) + display(b ?? null)) : toNumber(a ?? null) + toNumber(b ?? null)),
  subtract: ([a, b]) => toNumber(a ?? null) - toNumber(b ?? null),
  multiply: ([a, b]) => toNumber(a ?? null) * toNumber(b ?? null),
  divide: ([a, b]) => {
    if (toNumber(b ?? null) === 0) throw new FormulaError("Can't divide by zero");
    return toNumber(a ?? null) / toNumber(b ?? null);
  },
  mod: ([a, b]) => toNumber(a ?? null) % toNumber(b ?? null),
  pow: ([a, b]) => toNumber(a ?? null) ** toNumber(b ?? null),
  abs: ([a]) => Math.abs(toNumber(a ?? null)),
  ceil: ([a]) => Math.ceil(toNumber(a ?? null)),
  floor: ([a]) => Math.floor(toNumber(a ?? null)),
  round: ([a, places]) => roundTo(toNumber(a ?? null), places === undefined ? 0 : toNumber(places)),
  sqrt: ([a]) => Math.sqrt(toNumber(a ?? null)),
  sign: ([a]) => Math.sign(toNumber(a ?? null)),
  min: (args) => {
    const numbers = flatNumbers(args);
    return numbers.length ? Math.min(...numbers) : null;
  },
  max: (args) => {
    const numbers = flatNumbers(args);
    return numbers.length ? Math.max(...numbers) : null;
  },
  sum: (args) => flatNumbers(args).reduce((total, n) => total + n, 0),
  mean: (args) => {
    const numbers = flatNumbers(args);
    return numbers.length ? numbers.reduce((total, n) => total + n, 0) / numbers.length : null;
  },
  concat: (args) => {
    if (args.some(Array.isArray)) return args.flatMap(asList);
    return limited(args.map(display).join(""));
  },
  join: ([list, separator]) => limited(asList(list ?? null).map(display).join(separator === undefined ? ", " : display(separator))),
  contains: ([a, b]) => (Array.isArray(a) ? a.some((item) => equal(item, b ?? null)) : display(a ?? null).includes(display(b ?? null))),
  includes: ([a, b]) => (Array.isArray(a) ? a.some((item) => equal(item, b ?? null)) : display(a ?? null).includes(display(b ?? null))),
  slice: ([a, start, end]) => {
    const from = toNumber(start ?? 0);
    const to = end === undefined ? undefined : toNumber(end);
    return Array.isArray(a) ? a.slice(from, to) : display(a ?? null).slice(from, to);
  },
  substring: ([a, start, end]) => display(a ?? null).slice(toNumber(start ?? 0), end === undefined ? undefined : toNumber(end)),
  replace: ([a, from, to]) => display(a ?? null).replace(display(from ?? null), () => display(to ?? null)),
  replaceAll: ([a, from, to]) => {
    const search = display(from ?? null);
    return search === "" ? display(a ?? null) : limited(display(a ?? null).split(search).join(display(to ?? null)));
  },
  lower: ([a]) => display(a ?? null).toLowerCase(),
  upper: ([a]) => display(a ?? null).toUpperCase(),
  trim: ([a]) => display(a ?? null).trim(),
  repeat: ([a, count]) => {
    const times = toNumber(count ?? 0);
    if (times < 0 || display(a ?? null).length * times > 100_000) throw new FormulaError("Repeated text is too long");
    return display(a ?? null).repeat(times);
  },
  first: ([a]) => asList(a ?? null)[0] ?? null,
  last: ([a]) => asList(a ?? null).at(-1) ?? null,
  at: ([a, index]) => asList(a ?? null).at(toNumber(index ?? 0)) ?? null,
  sort: ([a]) => [...asList(a ?? null)].sort(compare),
  reverse: ([a]) => [...asList(a ?? null)].reverse(),
  unique: ([a]) => asList(a ?? null).filter((item, i, all) => all.findIndex((other) => equal(other, item)) === i),
  flat: ([a]) => asList(a ?? null).flatMap(asList),
  now: (_args, now) => now,
  today: (_args, now) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())),
  parseDate: ([a]) => toDate(a ?? null),
  dateAdd: ([date, amount, unit]) => addToDate(toDate(date ?? null), toNumber(amount ?? 0), display(unit ?? "days")),
  dateSubtract: ([date, amount, unit]) => addToDate(toDate(date ?? null), -toNumber(amount ?? 0), display(unit ?? "days")),
  dateBetween: ([a, b, unit]) => dateBetween(toDate(a ?? null), toDate(b ?? null), display(unit ?? "days")),
  formatDate: ([date, pattern]) => formatDate(toDate(date ?? null), display(pattern ?? "YYYY-MM-DD")),
  year: ([a]) => toDate(a ?? null).getUTCFullYear(),
  month: ([a]) => toDate(a ?? null).getUTCMonth() + 1,
  date: ([a]) => toDate(a ?? null).getUTCDate(),
  day: ([a]) => toDate(a ?? null).getUTCDay() || 7,
  week: ([a]) => {
    const d = toDate(a ?? null);
    const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    target.setUTCDate(target.getUTCDate() + 4 - (target.getUTCDay() || 7));
    const yearStart = Date.UTC(target.getUTCFullYear(), 0, 1);
    return Math.ceil(((target.getTime() - yearStart) / 86_400_000 + 1) / 7);
  },
  hour: ([a]) => toDate(a ?? null).getUTCHours(),
  minute: ([a]) => toDate(a ?? null).getUTCMinutes(),
  timestamp: ([a]) => toDate(a ?? null).getTime(),
  fromTimestamp: ([a]) => validDate(new Date(toNumber(a ?? 0))),
  id: () => {
    throw new FormulaError("id() isn't supported");
  },
};

// Everything else evaluates its arguments first. These choose which branch runs, so an error
// in the branch not taken, like dividing by a zero the condition guards against, can't surface.
const LAZY = new Set(["if", "ifs", "and", "or", "not", "prop", "map", "filter", "find", "findIndex", "some", "every", "count", "let", "lets"]);

export interface FormulaContext {
  prop: (name: string) => FormulaValue;
  now?: Date;
  // Shared across every formula in a request, because a limit per formula still lets
  // many small ones add up to a stalled server.
  budget?: { steps: number };
}

export function evaluateFormula(source: string | Node, context: FormulaContext): FormulaValue {
  const ast = typeof source === "string" ? parseFormula(source) : source;
  const now = context.now ?? new Date();
  const budget = context.budget ?? { steps: MAX_STEPS };

  const evaluate = (node: Node, scope: Map<string, FormulaValue>, depth: number): FormulaValue => {
    budget.steps -= 1;
    if (budget.steps < 0) throw new FormulaError("Formula took too long");
    if (depth > MAX_DEPTH) throw new FormulaError("Formula is nested too deeply");
    const next = depth + 1;
    switch (node.kind) {
      case "literal":
        return node.value;
      case "list":
        return node.items.map((item) => evaluate(item, scope, next));
      case "name": {
        if (scope.has(node.name)) return scope.get(node.name)!;
        throw new FormulaError(`Unknown name "${node.name}"`);
      }
      case "unary": {
        const value = evaluate(node.operand, scope, next);
        if (node.op === "!") return !truthy(value);
        return node.op === "-" ? -toNumber(value) : toNumber(value);
      }
      case "ternary":
        return evaluate(truthy(evaluate(node.test, scope, next)) ? node.then : node.otherwise, scope, next);
      case "binary":
        return binary(node, scope, next);
      case "call":
        return call(node, scope, next);
    }
  };

  const binary = (node: Extract<Node, { kind: "binary" }>, scope: Map<string, FormulaValue>, depth: number): FormulaValue => {
    if (node.op === "&&") {
      const left = evaluate(node.left, scope, depth);
      return truthy(left) && truthy(evaluate(node.right, scope, depth));
    }
    if (node.op === "||") {
      const left = evaluate(node.left, scope, depth);
      return truthy(left) || truthy(evaluate(node.right, scope, depth));
    }
    const left = evaluate(node.left, scope, depth);
    const right = evaluate(node.right, scope, depth);
    switch (node.op) {
      case "+":
        return FUNCTIONS.add!([left, right], now);
      case "-":
        return toNumber(left) - toNumber(right);
      case "*":
        return toNumber(left) * toNumber(right);
      case "/":
        return FUNCTIONS.divide!([left, right], now);
      case "%":
        return toNumber(left) % toNumber(right);
      case "^":
        return toNumber(left) ** toNumber(right);
      case "==":
        return equal(left, right);
      case "!=":
        return !equal(left, right);
      case "<":
        return compare(left, right) < 0;
      case "<=":
        return compare(left, right) <= 0;
      case ">":
        return compare(left, right) > 0;
      case ">=":
        return compare(left, right) >= 0;
      default:
        throw new FormulaError(`Unknown operator "${node.op}"`);
    }
  };

  const overList = (node: Extract<Node, { kind: "call" }>, scope: Map<string, FormulaValue>, depth: number) => {
    if (!node.args[0]) throw new FormulaError(`${node.name}() needs a list`);
    const list = asList(evaluate(node.args[0], scope, depth));
    if (list.length > MAX_LIST) throw new FormulaError("List is too long");
    const body = node.args[1];
    if (!body) throw new FormulaError(`${node.name}() needs an expression`);
    return list.map((item, index) => ({
      item,
      index,
      result: evaluate(body, new Map(scope).set("current", item).set("index", index), depth),
    }));
  };

  const call = (node: Extract<Node, { kind: "call" }>, scope: Map<string, FormulaValue>, depth: number): FormulaValue => {
    if (LAZY.has(node.name)) {
      switch (node.name) {
        case "prop": {
          const name = node.args[0];
          if (!name || name.kind !== "literal" || typeof name.value !== "string") throw new FormulaError('prop() needs a name, like prop("Status")');
          return context.prop(name.value);
        }
        case "if": {
          if (node.args.length < 2) throw new FormulaError("if() needs a condition and a result");
          const branch = truthy(evaluate(node.args[0]!, scope, depth)) ? node.args[1] : node.args[2];
          return branch ? evaluate(branch, scope, depth) : null;
        }
        case "ifs": {
          for (let i = 0; i + 1 < node.args.length; i += 2) {
            if (truthy(evaluate(node.args[i]!, scope, depth))) return evaluate(node.args[i + 1]!, scope, depth);
          }
          return node.args.length % 2 === 1 ? evaluate(node.args.at(-1)!, scope, depth) : null;
        }
        case "and":
          return node.args.every((arg) => truthy(evaluate(arg, scope, depth)));
        case "or":
          return node.args.some((arg) => truthy(evaluate(arg, scope, depth)));
        case "not":
          return !truthy(node.args[0] ? evaluate(node.args[0], scope, depth) : null);
        case "map":
          return overList(node, scope, depth).map((entry) => entry.result);
        case "filter":
          return overList(node, scope, depth)
            .filter((entry) => truthy(entry.result))
            .map((entry) => entry.item);
        case "find":
          return overList(node, scope, depth).find((entry) => truthy(entry.result))?.item ?? null;
        case "findIndex":
          return overList(node, scope, depth).find((entry) => truthy(entry.result))?.index ?? -1;
        case "some":
          return overList(node, scope, depth).some((entry) => truthy(entry.result));
        case "every":
          return overList(node, scope, depth).every((entry) => truthy(entry.result));
        case "count":
          return overList(node, scope, depth).filter((entry) => truthy(entry.result)).length;
        case "let":
        case "lets": {
          const inner = new Map(scope);
          const lastIndex = node.args.length - 1;
          if (lastIndex < 2 || lastIndex % 2 !== 0) throw new FormulaError(`${node.name}() needs names, values and a result`);
          for (let i = 0; i < lastIndex; i += 2) {
            const name = node.args[i]!;
            if (name.kind !== "name") throw new FormulaError(`${node.name}() needs a plain name`);
            inner.set(name.name, evaluate(node.args[i + 1]!, inner, depth));
          }
          return evaluate(node.args[lastIndex]!, inner, depth);
        }
      }
    }
    const fn = Object.prototype.hasOwnProperty.call(FUNCTIONS, node.name) ? FUNCTIONS[node.name] : undefined;
    if (!fn) throw new FormulaError(`Unknown function "${node.name}"`);
    return fn(
      node.args.map((arg) => evaluate(arg, scope, depth)),
      now,
    );
  };

  // Whatever a formula does, the worst outcome is an error in its own cell. One bad formula
  // must never stop the rest of the database from loading.
  try {
    const result = evaluate(ast, new Map(), 0);
    assertRepresentable(result);
    return result;
  } catch (error) {
    if (error instanceof FormulaError) throw error;
    throw new FormulaError("This formula couldn't be calculated");
  }
}

function assertRepresentable(value: FormulaValue): void {
  if (typeof value === "number" && !Number.isFinite(value)) throw new FormulaError("Result isn't a finite number");
  if (isDate(value)) validDate(value);
  if (Array.isArray(value)) value.forEach(assertRepresentable);
}
