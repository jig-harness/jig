// Scope: unit tests for the lexical scope tracker over oxc-parser's AST used
// by artifact-check.ts to separate user-declared shadowable names from the
// runtime's global objects.
import { expect, test } from "bun:test";
import { parseSync } from "oxc-parser";
import { type AstNode, ownNameStarts, walkAst } from "./artifact-scope.ts";

const SHADOWABLE = new Set([
  "globalThis",
  "self",
  "global",
  "Bun",
  "process",
  "module",
]);

function startsOf(code: string, isModule = true): number[] {
  const parsed = parseSync("sample.js", code, {
    range: true,
    sourceType: isModule ? "module" : "commonjs",
  });
  expect(parsed.errors).toEqual([]);
  return [
    ...ownNameStarts(
      parsed.program as unknown as AstNode,
      isModule,
      SHADOWABLE,
    ),
  ].sort((a, b) => a - b);
}

test("CommonJS top-level var keeps runtime semantics unless a non-var declaration shares the binding", () => {
  expect(startsOf("var module; const m = module;", false)).toEqual([]);
  expect(startsOf("var module; const m = module;", true)).toEqual([4, 22]);
  expect(
    startsOf("var module; function module() {} const m = module;", false),
  ).toEqual([4, 21, 43]);
  expect(
    startsOf("function f() { var module = 1; return module; } module;", false),
  ).toEqual([19, 38]);
});

test("block-scoped functions, static blocks, switch discriminants, and parameter defaults keep exact JS scope boundaries", () => {
  expect(startsOf("{ function Bun() {} } Bun.fetch();", false)).toEqual([11]);
  expect(startsOf("{ function Bun() {} } Bun.fetch();", true)).toEqual([11]);
  expect(
    startsOf('function f(x = Bun.fetch("u")) { var Bun; return x; }', true),
  ).toEqual([37]);
  expect(
    startsOf("function f(x = Bun.fetch(), Bun = 1) { return Bun; }", true),
  ).toEqual([15, 28, 46]);
  expect(
    startsOf(
      'function f() { class C { static { var Bun; } } return Bun.fetch("u"); }',
      true,
    ),
  ).toEqual([38]);
  expect(startsOf("switch (Bun.fetch()) { case Bun: let Bun; }", true)).toEqual(
    [28, 37],
  );
  expect(startsOf("for (let Bun of Bun.fetch()) {}", true)).toEqual([9, 16]);
});

test("class expressions, catch clauses, destructuring, shorthand properties, exports, and labels resolve accurately", () => {
  expect(
    startsOf("const C = class Bun extends Bun { m() { return Bun; } };", true),
  ).toEqual([16, 28, 47]);
  expect(
    startsOf("class Bun extends Bun { m() { return Bun; } }", true),
  ).toEqual([6, 18, 37]);
  expect(
    startsOf(
      "try {} catch (module) { var self = 1; } console.log(module, self);",
      true,
    ),
  ).toEqual([14, 28, 60]);
  expect(startsOf('export { process } from "x";', true)).toEqual([]);
  expect(startsOf("const self = 1; export { self as out };", true)).toEqual([
    6, 25,
  ]);
  expect(startsOf("process: for (;;) { break process; }", true)).toEqual([]);
  expect(startsOf("const process = 1; const o = { process };", true)).toEqual([
    6, 31,
  ]);
  expect(startsOf("const { process } = x; process;", true)).toEqual([8, 23]);
  expect(startsOf("let process; ({ process } = x);", true)).toEqual([4, 16]);
  expect(
    startsOf("const process = 1; obj.process; obj[process];", true),
  ).toEqual([6, 36]);
  expect(
    startsOf("const g = function Bun() { return Bun; }; Bun.fetch();", true),
  ).toEqual([19, 34]);
  expect(
    startsOf("const process = 1; with (obj) { console.log(process); }", false),
  ).toEqual([6]);
});

test("walkAst visits every AST node with its parent", () => {
  const parsed = parseSync("sample.js", "const a = b.c(1);", { range: true });
  const visited: string[] = [];
  walkAst(parsed.program as unknown as AstNode, (node, parent) => {
    visited.push(`${node.type}:${parent?.type ?? "none"}`);
  });
  expect(visited).toContain("Program:none");
  expect(visited).toContain("CallExpression:VariableDeclarator");
  expect(visited).toContain("MemberExpression:CallExpression");
});
