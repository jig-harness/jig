// A handler moved or deleted in a scratch repository with a real base and a
// real candidate commit: the check reads both revisions and the changed files
// from git, as the command does, and judges evidence in which every task that
// ran passed.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../plugin/artifact.ts";
import { MAP_PATH, readSnapshot } from "./boundaries.ts";
import type { Evidence } from "./evidence.ts";
import {
  changesSince,
  mergeBase,
  revisionSource,
  worktreeSource,
} from "./git-source.ts";
import { reconcile } from "./reconcile.ts";
import { commitAll, copyWorkspace } from "./scratch-workspace.ts";
import { selectEvidence } from "./select.ts";

const root = join(import.meta.dirname, "..", "..");
const HANDLER = "packages/dispatcher/src/handlers/route-work-order.ts";
const MOVED = "packages/dispatcher/src/handlers/route.ts";
const ID = "dispatcher.route-work-order";

let scratch: string;
let repo: string;
let base: string;

beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-moves-")));
  repo = join(scratch, "repo");
  mkdirSync(repo);
  base = copyWorkspace(root, repo, { links: false });
  // These cases exercise one obligation moving with its handler: keep the
  // scratch base to that one obligation and its handler.
  rmSync(
    join(
      repo,
      "packages/dispatcher/src/handlers/admit-antigravity-workload.ts",
    ),
  );
  editMap((map) => {
    const list = map.obligations as { id: string }[];
    map.obligations = list.filter((o) => o.id === ID);
  });
  base = commitAll(repo, "one obligation");
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Put the repository back at the base for the next case. */
function reset(): void {
  git(repo, ["reset", "-q", "--hard", base]);
  git(repo, ["clean", "-qfd"]);
}

function editMap(edit: (map: Record<string, unknown>) => void): void {
  const path = join(repo, MAP_PATH);
  const map = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  edit(map);
  writeFileSync(path, `${JSON.stringify(map, null, 2)}\n`);
}

/** What the command would report for the working tree against the base. */
function judge(): string[] {
  const mb = mergeBase(repo, base);
  expect(mb).toBe(base);
  const baseSnapshot = readSnapshot(revisionSource(repo, base));
  const candidate = readSnapshot(worktreeSource(repo));
  const changes = changesSince(repo, base);
  const selection = selectEvidence({ base: baseSnapshot, candidate, changes });
  const digests = Object.fromEntries(
    candidate.packages.map((p) => [p.name, "d"]),
  );
  // Every task that ran passed: the findings can only come from the map.
  // A task the candidate's scripts no longer define cannot have run.
  const ran = selection.required.filter((key) =>
    candidate.packages.some(
      (p) => p.name === key.package && p.tasks.includes(key.task as never),
    ),
  );
  const evidence: Evidence[] = ran.map((key) => ({
    ...key,
    inputDigest: "d",
    status: "passed",
    cases: 2,
    skipped: 0,
    ...(key.task === "replay"
      ? {
          covered: [ID],
          reached: Object.fromEntries(
            candidate.map.obligations.map((o) => [o.id, [o.handler]]),
          ),
        }
      : {}),
  }));
  return reconcile({
    required: selection.required,
    selected: ran,
    evidence,
    digests,
    base: baseSnapshot,
    candidate,
  }).map((f) => f.rule);
}

test("the unchanged scratch repository reconciles clean", () => {
  reset();
  expect(judge()).toEqual([]);
});

test("the changed files carry the old path of a move", () => {
  reset();
  renameSync(join(repo, HANDLER), join(repo, MOVED));
  git(repo, ["add", "-A"]);
  expect(changesSince(repo, base)).toContainEqual({
    path: MOVED,
    oldPath: HANDLER,
  });
  reset();
});

test("moving the handler and dropping its mapping fails although every task passed", () => {
  reset();
  renameSync(join(repo, HANDLER), join(repo, MOVED));
  editMap((map) => {
    map.obligations = [];
  });
  commitAll(repo, "move the handler, drop the mapping");
  expect(judge()).toEqual(["obligation-removed", "handler-without-obligation"]);
});

test("moving the handler and leaving the mapping at the old path fails", () => {
  reset();
  renameSync(join(repo, HANDLER), join(repo, MOVED));
  commitAll(repo, "move the handler only");
  expect(judge()).toEqual([
    "handler-without-obligation",
    "obligation-handler-missing",
  ]);
});

test("moving the handler and following it in the map passes", () => {
  reset();
  renameSync(join(repo, HANDLER), join(repo, MOVED));
  editMap((map) => {
    const list = map.obligations as { handler: string }[];
    for (const o of list) o.handler = MOVED;
  });
  commitAll(repo, "move the handler and its mapping");
  expect(judge()).toEqual([]);
});

test("deleting the handler and its mapping fails; a justified retirement passes", () => {
  reset();
  rmSync(join(repo, HANDLER));
  editMap((map) => {
    map.obligations = [];
  });
  commitAll(repo, "delete the handler");
  expect(judge()).toEqual(["obligation-removed"]);
  editMap((map) => {
    map.retirements = [
      {
        id: ID,
        reason: "the hub takes over routing; nothing is left to replay here",
      },
    ];
  });
  expect(judge()).toEqual([]);
});

test("deleting a package's replay script is reported as missing evidence", () => {
  reset();
  const file = join(repo, "packages", "dispatcher", "package.json");
  const doc = JSON.parse(readFileSync(file, "utf8")) as {
    scripts: Record<string, string>;
  };
  delete doc.scripts.replay;
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  commitAll(repo, "drop the replay script");
  const rules = judge();
  expect(rules).toContain("evidence-missing");
  expect(rules).toContain("evidence-not-selected");
});

test("weakening an obligation's evidence under the same id fails", () => {
  reset();
  editMap((map) => {
    const list = map.obligations as { evidence: string }[];
    for (const o of list) o.evidence = "build";
  });
  commitAll(repo, "prove the handler by its build only");
  expect(judge()).toEqual(["obligation-evidence-changed", "handler-evidence"]);
});

test("retiring an obligation that is still kept fails", () => {
  reset();
  editMap((map) => {
    map.retirements = [{ id: ID, reason: "a reason that is long enough" }];
  });
  commitAll(repo, "retire a kept obligation");
  expect(judge()).toEqual(["obligation-live-and-retired"]);
});

test("replacing an obligation with a weaker proof fails", () => {
  reset();
  editMap((map) => {
    const list = map.obligations as Record<string, unknown>[];
    for (const o of list) {
      o.id = `${ID}-v2`;
      o.evidence = "build";
      o.replaces = [ID];
    }
  });
  commitAll(repo, "replace the replay with a build");
  expect(judge()).toEqual([
    "obligation-replacement-weaker",
    "handler-evidence",
  ]);
});

test("a handler that leaves a package passes only with its task retired for a reason", () => {
  const leave = (reason: string) => {
    reset();
    rmSync(join(repo, HANDLER));
    const file = join(repo, "packages", "dispatcher", "package.json");
    const doc = JSON.parse(readFileSync(file, "utf8")) as {
      scripts: Record<string, string>;
    };
    delete doc.scripts.replay;
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
    editMap((map) => {
      const list = map.obligations as { id: string }[];
      map.obligations = list.filter((o) => o.id !== ID);
      map.retirements = [
        { id: ID, reason: "the hub package routes orders now" },
      ];
      map.taskRetirements = [
        { package: "@jig/dispatcher", task: "replay", reason },
      ];
    });
    commitAll(repo, "the handler moves to another package");
    return judge();
  };
  expect(leave("the replay moved with the handler")).toEqual([]);
  expect(leave("moved")).toContain("evidence-missing");
});

test("a new package on a tagged line owes typecheck and install-test even with only a build script", () => {
  reset();
  const dir = join(repo, "packages", "extra");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "@jig/extra",
      version: "0.0.0",
      scripts: { build: "true" },
    }),
  );
  writeFileSync(join(dir, "src", "main.ts"), "export {};\n");
  editMap((map) => {
    const lines = map.lines as Record<string, { packages: string[] }>;
    lines.hub?.packages.push("@jig/extra");
  });
  commitAll(repo, "a new package with only a build script");
  const rules = judge();
  expect(rules).toContain("evidence-missing");
  expect(rules.filter((r) => r === "evidence-missing")).toHaveLength(2);
});
