import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadIndex, refreshIndex } from "./index-file.ts";
import { readQuintSource } from "./quint-source.ts";
import { staticFindings } from "./static-check.ts";
import {
  editFile,
  editIndex,
  opOf,
  REPO,
  ruleOf,
  scratchRoot,
  transitionOf,
} from "./fixture.test-helper.ts";

const roots: string[] = [];
function fresh(): string {
  const root = scratchRoot();
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function problems(root: string): string[] {
  const loaded = loadIndex(root);
  if (loaded.index === undefined) return [...loaded.problems];
  return staticFindings(root, loaded.index).map((f) => f.problem);
}

describe("the committed index", () => {
  test("covers every required rule, transition and catalog operation", () => {
    const loaded = loadIndex(REPO);
    expect(loaded.problems).toEqual([]);
    expect(loaded.index).toBeDefined();
    if (loaded.index === undefined) return;
    expect(staticFindings(REPO, loaded.index).map((f) => f.problem)).toEqual(
      [],
    );
  });

  test("names the seven required boundaries of the verification chapter", () => {
    const loaded = loadIndex(REPO);
    const boundaries = new Set(loaded.index?.rules.map((r) => r.boundary));
    for (const boundary of [
      "Instance boundaries",
      "Access",
      "Scheduling",
      "Publication",
      "Recovery",
      "Dependency recovery",
      "Decisions",
    ])
      expect(boundaries.has(boundary)).toBe(true);
  });
});

describe("a broken index fails", () => {
  test("a model action without a mapping", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const rule = ruleOf(i, "access");
      rule.transitions = rule.transitions.filter(
        (t) => t.action !== "closeOther",
      );
    });
    expect(problems(root).join("\n")).toContain(
      "model action closeOther has no entry in transitions",
    );
  });

  test("a stale transition for an action the model no longer has", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const rule = ruleOf(i, "instance-boundary");
      rule.transitions.push({
        action: "vanished",
        kind: "environment",
        operations: [],
        assumption: rule.assumptions[0]?.id ?? "",
        note: "gone",
      });
    });
    expect(problems(root).join("\n")).toContain(
      "transition vanished is not an action",
    );
  });

  test("a model moved without updating the index", () => {
    const root = fresh();
    renameSync(
      join(root, "formal/quint/hub/access.qnt"),
      join(root, "formal/quint/hub/accessMoved.qnt"),
    );
    expect(problems(root).join("\n")).toContain(
      "access.qnt does not exist (moved or deleted)",
    );
  });

  test("a model changed after the index recorded it", () => {
    const root = fresh();
    editFile(
      root,
      "formal/quint/hub/decisions.qnt",
      (text) => `${text}\n// edited\n`,
    );
    expect(problems(root).join("\n")).toContain(
      "changed since the index recorded it",
    );
  });

  test("an operation the catalog gained", () => {
    const root = fresh();
    editIndex(root, (i) => {
      i.operations = i.operations.filter((o) => o.id !== "OP-HOST-04");
    });
    expect(problems(root).join("\n")).toContain(
      "catalog operation OP-HOST-04 (work.claim) is not classified",
    );
  });

  test("an operation the catalog dropped", () => {
    const root = fresh();
    editFile(root, "design/hub-protocol/catalog-host-and-worker.md", (text) =>
      text.replace(
        /### `OP-HOST-21` — `work\.decline`/,
        "### `OP-HOST-21` — `work.declined-renamed`",
      ),
    );
    expect(problems(root).join("\n")).toContain("OP-HOST-21");
  });

  test("a handler moved to another catalog file with its mapping dropped", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const op = opOf(i, "OP-EFF-02");
      op.rules = [];
      op.disposition = "not-modeled";
      op.reason = "moved";
      op.spec = "design/hub-protocol/catalog-moved.md";
    });
    const found = problems(root).join("\n");
    expect(found).toContain("OP-EFF-02");
    expect(found).toContain("moved");
  });

  test("a changed specification whose model stayed the same", () => {
    const root = fresh();
    editFile(root, "design/hub-protocol/catalog-host-and-worker.md", (text) =>
      text.replace(
        "Allows hub to track host lag accurately",
        "Lets the hub track host lag accurately",
      ),
    );
    expect(problems(root).join("\n")).toContain(
      "OP-HOST-02: its catalog section changed",
    );
  });

  test("a required rule without a model", () => {
    const root = fresh();
    editIndex(root, (i) => {
      i.rules = i.rules.filter((r) => r.id !== "dependency-recovery");
      for (const op of i.operations)
        op.rules = op.rules.filter((r) => r !== "dependency-recovery");
    });
    expect(problems(root).join("\n")).toContain(
      'required rule "Dependency recovery"',
    );
  });

  test("a rule that dropped the document's deliberate fault", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const fault = ruleOf(i, "decisions").faults[0];
      if (fault !== undefined) fault.fault = "Something milder.";
    });
    expect(problems(root).join("\n")).toContain(
      "does not carry the required fault",
    );
  });

  test("an unmodeled authority operation without an issue", () => {
    const root = fresh();
    editIndex(root, (i) => {
      delete opOf(i, "OP-ID-05").issue;
    });
    expect(problems(root).join("\n")).toContain(
      "OP-ID-05: authority or ordering risk",
    );
  });

  test("a fault whose step is not a declared driver", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const fault = ruleOf(i, "instance-boundary").faults[0];
      if (fault !== undefined) fault.step = "missingDriver";
    });
    expect(problems(root).join("\n")).toContain(
      "missingDriver, which is not a declared driver",
    );
  });

  test("an environment event without an assumption", () => {
    const root = fresh();
    editIndex(root, (i) => {
      delete transitionOf(ruleOf(i, "publication"), "expire").assumption;
    });
    expect(problems(root).join("\n")).toContain(
      "environment event expire names no declared assumption",
    );
  });

  test("a proof or replay marked done without evidence", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const rule = ruleOf(i, "instance-boundary");
      rule.proof = {
        status: "proved",
        obligation: "x",
        theorems: ["no_such_theorem"],
      };
      rule.replay = {
        status: "ready",
        obligation: "x",
        adapter: "tools/formal/missing.ts",
        tests: [],
      };
    });
    const found = problems(root).join("\n");
    expect(found).toContain(
      "proof no_such_theorem is not declared under formal/",
    );
    expect(found).toContain(
      "replay reference tools/formal/missing.ts is not a runnable TypeScript file",
    );
    expect(found).toContain("a ready replay lists no test");
  });

  test("a replay whose adapter is a directory", () => {
    const root = fresh();
    mkdirSync(join(root, "tools/formal/adapter"), { recursive: true });
    writeFileSync(join(root, "tools/formal/adapter.test.ts"), "x\n");
    editIndex(root, (i) => {
      ruleOf(i, "instance-boundary").replay = {
        status: "ready",
        obligation: "x",
        adapter: "tools/formal/adapter",
        tests: ["tools/formal/adapter.test.ts"],
      };
    });
    expect(problems(root).join("\n")).toContain(
      "replay reference tools/formal/adapter is not a runnable TypeScript file",
    );
  });

  test("a proof marked ready and a replay marked proved", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const rule = ruleOf(i, "instance-boundary");
      rule.proof = { status: "ready", obligation: "x" };
      rule.replay = { status: "proved", obligation: "x" };
    });
    const found = problems(root).join("\n");
    expect(found).toContain("proof status ready is not planned or proved");
    expect(found).toContain("replay status proved is not planned or ready");
  });

  test("a theorem named only in a comment is not declared", () => {
    const root = fresh();
    mkdirSync(join(root, "formal/Fake"), { recursive: true });
    writeFileSync(
      join(root, "formal/Fake/T.lean"),
      "-- theorem only_in_comment : True := trivial\n/- theorem in_block : True := trivial -/\ntheorem real_one : True := trivial\n",
    );
    editIndex(root, (i) => {
      ruleOf(i, "instance-boundary").proof = {
        status: "proved",
        obligation: "x",
        theorems: ["only_in_comment", "in_block", "real_one", "real.*"],
      };
    });
    const found = problems(root).filter((p) => p.includes("proof "));
    expect(found.join("\n")).toContain("only_in_comment is not declared");
    expect(found.join("\n")).toContain("in_block is not declared");
    expect(found.join("\n")).toContain("real.* is not a theorem name");
    expect(found.join("\n")).not.toContain("real_one");
  });

  test("a theorem named only inside a Lean string is not declared", () => {
    const root = fresh();
    mkdirSync(join(root, "formal/Fake"), { recursive: true });
    writeFileSync(
      join(root, "formal/Fake/T.lean"),
      'def note : String := "a line with theorem in_string : True := x"\ndef other : String := "-- not a comment"\ntheorem real_one : True := trivial\n',
    );
    editIndex(root, (i) => {
      ruleOf(i, "instance-boundary").proof = {
        status: "proved",
        obligation: "x",
        theorems: ["in_string", "real_one"],
      };
    });
    const found = problems(root).join("\n");
    expect(found).toContain("in_string is not declared");
    expect(found).not.toContain("real_one is not declared");
  });

  test("a replay named by a document is not runnable evidence", () => {
    const root = fresh();
    editIndex(root, (i) => {
      ruleOf(i, "instance-boundary").replay = {
        status: "ready",
        obligation: "x",
        adapter: "formal/README.md",
        tests: ["formal/README.md"],
      };
    });
    expect(problems(root).join("\n")).toContain(
      "replay reference formal/README.md is not a runnable TypeScript file",
    );
  });

  test("two checks that would write the same output name are refused", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const rule = ruleOf(i, "instance-boundary");
      const fault = rule.faults[0];
      if (fault === undefined) throw new Error("fault");
      rule.faults.push({ ...fault, fault: `${fault.fault} again` });
    });
    expect(problems(root).join("\n")).toContain("would share the output name");
  });

  test("a placeholder issue number", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const rule = ruleOf(i, "instance-boundary");
      rule.proof = { status: "planned", obligation: "x", issue: "#0" };
      opOf(i, "OP-HOST-02").issue = "#0";
    });
    const found = problems(root).join("\n");
    expect(found).toContain("planned proof names no issue");
    expect(found).toContain("OP-HOST-02: authority or ordering risk");
  });

  test("an unsafe identifier or an unbounded step count", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const rule = ruleOf(i, "access");
      const fault = rule.faults[0];
      if (fault === undefined) throw new Error("access has a fault");
      fault.id = "../../escape";
      Reflect.set(fault, "maxSteps", "8");
    });
    const loaded = loadIndex(root);
    expect(loaded.problems.join("\n")).toContain("safe identifier");
    expect(loaded.problems.join("\n")).toContain("maxSteps must be an integer");
    editIndex(root, (i) => {
      ruleOf(i, "access").id = "a/b";
      for (const fault of ruleOf(i, "decisions").faults) fault.maxSteps = 0;
      ruleOf(i, "recovery").bounds.maxSteps = 100000;
    });
    expect(loadIndex(root).problems.join("\n")).toContain(
      "rules[1].id must be a safe identifier",
    );
  });

  test("an action listed twice, and operations credited to a driver", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const rule = ruleOf(i, "access");
      const first = rule.transitions[0];
      if (first === undefined) throw new Error("access has transitions");
      rule.transitions.push({ ...first });
      transitionOf(rule, "step").operations = ["OP-EFF-07"];
    });
    const found = problems(root).join("\n");
    expect(found).toContain("has more than one entry in transitions");
    expect(found).toContain("driver step lists operations");
  });

  test("a rule that models an operation only through a driver", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const rule = ruleOf(i, "access");
      const op = rule.transitions.find((t) => t.kind === "transition");
      if (op === undefined) throw new Error("access has a transition");
      const moved = [...op.operations];
      op.operations = [];
      op.kind = "driver";
      transitionOf(rule, "step").operations = moved;
    });
    expect(problems(root).join("\n")).toContain(
      "has no transition that models it",
    );
  });

  test("a catalog operation without one valid matrix risk row", () => {
    const root = fresh();
    editFile(root, "design/hub-protocol/verification-matrix.md", (text) =>
      text
        .replace(
          "| `OP-HOST-02` `host.ack` | B |",
          "| `OP-HOST-02` `host.ack` | Z |",
        )
        .replace(
          "| `OP-ID-01` `epoch.fetch` | A |",
          "| `OP-ID-01` `epoch.fetch` | A |\n| `OP-ID-01` `epoch.fetch` | A |",
        ),
    );
    const found = problems(root).join("\n");
    expect(found).toContain("OP-HOST-02 has no valid risk class");
    expect(found).toContain("lists OP-ID-01 more than once");
  });

  test("an indented or mislabelled matrix row is reported, not skipped", () => {
    const indented = fresh();
    editFile(indented, "design/hub-protocol/verification-matrix.md", (text) =>
      text.replace(
        "| `OP-HOST-02` `host.ack` | B |",
        "  | `OP-HOST-02` `host.ack` | B |\n | `OP-ID-01` `epoch.fetch` | A |",
      ),
    );
    expect(problems(indented).join("\n")).toContain(
      "lists OP-ID-01 more than once",
    );
    const wrongKind = fresh();
    editFile(wrongKind, "design/hub-protocol/verification-matrix.md", (text) =>
      text.replace(
        "| `OP-HOST-02` `host.ack` | B |",
        "| `OP-HOST-02` `unrelated.kind` | B |",
      ),
    );
    expect(problems(wrongKind).join("\n")).toContain(
      "operation row that is not in the form of its operation id, catalog kind and risk class",
    );
  });

  test("an indented catalog heading is surfaced, and a malformed registry entry is reported", () => {
    const root = fresh();
    editFile(
      root,
      "design/hub-protocol/catalog-host-and-worker.md",
      (text) => `${text}\n  ### \`OP-HOST-98\` - \`host.indented\` (v: 1)\n`,
    );
    expect(problems(root).join("\n")).toContain("outside the inventory");
    const other = fresh();
    editFile(other, "design/hub-protocol/schemas/registry.json", (text) => {
      const registry = JSON.parse(text);
      registry.operations.push(
        null,
        { opId: 3 },
        { ...registry.operations[0] },
      );
      return JSON.stringify(registry);
    });
    const found = problems(other).join("\n");
    expect(found).toContain("has no string opId and kind");
    expect(found).toContain("more than once");
  });

  test("a catalog heading the reader misses, and a kind that differs from the registry", () => {
    const root = fresh();
    editFile(
      root,
      "design/hub-protocol/catalog-host-and-worker.md",
      (text) => `${text}\n### \`OP-HOST-99\` - \`host.extra\` (v: 1)\n`,
    );
    expect(problems(root).join("\n")).toContain("outside the inventory");
    const other = fresh();
    editFile(other, "design/hub-protocol/schemas/registry.json", (text) =>
      text.replace('"kind": "host.ack"', '"kind": "host.acknowledge"'),
    );
    const found = problems(other).join("\n");
    expect(found).toContain('OP-HOST-02 is "host.ack" in the catalog');
  });

  test("an index kind that differs from the catalog's", () => {
    const root = fresh();
    editIndex(root, (i) => {
      opOf(i, "OP-HOST-02").kind = "host.renamed";
    });
    expect(problems(root).join("\n")).toContain(
      "index records kind host.renamed",
    );
  });

  test("a required-rules table that lost its heading or a link", () => {
    const root = fresh();
    editFile(root, "design/hub-verification.md", (text) =>
      text.replace("## Which rules to prove", "## Which rules to check"),
    );
    expect(problems(root).join("\n")).toContain(
      'has no "Which rules to prove" section',
    );
    const linkless = fresh();
    editFile(linkless, "design/hub-verification.md", (text) =>
      text.replace(
        "| [Scheduling](hosted-hub.md#what-makes-work-eligible) |",
        "| Scheduling |",
      ),
    );
    expect(problems(linkless).join("\n")).toContain(
      "a row of the required-rules table has no linked boundary",
    );
    const noTarget = fresh();
    editFile(noTarget, "design/hub-verification.md", (text) =>
      text.replace(
        "| [Scheduling](hosted-hub.md#what-makes-work-eligible) |",
        "| [Scheduling] |",
      ),
    );
    expect(problems(noTarget).join("\n")).toContain(
      "a row of the required-rules table has no linked boundary",
    );
    // An indented row is still a row: it is read, not skipped.
    const indented = fresh();
    editFile(indented, "design/hub-verification.md", (text) =>
      text.replace(
        "| [Scheduling](hosted-hub.md#what-makes-work-eligible) |",
        "  | [Scheduling] |",
      ),
    );
    expect(problems(indented).join("\n")).toContain(
      "a row of the required-rules table has no linked boundary",
    );
  });

  test("a property another module declares does not stand in for this one's", () => {
    const root = fresh();
    editFile(
      root,
      "formal/quint/hub/access.qnt",
      (text) =>
        `${text.replace("val noStaleLaunch", "val noStaleLaunchRenamed")}\nmodule other {\n  val noStaleLaunch = true\n}\n`,
    );
    const found = problems(root).join("\n");
    expect(found).toContain("property noStaleLaunch is not defined");
  });

  test("an action declared on the same line as another declaration is still counted", () => {
    const root = fresh();
    editFile(root, "formal/quint/hub/access.qnt", (text) =>
      text.replace("action regrant", "action sneaky = true; action regrant"),
    );
    expect(problems(root).join("\n")).toContain(
      "model action sneaky has no entry in transitions",
    );
  });

  test("an index that is not shaped like one", () => {
    const root = fresh();
    editIndex(root, (i) => {
      Reflect.deleteProperty(ruleOf(i, "instance-boundary"), "model");
      i.timeoutMs = 0;
    });
    const found = problems(root).join("\n");
    expect(found).toContain("model must be an object");
    expect(found).toContain("timeoutMs must be a positive integer");
  });
});

describe("refreshing digests", () => {
  test("refuses a changed specification with no model change and no reason", () => {
    const root = fresh();
    editFile(root, "design/hub-protocol/catalog-host-and-worker.md", (text) =>
      text.replace(
        "Allows hub to track host lag accurately",
        "Lets the hub track host lag accurately",
      ),
    );
    const loaded = loadIndex(root).index;
    if (loaded === undefined) throw new Error("index");
    const refused = refreshIndex(root, loaded, new Map());
    expect(refused.refusals.join("\n")).toContain("OP-HOST-02");
    const accepted = refreshIndex(
      root,
      loaded,
      new Map([["OP-HOST-02", "Wording only."]]),
    );
    expect(accepted.refusals).toEqual([]);
    const entry = accepted.index.operations.find((o) => o.id === "OP-HOST-02");
    expect(entry?.unchangedReason).toBe("Wording only.");
    expect(staticFindings(root, accepted.index)).toEqual([]);
  });

  test("accepts a changed specification when its model changed too", () => {
    const root = fresh();
    editFile(root, "design/hub-protocol/catalog-host-and-worker.md", (text) =>
      text.replace(
        "Dispatcher durably fsyncs received events locally",
        "The dispatcher durably fsyncs received events locally",
      ),
    );
    editFile(
      root,
      "formal/quint/hub/instanceBoundary.qnt",
      (text) => `${text}\n// reviewed\n`,
    );
    const loaded = loadIndex(root).index;
    if (loaded === undefined) throw new Error("index");
    const refreshed = refreshIndex(root, loaded, new Map());
    expect(refreshed.refusals).toEqual([]);
    expect(staticFindings(root, refreshed.index)).toEqual([]);
  });
});

describe("reading a Quint source", () => {
  test("a string holding a comment marker and a keyword declares nothing", () => {
    const source = readQuintSource(
      'module m {\n  val note = "contains action phantom and https://example.test"\n  action real = x\' = 1 // action fake\n  /* action blocked */\n}\n',
    );
    expect(source.actions).toEqual(["real"]);
    expect(source.vals).toEqual(["note"]);
  });
});
