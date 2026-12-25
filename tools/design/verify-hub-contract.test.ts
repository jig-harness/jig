import { describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DOCUMENTS } from "../../packages/protocol/src/contract/index.ts";
import { derived, type Json } from "./hub-contract-samples.ts";
import {
  canonical,
  type ContractReport,
  fixtures,
  judges,
  samples,
  verifyHubContract,
} from "./verify-hub-contract.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const INPUT_SET = "design/hub-protocol/contract-inputs.json";

const emptyReport = (): ContractReport => ({
  failures: [],
  counts: {
    definitions: 0,
    fixtures: 0,
    valid: 0,
    hostile: 0,
    opaque: 0,
    synthesized: 0,
  },
  timings: {},
});

describe("the portable contract against the frozen inputs", () => {
  test("the declarations reproduce the frozen contract and both validators agree", async () => {
    const report = await verifyHubContract(ROOT);
    expect(report.failures).toEqual([]);
    const frozen = DOCUMENTS.reduce((n, doc) => {
      const file = join(ROOT, "design/hub-protocol/schemas", doc.file);
      return (
        n + Object.keys(JSON.parse(readFileSync(file, "utf8")).$defs).length
      );
    }, 0);
    expect(report.counts.definitions).toBe(frozen);
    expect(report.counts.valid).toBeGreaterThanOrEqual(frozen);
    expect(report.counts.hostile).toBeGreaterThan(report.counts.valid);
    expect(report.counts.opaque).toBeGreaterThan(0);
  }, 60_000);

  test("the input set digests the schemas the declarations reproduce", () => {
    const set = JSON.parse(readFileSync(join(ROOT, INPUT_SET), "utf8")) as {
      inputs: { path: string }[];
    };
    expect(set.inputs.map((i) => i.path)).toContain(
      "design/hub-protocol/schemas",
    );
  });

  test("a declaration that drifts from the frozen schema fails", async () => {
    const drifted = DOCUMENTS.map((doc) =>
      doc.file === "common.schema.json"
        ? {
            ...doc,
            definitions: {
              ...doc.definitions,
              // A plain JSON Schema object is a valid declaration too.
              idToken: {
                type: "string",
                minLength: 1,
                maxLength: 64,
                pattern: "^[A-Za-z0-9._-]+$",
              },
            },
          }
        : doc,
    );
    const report = await verifyHubContract(ROOT, drifted);
    expect(report.failures).toContain(
      "common.schema.json#/$defs/idToken: the declaration does not reproduce the frozen schema",
    );
  }, 60_000);
});

describe("the old and new comparison catches a wrong validator", () => {
  test("one that coerces, overflows, admits unknown keys or changes the value", async () => {
    const setup = await verifyHubContract(ROOT);
    expect(setup.failures).toEqual([]);
    const report = emptyReport();
    const j = await judges(ROOT, DOCUMENTS, report.failures);
    const harvested = new Map<string, unknown[]>();
    fixtures(ROOT, j, harvested, report.failures);
    expect(report.failures).toEqual([]);
    const accept = () => true;
    j.fresh.set("epochMs", accept);
    // An old validator refusing for the wrong reason: the sample proves nothing.
    j.why.set("durationMs", () => new Set(["required"]));
    j.fresh.set("hostLeaveRequest", accept);
    const envelope = j.fresh.get("errorEnvelope");
    if (envelope === undefined) throw new Error("no errorEnvelope validator");
    // A reader that drops a map key it does not know.
    j.fresh.set("errorEnvelope", (value) => {
      const details = (value as { payload?: { details?: unknown } } | null)
        ?.payload?.details;
      if (typeof details === "object" && details !== null)
        delete (details as Record<string, unknown>).aB;
      return envelope(value);
    });
    samples(j, harvested, report);
    const text = report.failures.join("\n");
    expect(text).toContain(
      "epochMs : integer sent as a string: old refuses, new accepts",
    );
    expect(text).toContain(
      "epochMs : 2^53 (integer overflow): old refuses, new accepts",
    );
    expect(text).toMatch(
      /hostLeaveRequest \/: unknown key \w+ beside \w+: old refuses, new accepts/,
    );
    expect(text).toContain("errorEnvelope /payload/details: opaque keys");
    expect(text).toContain("validation changed the value");
    expect(text).toContain(
      "durationMs : integer sent as a string: refused for required, not for type",
    );
  }, 60_000);
});

describe("the comparison reads schemas as schemas and data as data", () => {
  test("instance data under const is never read as a schema", () => {
    const frozen = canonical({ const: { type: "string", const: "value" } });
    const fresh = canonical({ const: { const: "value" } });
    expect(JSON.stringify(frozen)).not.toBe(JSON.stringify(fresh));
  });

  test("a const fixes its own type only at a schema node", () => {
    expect(canonical({ type: "string", const: "a" })).toEqual({ const: "a" });
    expect(
      canonical({
        type: "object",
        properties: { type: { const: "a", type: "string" } },
      }),
    ).toEqual({ properties: { type: { const: "a" } }, type: "object" });
  });
});

describe("the samples reach what a validator could ignore", () => {
  const schema: Json = {
    type: "object",
    additionalProperties: false,
    required: ["m", "l", "s", "n"],
    properties: {
      m: {
        type: "object",
        propertyNames: { pattern: "^[a-z]+$" },
        additionalProperties: { type: "integer", minimum: 0, maximum: 9 },
        maxProperties: 3,
      },
      l: {
        type: "array",
        uniqueItems: true,
        minItems: 1,
        maxItems: 2,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["x"],
          properties: { x: { type: "integer", minimum: 0, maximum: 9 } },
        },
      },
      s: { type: "string", maxLength: 2 },
      n: { type: "integer", minimum: 0, maximum: 2 ** 53 - 1 },
    },
  };
  const sample = { m: { a: 1 }, l: [{ x: 1 }], s: "😀😀", n: 2 ** 52 };
  const hostile = derived(schema, sample, new Map()).hostile;
  const labelled = (text: string) => hostile.find((h) => h.label === text);

  test("a map's values, a list's items and uniqueness", () => {
    expect(labelled("/m/a: minimum - 1")).toBeDefined();
    expect(labelled("/m/a: maximum + 1")).toBeDefined();
    expect(labelled("/l/0/x: minimum - 1")).toBeDefined();
    expect(labelled("/l: a duplicate item")).toBeDefined();
  });

  test("a length counted in characters and a fraction that survives rounding", () => {
    const long = labelled("/s: longer than maxLength")?.value as {
      s: string;
    };
    expect(Array.from(long.s)).toHaveLength(3);
    const fraction = labelled("/n: fraction in an integer")?.value as {
      n: number;
    };
    expect(fraction.n).toBe(0.5);
  });

  test("a fraction that isolates the type inside a positive minimum", () => {
    const positive: Json = {
      type: "object",
      additionalProperties: false,
      required: ["s"],
      properties: { s: { type: "integer", minimum: 1, maximum: 9 } },
    };
    const fraction = derived(positive, { s: 4 }, new Map()).hostile.find(
      (h) => h.label === "/s: fraction in an integer",
    )?.value as { s: number };
    expect(fraction.s).toBeGreaterThanOrEqual(1);
    expect(fraction.s).toBeLessThanOrEqual(9);
    expect(Number.isInteger(fraction.s)).toBe(false);
  });

  test("a duplicate item that keeps a list at its maxItems", () => {
    const bounded: Json = {
      type: "object",
      additionalProperties: false,
      required: ["l"],
      properties: {
        l: {
          type: "array",
          uniqueItems: true,
          minItems: 1,
          maxItems: 2,
          items: { type: "integer", minimum: 0, maximum: 9 },
        },
      },
    };
    const list = derived(bounded, { l: [1, 2] }, new Map()).hostile.find(
      (h) => h.label === "/l: a duplicate item",
    )?.value as { l: number[] };
    expect(list.l).toHaveLength(2);
    expect(new Set(list.l).size).toBe(1);
  });
});

describe("the regenerated files match an in-process run", () => {
  test("a hand edit to the messages output fails the inventory", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "jig-contract-inventory-"));
    try {
      const protocol = join(ROOT, "packages", "protocol");
      for (const sub of ["scripts", "schema", "src", "package.json"])
        cpSync(
          join(protocol, sub),
          join(scratch, "packages", "protocol", sub),
          {
            recursive: true,
          },
        );
      symlinkSync(
        join(ROOT, "node_modules"),
        join(scratch, "node_modules"),
        "junction",
      );
      mkdirSync(join(scratch, "design", "hub-protocol", "schemas"), {
        recursive: true,
      });
      writeFileSync(join(scratch, ".gitignore"), "packages/*/generated/\n");
      const generate = join(
        scratch,
        "packages",
        "protocol",
        "scripts",
        "generate.ts",
      );
      const text = readFileSync(generate, "utf8");
      const anchor = "prune(dir);";
      if (!text.includes(anchor))
        throw new Error("generate.ts has no prune anchor to hand-edit around");
      writeFileSync(
        generate,
        text.replace(
          anchor,
          `writeFileSync(join(dir, "messages.ts"), \`\${readFileSync(join(dir, "messages.ts"), "utf8")}// hand edit\\n\`);\n${anchor}`,
        ),
      );
      const git = (...args: string[]) => {
        const run = Bun.spawnSync([
          "git",
          "-C",
          scratch,
          "-c",
          "commit.gpgsign=false",
          ...args,
        ]);
        if (run.exitCode !== 0)
          throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
      };
      git("init", "-q");
      git("config", "user.email", "fixture@example.invalid");
      git("config", "user.name", "Fixture");
      git("add", "-A");
      git("commit", "-q", "-m", "fixture");
      const report = await verifyHubContract(scratch);
      expect(report.failures.join("\n")).toContain(
        "generated/messages.ts differs from a second run of the generator",
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("the comparison catches a validator that edits its input", () => {
  test("a field, not only a map key", async () => {
    const j = await judges(ROOT, DOCUMENTS, []);
    const leave = j.fresh.get("hostLeaveRequest");
    if (leave === undefined) throw new Error("no hostLeaveRequest validator");
    const harvested = new Map<string, unknown[]>();
    const report = emptyReport();
    fixtures(ROOT, j, harvested, report.failures);
    j.fresh.set("hostLeaveRequest", (value) => {
      const verdict = leave(value);
      if (typeof value === "object" && value !== null)
        (value as Record<string, unknown>).extra = 1;
      return verdict;
    });
    samples(j, harvested, report);
    expect(report.failures.join("\n")).toContain("hostLeaveRequest");
    expect(report.failures.join("\n")).toContain("validation changed");
  }, 60_000);

  test("a rejected fixture refused for another keyword", async () => {
    const report = emptyReport();
    const j = await judges(ROOT, DOCUMENTS, report.failures);
    const manifest = JSON.parse(
      readFileSync(
        join(ROOT, "design/hub-protocol/fixtures/manifest.json"),
        "utf8",
      ),
    ) as {
      fixtures: { schemaRef: string; expectedKeywords?: string[] }[];
    };
    const entry = manifest.fixtures.find(
      (f) => f.expectedKeywords !== undefined,
    );
    if (entry === undefined) throw new Error("no rejected fixture");
    const name = entry.schemaRef.split("/").at(-1) as string;
    j.why.set(name, () => new Set(["unrelated"]));
    fixtures(ROOT, j, new Map(), report.failures);
    expect(report.failures.join("\n")).toContain("refused for unrelated");
  }, 60_000);
});
