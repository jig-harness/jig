import { expect, test } from "bun:test";
import {
  compareRuns,
  type LocatedCase as Case,
  type Run,
} from "./check-test-changes.ts";

type Pair = [Case, Case];

const same = (left: Case, right: Case) => left.name === right.name;
const sameFile = (left: Case, right: Case) => left.file === right.file;
const sameContext = (left: Case, right: Case) =>
  left.classname === right.classname &&
  left.suite.length === right.suite.length &&
  left.suite.every((name, i) => name === right.suite[i]);
const ranks = [
  (a: Case, b: Case) => same(a, b) && sameContext(a, b) && sameFile(a, b),
  (a: Case, b: Case) =>
    same(a, b) && sameContext(a, b) && Boolean(a.classname || a.suite.length),
  (a: Case, b: Case) => same(a, b) && sameFile(a, b),
  same,
];

function allAssignments(base: Case[], head: Case[]): Pair[][] {
  const mostMatches = Math.min(base.length, head.length);
  function visit(i: number, available: Case[], matches: Pair[]): Pair[][] {
    if (matches.length === mostMatches) return [matches];
    const old = base[i];
    if (!old || base.length - i < mostMatches - matches.length) return [];
    return [
      ...visit(i + 1, available, matches),
      ...available.flatMap((next) =>
        visit(
          i + 1,
          available.filter((other) => other !== next),
          [...matches, [old, next]],
        ),
      ),
    ];
  }
  return visit(0, head, []);
}

const observation = (c: Case) =>
  c.skipped ? "skipped" : (c.assertions ?? "ran");
const label = (c: Case) => {
  const context = [...c.suite, ...(c.classname ? [c.classname] : [])].join(
    " › ",
  );
  return context ? `${c.name} \\[${context}\\]` : c.name;
};
const detail = (c: Case) => {
  const seen = observation(c);
  return `${label(c)} (${c.file}, ${typeof seen === "number" ? `${seen} assertions` : seen})`;
};
const sorted = (values: string[]) =>
  values.toSorted((a, b) => (a < b ? -1 : Number(a > b)));
const signature = (pairs: Pair[]) =>
  JSON.stringify(
    sorted(pairs.map(([a, b]) => JSON.stringify([detail(a), detail(b)]))),
  );

function oracleMatches(base: Case[], head: Case[]) {
  const gone = new Set(base);
  const added = new Set(head);
  const pairs: Pair[] = [];
  const unresolved: [Case[], Case[]][] = [];
  for (const [rank, allows] of ranks.entries()) {
    for (const witness of gone) {
      const right = [...added].filter((b) => allows(witness, b));
      const [anchor] = right;
      if (!anchor) continue;
      const left = [...gone].filter((a) => allows(a, anchor));
      const assignments = allAssignments(left, right);
      // A perfect assignment preserving every observation is enough to account
      // for an unchanged multiset at the original identity.
      if (
        rank === 0 &&
        left.length === right.length &&
        assignments.some((matches) =>
          matches.every(([a, b]) => observation(a) === observation(b)),
        )
      ) {
        left.forEach((a) => {
          gone.delete(a);
        });
        right.forEach((b) => {
          added.delete(b);
        });
        continue;
      }
      if (new Set(assignments.map(signature)).size > 1) {
        unresolved.push([left, right]);
        left.forEach((a) => {
          gone.delete(a);
        });
        right.forEach((b) => {
          added.delete(b);
        });
        continue;
      }
      const [assignment] = assignments;
      if (!assignment) throw new Error("A candidate group has no assignment");
      for (const [a, b] of assignment) {
        pairs.push([a, b]);
        gone.delete(a);
        added.delete(b);
      }
    }
  }
  return { gone, added, pairs, unresolved };
}

function findings(row: string, a: string, b = "") {
  return JSON.stringify([row, a, b]);
}

function expected(base: Run, head: Run, full: boolean): string[] {
  const scope = full
    ? base.files.union(head.files)
    : base.files.intersection(head.files);
  const { gone, added, pairs, unresolved } = oracleMatches(
    base.cases,
    head.cases,
  );
  const rows: string[] = [];
  for (const c of gone)
    if (scope.has(c.file) && !c.skipped)
      rows.push(findings(c.file, `Gone · ${label(c)}`));
  for (const c of added)
    if (scope.has(c.file)) rows.push(findings(c.file, `New · ${label(c)}`));
  for (const [a, b] of pairs) {
    if (a.skipped || (!scope.has(a.file) && !scope.has(b.file))) continue;
    const path = scope.has(a.file) ? a.file : b.file;
    const reason = b.skipped ? `Skipped · ${label(b)}` : reduction(a, b);
    if (!reason) continue;
    const old = `Ran · ${label(a)}${a.file === path ? "" : ` (from ${a.file})`}`;
    rows.push(
      findings(path, old, reason + (b.file === path ? "" : ` (in ${b.file})`)),
    );
  }
  for (const [left, right] of unresolved) {
    const path = sorted(
      [...left, ...right].map((c) => c.file).filter((file) => scope.has(file)),
    )[0];
    if (path)
      rows.push(
        findings(
          path,
          `Undecided · ${sorted(left.map(detail)).join(" / ")}`,
          `Undecided · ${sorted(right.map(detail)).join(" / ")}`,
        ),
      );
  }
  return sorted(rows);
}

function reduction(a: Case, b: Case): string | undefined {
  if (
    a.assertions === undefined ||
    b.assertions === undefined ||
    a.assertions <= b.assertions
  )
    return;
  return `Fewer assertions · ${label(b)} (${a.assertions} → ${b.assertions})`;
}

function rendered(text: string): string[] {
  const rows: string[] = [];
  let path = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("**")) path = line.slice(2, -2);
    const [, base, head] = line.split("|").map((part) => part.trim());
    if (!base && !head) continue;
    if (base?.startsWith("Ran ·") || base?.startsWith("Undecided ·"))
      rows.push(findings(path, base, head));
    if (base?.startsWith("Gone ·")) rows.push(findings(path, base));
    if (head?.startsWith("New ·")) rows.push(findings(path, head));
  }
  return sorted(rows);
}

const paths = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"] as const;
const suites = [[], ["A"], ["B"], ["B", "Inner"]];
const classes = ["", "One", "Two"] as const;
const titles = ["same", "same", "other", "old title"] as const;
const counts = [undefined, 0, 1, 2, 4, 5] as const;

function generator(seed: number) {
  function draw(limit: number) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % limit;
  }
  function pick<T>(items: readonly T[]): T {
    const chosen = draw(items.length);
    for (const [index, item] of items.entries()) {
      if (index === chosen) return item;
    }
    throw new Error("Cannot pick from an empty list");
  }
  const outcome = () => ({ skipped: draw(4) === 0, assertions: pick(counts) });
  const fresh = (): Case => ({
    name: pick(titles),
    file: pick(paths),
    suite: pick(suites),
    classname: pick(classes),
    ...outcome(),
  });
  function mutate(c: Case): Case {
    switch (draw(7)) {
      case 0:
        return { ...c, file: pick(paths), ...outcome() };
      case 1:
        return { ...c, suite: pick(suites), ...outcome() };
      case 2:
        return { ...c, classname: pick(classes) };
      case 3:
        return { ...c, name: "renamed" };
      case 4:
        return {
          ...c,
          name: pick(titles),
          file: pick(paths),
          suite: pick(suites),
        };
      default:
        return { ...c, ...outcome() };
    }
  }
  function run(cases: Case[]): Run {
    return { files: new Set(cases.map((c) => c.file)), cases };
  }
  function shuffle(cases: Case[]): Case[] {
    const copy = cases.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = draw(i + 1);
      const left = copy[i];
      const right = copy[j];
      if (!left || !right) throw new Error("Shuffle index outside the list");
      copy[i] = right;
      copy[j] = left;
    }
    return copy;
  }
  return (): [Run, Run] => {
    const base: Case[] = Array.from({ length: 1 + draw(6) }, fresh);
    const head = shuffle(base)
      .slice(0, draw(base.length + 1))
      .map(mutate);
    const target = 1 + draw(6);
    while (head.length < target)
      head.push(draw(2) ? fresh() : { ...pick(base), ...outcome() });
    // Force collisions at various ranks, so random data frequently tests
    // precedences rather than just unrelated additions and removals.
    switch (draw(4)) {
      case 0: {
        const a = { ...fresh(), name: "swap", suite: ["A"], file: paths[0] };
        const b = { ...fresh(), name: "swap", suite: ["B"], file: paths[1] };
        base.splice(0, 2, a, b);
        head.splice(
          0,
          2,
          { ...a, ...outcome(), file: b.file },
          { ...b, ...outcome(), file: a.file },
        );
        break;
      }
      case 1: {
        const row = { ...fresh(), name: "duplicate" };
        base.splice(0, 2, row, { ...row, ...outcome() });
        head.splice(0, 2, { ...row, ...outcome() }, { ...row, ...outcome() });
        break;
      }
    }
    return [run(shuffle(base)), run(shuffle(head))];
  };
}

for (const seed of [0x5729b581, 0x71d43338, 0x25a39f41]) {
  test(`matches the exhaustive assignment oracle for seed ${seed.toString(16)}`, () => {
    const pairs = generator(seed);
    for (let i = 0; i < 160; i++) {
      const [base, head] = pairs();
      for (const full of [false, true]) {
        const report = compareRuns(base, head, full);
        expect(
          rendered(report),
          JSON.stringify({
            seed,
            i,
            full,
            base: base.cases,
            head: head.cases,
            report,
          }),
        ).toEqual(expected(base, head, full));
      }
    }
  });
}
