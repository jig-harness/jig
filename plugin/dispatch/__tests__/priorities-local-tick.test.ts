/**
 * The host's individual priorities file in the tick's ranking: absent, the
 * repository's record ranks as it always has; valid and naming the
 * repository, it overrides that record on this host, report-only and under
 * `priorities.enforce` alike, its references taking the repository's
 * objectives; invalid or unsafe, it blocks objective allocation with its
 * diagnostic on the report, never falls back to the repository's record and
 * leaves the weights file read as it was.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateTempDir } from "../../../lib/test-helpers/private-dir.ts";
import { PRIORITIES_FILE } from "../../shared/priorities/record.ts";
import {
  readLocalPriorities,
  unknownRepositoryProblem,
  unreadableRepositoryProblem,
} from "../../shared/priorities/local.ts";
import { dump } from "../../shared/yaml.ts";
import type { QueueIssue } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { localPrioritiesCheck } from "../component.ts";
import { priorityLines } from "../lib/priorities-lines.ts";
import {
  preparePriorities,
  type PrioritiesReport,
  rankPriorities,
} from "../lib/tick-priorities.ts";
import type { Action, RepoReport, WantedItem } from "../lib/types.ts";
import { git, scratchDir } from "./git-fixtures.ts";
import { report } from "./line-fixtures.ts";

const SLUG = "example-org/web";
const NOW = Date.parse("2026-11-18T08:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function objective(id: string, cls: string, select: Record<string, unknown>) {
  return {
    id,
    class: cls,
    purpose: `the ${id} purpose`,
    endState: `the ${id} end state`,
    owner: "maintainers",
    ...select,
  };
}

/** A checkout whose `origin/main` holds a record with one objective per class, each selecting a label. */
function checkout(): string {
  const dir = scratchDir("jig-priorities-local-", dirs);
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, ".config"));
  const labelled = (id: string) => ({ epics: [{ scope: SLUG, labels: [id] }] });
  writeFileSync(
    join(dir, PRIORITIES_FILE),
    dump({
      level: "repository",
      scope: SLUG,
      revision: 1,
      objectives: [
        objective("core-goal", "core", labelled("core-goal")),
        objective("tactical-goal", "tactical", labelled("tactical-goal")),
        objective("peripheral-goal", "peripheral", labelled("peripheral-goal")),
      ],
    }),
  );
  git(dir, "add", PRIORITIES_FILE);
  git(dir, "commit", "-q", "-m", "record");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  return dir;
}

interface Host {
  repo: string;
  jigHome: string;
  state: string;
}

/** A host whose Jig home sits where the host-file reader trusts it. */
function host(): Host {
  const home = privateTempDir("jig-priorities-local-home-");
  if (home === null) throw new Error("no private temporary directory here");
  dirs.push(home);
  const jigHome = join(home, ".jig");
  mkdirSync(jigHome, { mode: 0o700 });
  return {
    repo: checkout(),
    jigHome,
    state: scratchDir("jig-priorities-local-state-", dirs),
  };
}

function writeLocal(h: Host, value: unknown): string {
  const path = join(h.jigHome, "priorities.local.yaml");
  writeFileSync(path, typeof value === "string" ? value : dump(value), {
    mode: 0o600,
  });
  return path;
}

/** An individual record whose one objective is `select`ed as `cls`. */
function individual(cls: string, select: Record<string, unknown>) {
  return {
    format: "priorities/v1",
    level: "individual",
    scope: "me",
    revision: 4,
    objectives: [{ ...objective("mine", cls, select), share: 1 }],
  };
}

function queueIssue(key: string, label: string | null): QueueIssue {
  return {
    identifier: key,
    title: `item ${key}`,
    url: null,
    priority: 3,
    type: "Feature",
    size: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    state: { id: "s1", name: "Todo", type: "unstarted" },
    assignee: { id: "u1", name: "factory-bot" },
    labels: label === null ? [] : [label],
    isEpic: false,
    hasOpenChildren: false,
    truncated: [],
    relations: [],
    parent: null,
  };
}

const PICKUPS: Array<[string, string | null]> = [
  ["#1", null],
  ["#2", "peripheral-goal"],
  ["#3", "tactical-goal"],
  ["#4", "core-goal"],
  ["#5", "core-goal"],
];

function pickup(key: string): Action {
  return {
    stage: "pickup",
    target: key,
    record: "tracker",
    reason: "assigned",
    evidence: {},
  };
}

function wanted(key: string, label: string | null): WantedItem {
  return {
    key,
    title: `item ${key}`,
    url: null,
    state: "Todo",
    assignee: "factory-bot",
    assignedBy: "maintainer",
    queueIssue: queueIssue(key, label),
  };
}

function tick(h: Host, enforce: boolean): RepoReport {
  const r = report({
    path: h.repo,
    slug: SLUG,
    actions: PICKUPS.map(([k]) => pickup(k)),
  });
  const prepared = preparePriorities(r, {
    slug: SLUG,
    path: h.repo,
    defaultBranch: "main",
    scope: SLUG,
    pickups: PICKUPS.map(([k, l]) => wanted(k, l)),
    unplaced: [],
    trackerComplete: true,
    nowMs: NOW,
    env: { JIG_HOME: h.jigHome },
    stateRoot: h.state,
    enforce,
  });
  if (prepared === null) throw new Error(JSON.stringify(r.priorities));
  rankPriorities([prepared], NOW, true, enforce);
  return r;
}

function part(r: RepoReport): PrioritiesReport {
  const p = r.priorities;
  if (p === undefined || "failed" in p)
    throw new Error(`no priorities part: ${JSON.stringify(p)}`);
  return p;
}

const targets = (r: RepoReport) => r.actions.map((a) => a.target);
const lanes = (r: RepoReport) =>
  part(r).ranking.shortlist.map((s) => [s.key, s.lane, s.objective]);
const PLAN = PICKUPS.map(([k]) => k);

describe.skipIf(process.platform === "win32")(
  "the host's individual priorities file in the tick",
  () => {
    it("absent, leaves the repository's ranking as it was", () => {
      const h = host();
      const r = tick(h, true);
      expect(part(r).local).toBeUndefined();
      expect(part(r).record.source).toContain("origin/main@");
      expect(targets(r)).toEqual(["#4", "#3", "#5", "#2", "#1"]);
      expect(part(r).enforced?.starts[0]?.objective).toBe("core-goal");
    });

    it("valid, overrides the repository's record in the report-only ranking and leaves the selection alone", () => {
      const h = host();
      const path = writeLocal(
        h,
        individual("core", {
          epics: [{ scope: SLUG, labels: ["peripheral-goal"] }],
        }),
      );
      const r = tick(h, false);
      expect(targets(r)).toEqual(PLAN);
      expect(part(r).local).toEqual({
        source: path,
        revision: 4,
        governs: true,
        blocked: null,
      });
      // #2 is the repository's peripheral work; the individual record makes it its core objective.
      expect(lanes(r)[0]).toEqual(["#2", "core", "mine"]);
      expect(part(r).ranking.shortlist[0]?.owners).toEqual({
        individual: "individual:me:mine",
      });
      expect(
        part(r)
          .ranking.unallocated.map((u) => u.key)
          .sort(),
      ).toEqual(["#1", "#3", "#4", "#5"]);
      expect(priorityLines(r, "would")).toContainEqual(
        expect.stringContaining(
          `priorities individual file ${path}, revision 4: overrides the repository's record on this host`,
        ),
      );
    });

    it("valid, orders the pickups under priorities.enforce", () => {
      const h = host();
      writeLocal(
        h,
        individual("tactical", {
          epics: [{ scope: SLUG, labels: ["peripheral-goal"] }],
        }),
      );
      const r = tick(h, true);
      expect(targets(r)[0]).toBe("#2");
      expect(part(r).enforced?.starts[0]).toMatchObject({
        target: "#2",
        lane: "tactical",
        objective: "mine",
      });
    });

    it("resolves a reference to a repository objective against the repository's record", () => {
      const h = host();
      writeLocal(
        h,
        individual("peripheral", {
          refs: [{ level: "repository", scope: SLUG, id: "core-goal" }],
        }),
      );
      const r = tick(h, true);
      expect(part(r).local?.governs).toBe(true);
      expect(part(r).local?.blocked).toBeNull();
      // The repository's core work, in the individual record's peripheral lane.
      expect(part(r).enforced?.starts.slice(0, 2)).toEqual([
        expect.objectContaining({ target: "#4", lane: "peripheral" }),
        expect.objectContaining({ target: "#5", lane: "peripheral" }),
      ]);
    });

    it("blocks allocation for a reference the repository's record cannot resolve", () => {
      const h = host();
      writeLocal(
        h,
        individual("core", {
          refs: [{ level: "repository", scope: SLUG, id: "gone" }],
        }),
      );
      const r = tick(h, true);
      const blocked = part(r).local?.blocked ?? "";
      expect(blocked).toContain(`references repository:${SLUG}:gone`);
      expect(part(r).ranking.problems).toContain(blocked);
      expect(
        part(r).enforced?.starts.every((s) => s.lane === "unallocated"),
      ).toBe(true);
    });

    it("names nothing of the repository: the repository's record applies", () => {
      const h = host();
      writeLocal(
        h,
        individual("core", {
          epics: [{ scope: "example-org/other", keys: ["#9"] }],
        }),
      );
      const r = tick(h, true);
      expect(part(r).local).toMatchObject({ governs: false, blocked: null });
      expect(targets(r)).toEqual(["#4", "#3", "#5", "#2", "#1"]);
    });

    for (const enforce of [false, true])
      it(`invalid, blocks objective allocation without falling back to the repository's record (enforce ${enforce})`, () => {
        const h = host();
        writeFileSync(
          join(h.jigHome, "weights.local.yaml"),
          "lanes:\n  tactical: 0\n",
        );
        const path = writeLocal(h, "level: [individual\n");
        const r = tick(h, enforce);
        const p = part(r);
        expect(p.local).toMatchObject({
          source: path,
          revision: null,
          governs: false,
        });
        expect(p.local?.blocked).toContain(
          "individual priorities file is invalid",
        );
        expect(p.local?.blocked).toContain("is not YAML");
        expect(p.ranking.problems).toContain(p.local?.blocked ?? "");
        // No item takes the repository's objectives.
        expect(p.ranking.shortlist.every((s) => s.objective === null)).toBe(
          true,
        );
        // The weights file still reads, and still pauses its lane.
        expect(p.weights.problems).toEqual([]);
        expect(
          p.ranking.lanes.find((l) => l.lane === "tactical")?.inRotation,
        ).toBe(false);
        expect(priorityLines(r, "would")).toContainEqual(
          expect.stringContaining(
            "priorities BLOCKED the host's individual priorities file is invalid",
          ),
        );
        if (!enforce) expect(targets(r)).toEqual(PLAN);
      });

    it("unsafe, blocks objective allocation with the reader's refusal", () => {
      const h = host();
      const path = writeLocal(
        h,
        individual("core", { epics: [{ scope: SLUG, labels: ["core-goal"] }] }),
      );
      chmodSync(path, 0o666);
      const r = tick(h, true);
      expect(part(r).local?.blocked).toContain(
        "writable by its group or by everyone",
      );
      expect(part(r).enforced?.starts.every((s) => s.objective === null)).toBe(
        true,
      );
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "jig doctor's check of the individual priorities file",
  () => {
    it("passes an absent file and a valid one", () => {
      const h = host();
      const absent = localPrioritiesCheck({ JIG_HOME: h.jigHome });
      expect(absent).toMatchObject({
        id: "dispatch:priorities-local",
        status: "pass",
      });
      expect(absent.detail).toContain("is absent");
      writeLocal(
        h,
        individual("core", { epics: [{ scope: SLUG, labels: ["core-goal"] }] }),
      );
      const valid = localPrioritiesCheck({ JIG_HOME: h.jigHome });
      expect(valid.status).toBe("pass");
      expect(valid.detail).toContain("an individual record, revision 4");
    });

    it("fails a file the tick would refuse, with why and the fix", () => {
      const h = host();
      const path = writeLocal(h, individual("core", { epics: [] }));
      const check = localPrioritiesCheck({ JIG_HOME: h.jigHome });
      expect(check.status).toBe("fail");
      expect(check.detail).toContain("must be a non-empty list");
      expect(check.detail).toContain(
        "blocks objective allocation on this host",
      );
      expect(check.fix).toContain(`fix or remove ${path}`);
    });
  },
);

describe("the individual priorities file on Windows", () => {
  it.skipIf(process.platform !== "win32")("is refused, never read", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-win-local-"));
    const file = join(dir, "priorities.local.yaml");
    writeFileSync(file, "scope: x\n");
    try {
      expect(readLocalPriorities(file).state).toBe("invalid");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("an unreadable repository record and a differently cased origin", () => {
  it.skipIf(process.platform === "win32")(
    "still sees the individual file's reference to the repository",
    () => {
      const dir = privateTempDir("jig-case-local-");
      if (dir === null) return;
      try {
        const file = join(dir, "priorities.local.yaml");
        const record = individual("core", { epics: [] });
        const { epics: _epics, ...rest } = record.objectives[0] as Record<
          string,
          unknown
        >;
        record.objectives[0] = {
          ...rest,
          refs: [{ level: "repository", scope: "Example/Widget", id: "gone" }],
        } as never;
        writeFileSync(file, dump(record));
        chmodSync(file, 0o600);
        const read = readLocalPriorities(file);
        if (read.state !== "valid") throw new Error(`not valid: ${read.state}`);
        expect(
          unreadableRepositoryProblem(read, "example/widget", "unreadable"),
        ).toContain("infeasible");
        expect(unknownRepositoryProblem(read, "unreadable")).toContain(
          "identity is unavailable",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
