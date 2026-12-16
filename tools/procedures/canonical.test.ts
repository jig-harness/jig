/** Equal values give equal text and digests, and a value JSON would drop or change is refused, never written as something else. */
import { describe, expect, it } from "bun:test";
import { Defect } from "../../plugin/shared/outcome.ts";
import { canonicalJson, digestOf, sha256 } from "./canonical.ts";

describe("canonicalJson", () => {
  it("writes equal values alike whatever order their keys were added in", () => {
    const one = { b: 1, a: { d: null, c: [true, "x\n"] } };
    const other = { a: { c: [true, "x\n"], d: null }, b: 1 };
    expect(canonicalJson(one)).toBe('{"a":{"c":[true,"x\\n"],"d":null},"b":1}');
    expect(canonicalJson(other)).toBe(canonicalJson(one));
  });

  it("sorts keys by code unit, so neither a locale nor a numeric key moves them", () => {
    expect(canonicalJson({ z: 1, é: 2, B: 3, a: 4, 9: 5, 10: 6 })).toBe(
      '{"10":6,"9":5,"B":3,"a":4,"z":1,"é":2}',
    );
  });

  it("keeps the order of a list and a key named __proto__", () => {
    expect(canonicalJson(["b", "a"])).toBe('["b","a"]');
    const parsed: unknown = JSON.parse('{"__proto__":{"b":1},"a":2}');
    expect(canonicalJson(parsed)).toBe('{"__proto__":{"b":1},"a":2}');
  });

  it("nests up to one limit, whether or not the innermost level is empty", () => {
    const nested = (levels: number, innermost: unknown[]): unknown => {
      let value: unknown = innermost;
      for (let i = 1; i < levels; i++) value = i % 2 ? { a: value } : [value];
      return value;
    };
    for (const innermost of [[], [1]]) {
      expect(canonicalJson(nested(100, innermost))).toContain("[");
      expect(() => canonicalJson(nested(101, innermost))).toThrow(Defect);
    }
  });

  class Named {
    readonly name = "x";
  }
  const endless: Record<string, unknown> = {};
  endless.self = endless;
  const refused: [string, unknown][] = [
    ["undefined", undefined],
    ["an undefined field", { a: undefined }],
    ["an undefined item", [undefined]],
    ["a hole in a list", new Array(2)],
    ["not a number", Number.NaN],
    ["an infinity", { a: Number.POSITIVE_INFINITY }],
    ["a big integer", 1n],
    ["a function", { toJSON: () => "x" }],
    ["a symbol", Symbol("x")],
    ["a symbol key", { [Symbol("x")]: 1 }],
    ["an instant", Temporal.Instant.fromEpochMilliseconds(0)],
    ["a map", new Map([["a", 1]])],
    ["bytes", new Uint8Array(2)],
    ["a class instance", new Named()],
    ["a cycle", endless],
  ];
  for (const [name, value] of refused)
    it(`refuses ${name} as a defect`, () => {
      expect(() => canonicalJson(value)).toThrow(Defect);
    });
});

describe("digests", () => {
  it("is SHA-256 in lowercase hex, of a text's UTF-8 bytes", () => {
    expect(sha256("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256("é")).toBe(sha256(new Uint8Array([0xc3, 0xa9])));
  });

  it("is the same for equal values and another for a changed one", () => {
    expect(digestOf({ a: 1, b: 2 })).toBe(digestOf({ b: 2, a: 1 }));
    expect(digestOf({ a: 1, b: 2 })).toBe(sha256('{"a":1,"b":2}'));
    expect(digestOf({ a: 1, b: 3 })).not.toBe(digestOf({ a: 1, b: 2 }));
  });
});
