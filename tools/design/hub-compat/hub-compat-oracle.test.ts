// Scope: seeded differential oracle comparing `compareSnapshots` against real
// Draft 2020-12 `Ajv2020` validators across randomly generated pairs of old
// and new schemas built from the forms the hub contract uses (scalars, lists,
// maps with additionalProperties/propertyNames, $refs, optional fields, null,
// oneOf/anyOf, nested oneOf, fields beside unions, dependentRequired, 1-3 edits).
//
// Invariant (soundness: checker may be stricter, never laxer):
// - machine-to-hub: if old validator accepts message M and new validator
//   rejects M, `compareSnapshots` must report at least one finding.
// - hub-to-machine: if new validator accepts message M and old validator
//   rejects M, `compareSnapshots` must report at least one finding.
import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import { compareSnapshots } from "./compare.ts";
import type { ContractSnapshot, JsonSchema, RouteSnapshot } from "./types.ts";

const DEFAULT_SEED = 0x5885_2027;
const DEFAULT_PAIR_COUNT = 600;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Rng {
  private readonly next: () => number;
  constructor(seed: number) {
    this.next = mulberry32(seed);
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  bool(prob = 0.5): boolean {
    return this.next() < prob;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)] as T;
  }
}

const FIELD_POOL = ["a", "b", "c", "d", "e"] as const;
const ENUM_POOL = ["alpha", "beta", "gamma", "delta"] as const;
const PATTERNS = ["^[a-z]+$", "^[a-z0-9]+$", "^[a-z]{1,4}$"] as const;

function randomLeaf(rng: Rng, allowRef = true): Record<string, unknown> {
  const kind = rng.int(0, allowRef ? 7 : 6);
  if (kind === 0) {
    const minLength = rng.int(0, 3);
    const maxLength = rng.int(minLength + 1, minLength + 5);
    return {
      type: "string",
      minLength,
      maxLength,
      ...(rng.bool(0.35) ? { pattern: rng.pick(PATTERNS) } : {}),
    };
  }
  if (kind === 1) {
    const minimum = rng.int(0, 4);
    const maximum = rng.int(minimum + 1, minimum + 8);
    return { type: "integer", minimum, maximum };
  }
  if (kind === 2) {
    const size = rng.int(1, 3);
    return { enum: ENUM_POOL.slice(0, size) };
  }
  if (kind === 3) return { type: "boolean" };
  if (kind === 4) {
    const inner = rng.bool()
      ? { type: "string", minLength: 1, maxLength: 6 }
      : { type: "integer", minimum: 0, maximum: 5 };
    return { [rng.bool() ? "oneOf" : "anyOf"]: [inner, { type: "null" }] };
  }
  if (kind === 5) {
    return {
      type: "array",
      items: rng.bool()
        ? { type: "string", minLength: 1, maxLength: 4 }
        : { enum: ["alpha", "beta", "gamma"] },
      minItems: rng.int(0, 1),
      maxItems: rng.int(2, 4),
      ...(rng.bool(0.4) ? { uniqueItems: true } : {}),
    };
  }
  if (kind === 6) {
    return {
      type: "object",
      additionalProperties: rng.bool()
        ? { type: "string", minLength: 1, maxLength: 3 }
        : { type: "boolean" },
      maxProperties: rng.int(1, 2),
      propertyNames: { pattern: "^[a-z]+$" },
    };
  }
  return { $ref: `oracle.schema.json#/$defs/d${rng.int(0, 1)}` };
}

function randomDefs(rng: Rng): Record<string, JsonSchema> {
  return {
    "oracle.schema.json#/$defs/d0": randomLeaf(rng, false),
    "oracle.schema.json#/$defs/d1": randomLeaf(rng, false),
  };
}

function randomObjectSchema(
  rng: Rng,
  allowUnion = true,
): Record<string, unknown> {
  const count = rng.int(2, 4);
  const fields = FIELD_POOL.slice(0, count);
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const field of fields) {
    properties[field] = randomLeaf(rng);
    if (rng.bool(0.55)) required.push(field);
  }
  const schema: Record<string, unknown> = {
    type: "object",
    additionalProperties: rng.bool(0.25),
    properties,
    required,
    ...(fields.length >= 2 && rng.bool(0.15)
      ? {
          dependentRequired: {
            [fields[0] as string]: [fields[1] as string],
          },
        }
      : {}),
  };
  if (allowUnion && rng.bool(0.45)) {
    const unionKind = rng.bool() ? "oneOf" : "anyOf";
    const style = rng.int(0, 2);
    if (style === 0) {
      const [f0, f1] = fields;
      schema[unionKind] = [{ required: [f0] }, { required: [f1] }];
    } else if (style === 1) {
      properties.a = { type: "integer", minimum: 0, maximum: 10 };
      if (!required.includes("a")) required.push("a");
      schema[unionKind] = [
        { properties: { a: { const: 0 } } },
        { properties: { a: { type: "integer", minimum: 1, maximum: 10 } } },
      ];
    } else {
      return {
        [unionKind]: [
          {
            type: "object",
            additionalProperties: false,
            required: ["kind", "a"],
            properties: { kind: { const: "v1" }, a: randomLeaf(rng) },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["kind", "b"],
            properties: { kind: { const: "v2" }, b: randomLeaf(rng) },
          },
        ],
      };
    }
  }
  return schema;
}

function mutateLeaf(
  leaf: Record<string, unknown>,
  rng: Rng,
): Record<string, unknown> {
  const copy = structuredClone(leaf);
  if (copy.type === "string") {
    const op = rng.int(0, 3);
    if (op === 0 && typeof copy.minLength === "number") {
      copy.minLength = Math.max(0, copy.minLength + (rng.bool() ? 1 : -1));
    } else if (op === 1 && typeof copy.maxLength === "number") {
      copy.maxLength = Math.max(
        (typeof copy.minLength === "number" ? copy.minLength : 0) + 1,
        copy.maxLength + (rng.bool() ? 2 : -1),
      );
    } else if (op === 2) {
      if (copy.pattern) delete copy.pattern;
      else copy.pattern = rng.pick(PATTERNS);
    } else {
      return { oneOf: [copy, { type: "null" }] };
    }
    return copy;
  }
  if (copy.type === "integer") {
    if (rng.bool() && typeof copy.minimum === "number") {
      copy.minimum = Math.max(0, copy.minimum + (rng.bool() ? 1 : -1));
    } else if (typeof copy.maximum === "number") {
      copy.maximum = Math.max(
        (typeof copy.minimum === "number" ? copy.minimum : 0) + 1,
        copy.maximum + (rng.bool() ? 2 : -1),
      );
    }
    return copy;
  }
  if (Array.isArray(copy.enum)) {
    const vals = [...(copy.enum as string[])];
    if (rng.bool() && vals.length < ENUM_POOL.length) {
      const next = ENUM_POOL.find((v) => !vals.includes(v));
      if (next) vals.push(next);
    } else if (vals.length > 1) {
      vals.pop();
    }
    copy.enum = vals;
    return copy;
  }
  if (copy.type === "array") {
    if (rng.bool()) copy.uniqueItems = !copy.uniqueItems;
    else {
      copy.maxItems = Math.max(
        1,
        Number(copy.maxItems ?? 3) + (rng.bool() ? 1 : -1),
      );
    }
    return copy;
  }
  if (Array.isArray(copy.oneOf) || Array.isArray(copy.anyOf)) {
    const uk = Array.isArray(copy.oneOf) ? "oneOf" : "anyOf";
    const branches = copy[uk] as Record<string, unknown>[];
    const op = rng.int(0, 3);
    if (op === 0 && branches[0]) {
      branches[0] = { oneOf: [branches[0], { type: "null" }] };
      return copy;
    }
    if (op === 1) {
      branches.push({ type: "null" });
      return copy;
    }
    if (op === 2 && branches[0]) {
      branches[0] = mutateLeaf(branches[0], rng);
      return copy;
    }
    return (branches[0] as Record<string, unknown>) ?? copy;
  }
  if (copy.type === "object" && copy.additionalProperties) {
    if (rng.bool()) {
      copy.maxProperties = Math.max(
        1,
        Number(copy.maxProperties ?? 2) + (rng.bool() ? 1 : -1),
      );
    } else {
      copy.propertyNames = { pattern: rng.bool() ? "^[a-z]$" : "^[a-z0-9]+$" };
    }
    return copy;
  }
  return rng.bool() ? { type: "string" } : { oneOf: [copy, { type: "null" }] };
}

function mutateSchema(
  schema: Record<string, unknown>,
  rng: Rng,
): Record<string, unknown> {
  const copy = structuredClone(schema);
  const unionKey = Array.isArray(copy.oneOf)
    ? "oneOf"
    : Array.isArray(copy.anyOf)
      ? "anyOf"
      : undefined;

  if (unionKey && !copy.properties) {
    const branches = copy[unionKey] as Record<string, unknown>[];
    const op = rng.int(0, 3);
    if (op === 0 && branches.length > 1) {
      branches.pop();
    } else if (op === 1) {
      branches.push({
        type: "object",
        additionalProperties: false,
        required: ["kind", "c"],
        properties: {
          kind: { const: "v3" },
          c: { type: "integer", minimum: 0, maximum: 5 },
        },
      });
    } else if (op === 2 && branches[0]) {
      const props = branches[0].properties as Record<
        string,
        Record<string, unknown>
      >;
      if (props.a) props.a = mutateLeaf(props.a, rng);
    } else {
      branches.push({
        type: "object",
        additionalProperties: false,
        required: ["kind"],
        properties: { kind: { const: "v1" }, extra: { type: "string" } },
      });
    }
    return copy;
  }

  const props = (copy.properties ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const req = [...((copy.required as string[] | undefined) ?? [])];
  const keys = Object.keys(props);
  const op = rng.int(0, 10);

  if (op === 0 && keys.length > 0) {
    const k = rng.pick(keys);
    props[k] = mutateLeaf(props[k] as Record<string, unknown>, rng);
  } else if (op === 1) {
    const unused = FIELD_POOL.find((f) => !Object.hasOwn(props, f));
    if (unused) {
      props[unused] = randomLeaf(rng);
      if (rng.bool()) req.push(unused);
    }
  } else if (op === 2 && keys.length > 1) {
    const k = rng.pick(keys);
    delete props[k];
    if (rng.bool(0.5)) {
      const idx = req.indexOf(k);
      if (idx >= 0) req.splice(idx, 1);
    } else if (!req.includes(k)) {
      req.push(k);
    }
  } else if (op === 3 && keys.length > 0) {
    const k = rng.pick(keys);
    const idx = req.indexOf(k);
    if (idx >= 0) req.splice(idx, 1);
    else req.push(k);
  } else if (op === 4) {
    copy.additionalProperties = !copy.additionalProperties;
  } else if (op === 5) {
    if (unionKey) {
      delete copy[unionKey];
    } else if (keys.length >= 2) {
      copy[rng.bool() ? "oneOf" : "anyOf"] = [
        { required: [keys[0]] },
        { required: [keys[1]] },
      ];
    }
  } else if (op === 6 && unionKey) {
    const branches = copy[unionKey] as Record<string, unknown>[];
    if (branches.length > 1 && rng.bool()) branches.pop();
    else branches.push({ required: [rng.pick(FIELD_POOL)] });
  } else if (op === 7 && keys.length > 0) {
    const unused = FIELD_POOL.find((f) => !Object.hasOwn(props, f));
    if (unused && !req.includes(unused)) req.push(unused);
  } else if (op === 8) {
    copy.allOf = [{ required: [rng.pick(keys)] }];
  } else if (op === 9 && unionKey) {
    const other = unionKey === "oneOf" ? "anyOf" : "oneOf";
    copy[other] = copy[unionKey];
    delete copy[unionKey];
  } else if (keys.length > 0) {
    const k = rng.pick(keys);
    props[k] = { type: "string", minLength: 2, maxLength: 3 };
  }
  copy.required = [...new Set(req)];
  return copy;
}

function sampleLeafValues(
  leaf: Record<string, unknown> | undefined,
): unknown[] {
  const vals: unknown[] = [
    "",
    "a",
    "ab",
    "abc",
    "abcdefg",
    "a1",
    "123",
    0,
    1,
    2,
    5,
    10,
    true,
    false,
    null,
    [],
    ["a"],
    ["a", "a"],
    ["a", "b", "c"],
    ["alpha"],
    ["alpha", "alpha"],
    "alpha",
    "beta",
    "gamma",
    "delta",
    {},
    { k: "a" },
    { k: true },
  ];
  if (!leaf) return vals;
  if (Object.hasOwn(leaf, "const")) vals.push(leaf.const);
  if (Array.isArray(leaf.enum)) vals.push(...leaf.enum);
  if (typeof leaf.minimum === "number") {
    vals.push(leaf.minimum - 1, leaf.minimum, leaf.minimum + 1);
  }
  if (typeof leaf.maximum === "number") {
    vals.push(leaf.maximum - 1, leaf.maximum, leaf.maximum + 1);
  }
  return vals;
}

function sampleValidLeaf(
  leaf: Record<string, unknown>,
  rng: Rng,
  defs: Readonly<Record<string, JsonSchema>>,
): unknown {
  if (typeof leaf.$ref === "string") {
    const target = defs[leaf.$ref];
    if (target && typeof target === "object") {
      return sampleValidLeaf(target as Record<string, unknown>, rng, defs);
    }
  }
  if (Object.hasOwn(leaf, "const")) return leaf.const;
  if (Array.isArray(leaf.enum) && leaf.enum.length > 0) {
    return rng.pick(leaf.enum);
  }
  if (Array.isArray(leaf.anyOf) && leaf.anyOf.length > 0) {
    return sampleValidLeaf(
      rng.pick(leaf.anyOf) as Record<string, unknown>,
      rng,
      defs,
    );
  }
  if (Array.isArray(leaf.oneOf) && leaf.oneOf.length > 0) {
    return sampleValidLeaf(
      rng.pick(leaf.oneOf) as Record<string, unknown>,
      rng,
      defs,
    );
  }
  if (leaf.type === "null") return null;
  if (leaf.type === "boolean") return rng.bool();
  if (leaf.type === "integer") {
    const min = typeof leaf.minimum === "number" ? leaf.minimum : 0;
    const max = typeof leaf.maximum === "number" ? leaf.maximum : min + 3;
    return rng.int(min, Math.max(min, max));
  }
  if (leaf.type === "string") {
    const min = typeof leaf.minLength === "number" ? leaf.minLength : 0;
    const max =
      typeof leaf.maxLength === "number" ? leaf.maxLength : Math.max(min, 4);
    const len = rng.int(min, Math.max(min, max));
    return "a".repeat(len);
  }
  if (leaf.type === "object" && leaf.additionalProperties) {
    const maxP =
      typeof leaf.maxProperties === "number" ? leaf.maxProperties : 2;
    const count = rng.int(0, maxP);
    const valSchema =
      typeof leaf.additionalProperties === "object" &&
      leaf.additionalProperties !== null
        ? (leaf.additionalProperties as Record<string, unknown>)
        : { type: "string" };
    const out: Record<string, unknown> = {};
    const keys = ["k", "kk", "a1"];
    for (let i = 0; i < count; i++) {
      out[keys[i] ?? `k${i}`] = sampleValidLeaf(valSchema, rng, defs);
    }
    return out;
  }
  if (leaf.type === "array") {
    const min = typeof leaf.minItems === "number" ? leaf.minItems : 0;
    const max =
      typeof leaf.maxItems === "number" ? leaf.maxItems : Math.max(min, 2);
    const len = rng.int(min, Math.max(min, max));
    const item = (leaf.items ?? { type: "string" }) as Record<string, unknown>;
    const out: unknown[] = [];
    for (let i = 0; i < len; i++) {
      out.push(
        i === 1 && rng.bool(0.3) ? out[0] : sampleValidLeaf(item, rng, defs),
      );
    }
    return out;
  }
  return "a";
}

function sampleFromSchema(
  schema: Record<string, unknown>,
  rng: Rng,
  defs: Readonly<Record<string, JsonSchema>>,
): Record<string, unknown> {
  const union = (schema.oneOf ?? schema.anyOf) as
    | Record<string, unknown>[]
    | undefined;
  if (Array.isArray(union) && !schema.properties) {
    return sampleFromSchema(rng.pick(union), rng, defs);
  }
  const props = (schema.properties ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const req = new Set((schema.required as string[] | undefined) ?? []);
  const obj: Record<string, unknown> = {};
  for (const [k, def] of Object.entries(props)) {
    if (req.has(k) || rng.bool(0.6)) {
      obj[k] = sampleValidLeaf(def, rng, defs);
    }
  }
  for (const r of req) {
    if (!Object.hasOwn(obj, r)) obj[r] = "a";
  }
  if (Array.isArray(union) && union.length > 0 && rng.bool(0.8)) {
    const br = rng.pick(union);
    for (const r of (br.required as string[] | undefined) ?? []) {
      if (!Object.hasOwn(obj, r)) {
        obj[r] = props[r] ? sampleValidLeaf(props[r], rng, defs) : "a";
      }
    }
    const brProps = br.properties as
      | Record<string, Record<string, unknown>>
      | undefined;
    if (brProps) {
      for (const [k, def] of Object.entries(brProps)) {
        obj[k] = sampleValidLeaf(def, rng, defs);
      }
    }
  }
  if (schema.additionalProperties === true && rng.bool(0.3)) {
    obj.extra = "x";
  }
  return obj;
}

function generateCandidates(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  oldDefs: Readonly<Record<string, JsonSchema>>,
  newDefs: Readonly<Record<string, JsonSchema>>,
  rng: Rng,
  sampleCount: number,
): unknown[] {
  const candidates: unknown[] = [{}];
  for (let i = 0; i < sampleCount; i++) {
    candidates.push(sampleFromSchema(a, rng, oldDefs));
    candidates.push(sampleFromSchema(b, rng, newDefs));
  }
  const mergedProps: Record<string, Record<string, unknown>> = {};
  for (const s of [a, b]) {
    if (s.properties && typeof s.properties === "object") {
      Object.assign(mergedProps, s.properties);
    }
  }
  const allKeys = [...new Set([...Object.keys(mergedProps), ...FIELD_POOL])];
  for (let i = 0; i < 12; i++) {
    const obj: Record<string, unknown> = {};
    if (Object.hasOwn(mergedProps, "kind")) {
      obj.kind = rng.pick(["v1", "v2", "v3"]);
    }
    for (const key of allKeys) {
      if (key === "kind") continue;
      if (rng.bool(0.65)) {
        obj[key] = rng.pick(sampleLeafValues(mergedProps[key]));
      }
    }
    candidates.push(obj);
  }
  return candidates;
}

function toAjvSchema(
  schema: Record<string, unknown>,
  defs: Readonly<Record<string, JsonSchema>>,
): Record<string, unknown> {
  const localDefs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(defs)) {
    const name = k.replace(/^oracle\.schema\.json#\/\$defs\//, "");
    localDefs[name] = v;
  }
  const rewritten = JSON.parse(
    JSON.stringify(schema).replaceAll("oracle.schema.json#/$defs/", "#/$defs/"),
  ) as Record<string, unknown>;
  return { ...rewritten, $defs: localDefs };
}

function wrapPair(
  reqBefore: JsonSchema,
  repBefore: JsonSchema,
  reqAfter: JsonSchema,
  repAfter: JsonSchema,
  oldDefs: Readonly<Record<string, JsonSchema>>,
  newDefs: Readonly<Record<string, JsonSchema>>,
): [ContractSnapshot, ContractSnapshot] {
  const mk = (
    id: string,
    req: JsonSchema,
    rep: JsonSchema,
    definitions: Readonly<Record<string, JsonSchema>>,
  ): ContractSnapshot => ({
    schemaVersion: 1,
    id,
    kind: "release",
    commit: "a".repeat(40),
    releasedAt: "2027-01-01",
    gates: { capabilities: [], headers: [], versions: { "oracle.call": [1] } },
    definitions,
    routes: {
      "oracle.call@v1": {
        name: "oracle.call",
        version: 1,
        audiences: ["host"],
        endpoints: [
          {
            method: "POST",
            path: "/v1/oracle",
            listener: "host",
            direction: "client-to-hub",
          },
        ],
        request: { kind: "oracle.call", schema: req },
        replies: [{ kind: "oracle.call", schema: rep }],
        deliveries: [],
      } satisfies RouteSnapshot,
    },
  });
  return [
    mk("old", reqBefore, repBefore, oldDefs),
    mk("new", reqAfter, repAfter, newDefs),
  ];
}

test("differential oracle: compareSnapshots is never laxer than real Draft 2020-12 Ajv validators", () => {
  const envSeed = process.env.HUB_COMPAT_ORACLE_SEED;
  const seed = envSeed ? Number.parseInt(envSeed, 10) : DEFAULT_SEED;
  const envPairs = process.env.HUB_COMPAT_ORACLE_PAIRS;
  const pairCount = envPairs
    ? Number.parseInt(envPairs, 10)
    : DEFAULT_PAIR_COUNT;
  const sampleCount = pairCount > 5_000 ? 10 : 25;
  const rng = new Rng(seed);
  const ajv = new Ajv2020({ strict: false, allErrors: false });

  let checkedPairs = 0;
  let reqCounterexamplesCaught = 0;
  let repCounterexamplesCaught = 0;
  const misses: string[] = [];

  for (let i = 0; i < pairCount; i++) {
    const oldDefs = randomDefs(rng);
    const newDefs = structuredClone(oldDefs);
    const oldSchema = randomObjectSchema(rng);
    let newSchema = oldSchema;
    const edits = rng.int(1, 3);
    for (let e = 0; e < edits; e++) {
      if (rng.bool(0.15)) {
        const dk = rng.bool()
          ? "oracle.schema.json#/$defs/d0"
          : "oracle.schema.json#/$defs/d1";
        newDefs[dk] = mutateLeaf(newDefs[dk] as Record<string, unknown>, rng);
      } else {
        newSchema = mutateSchema(newSchema, rng);
      }
    }
    const validateOld = ajv.compile(toAjvSchema(oldSchema, oldDefs));
    const validateNew = ajv.compile(toAjvSchema(newSchema, newDefs));
    const candidates = generateCandidates(
      oldSchema,
      newSchema,
      oldDefs,
      newDefs,
      rng,
      sampleCount,
    );

    let reqBreak: unknown;
    let hasReqBreak = false;
    let repBreak: unknown;
    let hasRepBreak = false;
    for (const msg of candidates) {
      const okOld = Boolean(validateOld(msg));
      const okNew = Boolean(validateNew(msg));
      if (okOld && !okNew && !hasReqBreak) {
        hasReqBreak = true;
        reqBreak = msg;
      }
      if (okNew && !okOld && !hasRepBreak) {
        hasRepBreak = true;
        repBreak = msg;
      }
      if (hasReqBreak && hasRepBreak) break;
    }

    const [before, after] = wrapPair(
      oldSchema,
      oldSchema,
      newSchema,
      newSchema,
      oldDefs,
      newDefs,
    );
    const findings = compareSnapshots(before, after, []);
    const reqFlagged = findings.some((f) => f.direction === "machine-to-hub");
    const repFlagged = findings.some((f) => f.direction === "hub-to-machine");

    if (hasReqBreak) {
      if (reqFlagged) reqCounterexamplesCaught++;
      else {
        misses.push(
          `pair=${i} seed=${seed} dir=machine-to-hub msg=${JSON.stringify(reqBreak)}\n  old=${JSON.stringify(oldSchema)}\n  new=${JSON.stringify(newSchema)}\n  oldDefs=${JSON.stringify(oldDefs)}\n  newDefs=${JSON.stringify(newDefs)}`,
        );
      }
    }
    if (hasRepBreak) {
      if (repFlagged) repCounterexamplesCaught++;
      else {
        misses.push(
          `pair=${i} seed=${seed} dir=hub-to-machine msg=${JSON.stringify(repBreak)}\n  old=${JSON.stringify(oldSchema)}\n  new=${JSON.stringify(newSchema)}\n  oldDefs=${JSON.stringify(oldDefs)}\n  newDefs=${JSON.stringify(newDefs)}`,
        );
      }
    }
    checkedPairs++;
  }

  console.log(
    `hub-compat-oracle: seed=${seed} pairs=${checkedPairs} reqBreaksCaught=${reqCounterexamplesCaught} repBreaksCaught=${repCounterexamplesCaught} misses=${misses.length}`,
  );
  expect(reqCounterexamplesCaught).toBeGreaterThan(20);
  expect(repCounterexamplesCaught).toBeGreaterThan(20);
  expect(misses).toEqual([]);
}, 180_000);
