import { describe, expect, it } from "vitest";
import { FormulaError, display, evaluateFormula, type FormulaValue } from "./formula.js";

const NOW = new Date("2026-03-15T12:00:00Z");

function run(source: string, props: Record<string, FormulaValue> = {}): FormulaValue {
  return evaluateFormula(source, {
    now: NOW,
    prop: (name) => {
      if (!Object.hasOwn(props, name)) throw new FormulaError(`Unknown property "${name}"`);
      return props[name]!;
    },
  });
}

describe("formula evaluation", () => {
  it.each([
    ["1 + 2 * 3", 7],
    ["(1 + 2) * 3", 9],
    ["2 ^ 3 ^ 2", 512],
    ["-2 + 5", 3],
    ["10 % 3", 1],
    ["7 / 2", 3.5],
    ['"a" + "b"', "ab"],
    ['"count: " + 3', "count: 3"],
    ["1 == 1 && 2 > 1", true],
    ["1 != 1 || false", false],
    ["not true", false],
    ["!0", true],
    ["true ? 1 : 2", 1],
    ["false ? 1 : true ? 2 : 3", 2],
    ['"b" > "a"', true],
  ])("%s", (source, expected) => {
    expect(run(source)).toBe(expected);
  });

  it.each([
    ['if(1 > 0, "yes", "no")', "yes"],
    ["ifs(false, 1, true, 2, 3)", 2],
    ["ifs(false, 1, false, 2, 3)", 3],
    ["and(true, false)", false],
    ["or(false, true)", true],
    ["not(true)", false],
    ["true and false", false],
    ["false or true", true],
    ["true and (false or true)", true],
    ["not (1 > 2) and true", true],
    ['empty("")', true],
    ["empty(1)", false],
    ['length("hello")', 5],
    ['format(12) + "!"', "12!"],
    ['toNumber("1,200")', 1200],
    ["round(3.14159, 2)", 3.14],
    ["floor(1.9)", 1],
    ["ceil(1.1)", 2],
    ["abs(-4)", 4],
    ["min(3, 1, 2)", 1],
    ["max([3, 1], 9)", 9],
    ["sum(1, 2, 3)", 6],
    ["mean([2, 4])", 3],
    ['concat("a", "b", 1)', "ab1"],
    ['join(["a", "b"], "-")', "a-b"],
    ['contains("hello", "ell")', true],
    ['contains(["a"], "a")', true],
    ['replaceAll("aXbX", "X", "-")', "a-b-"],
    ['upper("hi")', "HI"],
  ])("%s", (source, expected) => {
    expect(run(source)).toBe(expected);
  });

  it("supports method-call syntax, as Notion's current formulas do", () => {
    expect(run('"hello".length()')).toBe(5);
    expect(run('prop("Name").upper().length()', { Name: "abc" })).toBe(3);
    expect(run("[1, 2, 3].sum()")).toBe(6);
  });

  it("reads properties, and an unknown property is an error rather than a blank", () => {
    expect(run('prop("Price") * prop("Qty")', { Price: 2.5, Qty: 4 })).toBe(10);
    expect(() => run('prop("Missing")')).toThrow(/Unknown property/);
  });

  it("works over lists with current and index", () => {
    expect(run("[1, 2, 3].map(current * 2)")).toEqual([2, 4, 6]);
    expect(run("[1, 2, 3].filter(current > 1)")).toEqual([2, 3]);
    expect(run("[5, 6].map(index)")).toEqual([0, 1]);
    expect(run("[1, 2].some(current == 2)")).toBe(true);
    expect(run("[1, 2].every(current == 2)")).toBe(false);
    expect(run("[1, 2, 3].count(current > 1)")).toBe(2);
    expect(run("[1, 2, 3].find(current > 1)")).toBe(2);
    expect(run("[3, 1, 2].sort()")).toEqual([1, 2, 3]);
  });

  it("supports let bindings", () => {
    expect(run("let(x, 2, x * 3)")).toBe(6);
    expect(run("lets(a, 1, b, a + 1, a + b)")).toBe(3);
  });

  it("calculates dates", () => {
    expect(display(run('dateAdd(parseDate("2026-01-31"), 1, "months")'))).toBe("2026-02-28");
    expect(display(run('dateSubtract(parseDate("2026-03-10"), 2, "days")'))).toBe("2026-03-08");
    expect(run('dateBetween(parseDate("2026-03-10"), parseDate("2026-03-01"), "days")')).toBe(9);
    expect(run('dateBetween(parseDate("2027-03-01"), parseDate("2026-01-01"), "years")')).toBe(1);
    expect(run('formatDate(parseDate("2026-03-05"), "MMMM D, YYYY")')).toBe("March 5, 2026");
    expect(run('year(parseDate("2026-03-05"))')).toBe(2026);
    expect(run('month(parseDate("2026-03-05"))')).toBe(3);
    expect(run("now() > parseDate(\"2026-01-01\")")).toBe(true);
    expect(display(run("today()"))).toBe("2026-03-15");
  });

  it("only evaluates the branch that's taken", () => {
    expect(run("if(true, 1, 1 / 0)")).toBe(1);
    expect(run("false && (1 / 0)")).toBe(false);
    expect(run("true || (1 / 0)")).toBe(true);
  });

  it("treats empty values consistently", () => {
    expect(run('empty(prop("X"))', { X: null })).toBe(true);
    expect(run('prop("X") + 1', { X: null })).toBe(1);
    expect(display(null)).toBe("");
  });

  it.each([
    ["1 +", /ended unexpectedly/],
    ["(1", /Expected/],
    ['"open', /closing quote/],
    ["1 / 0", /divide by zero/],
    ["nope(1)", /Unknown function/],
    ["bare", /Unknown name/],
    ['"abc" * 2', /isn't a number/],
    ['parseDate("not a date")', /isn't a date/],
    ['dateAdd(now(), 1, "fortnights")', /Unknown date unit/],
    ["1 2", /Unexpected/],
    ["@", /Unexpected character/],
  ])("reports %s as an error", (source, message) => {
    expect(() => run(source)).toThrow(message);
  });

  it("can't reach JavaScript internals through function names", () => {
    expect(() => run("constructor(1)")).toThrow(/Unknown function/);
    expect(() => run("__proto__(1)")).toThrow(/Unknown function/);
    expect(() => run('"a".constructor()')).toThrow(/Unknown function/);
    expect(() => run("toString()")).toThrow(/Unknown function/);
    expect(() => run('prop("__proto__")')).toThrow(/Unknown property/);
  });

  it("can't hang or exhaust the server", () => {
    expect(() => run(`${"(".repeat(5000)}1${")".repeat(5000)}`)).toThrow(/too long|too deeply/);
    expect(() => run("-".repeat(1000) + "1")).toThrow(/too deeply/);
    expect(() => run(`[${"1,".repeat(9000)}1].map([${"1,".repeat(100)}1].map(current))`)).toThrow(/too long/);
    expect(() => run('repeat("aaaaaaaaaa", 1000000)')).toThrow(/too long/);
    expect(() => run("10 ^ 1000")).toThrow(/finite/);
  });

  it("turns every runtime failure into a formula error, so it can stay in its own cell", () => {
    for (const source of ["map()", "filter()", "find()", "some()", "fromTimestamp(1e20)", "[fromTimestamp(1e20)]", 'dateAdd(parseDate("2026-01-01"), 1e20, "days")', 'year(fromTimestamp(1e20))', "[1 / 1, 10 ^ 1000]", 'repeat("", 1 / 0.0000000000000000000001 ^ 100)', "max()", "first()"]) {
      try {
        run(source);
      } catch (error) {
        expect(error, source).toBeInstanceOf(FormulaError);
      }
    }
    expect(() => run("map()")).toThrow(/needs a list/);
    expect(() => run("fromTimestamp(1e20)")).toThrow(/out of range/);
  });

  it("formats results for display", () => {
    expect(display(3.3000000000000003)).toBe("3.3");
    expect(display(true)).toBe("true");
    expect(display([1, "a"])).toBe("1, a");
    expect(display(new Date("2026-03-05T00:00:00Z"))).toBe("2026-03-05");
    expect(display(new Date("2026-03-05T09:30:00Z"))).toBe("2026-03-05 09:30");
  });
});
