import { afterEach, describe, expect, test } from "bun:test";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadIndex, refreshIndex } from "./index-file.ts";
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
      "replay reference tools/formal/missing.ts does not exist",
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
