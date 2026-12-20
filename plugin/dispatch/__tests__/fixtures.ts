/**
 * A world for one tick: the drive suite's fake forge (a `gh` that keeps
 * each pull request's comments in a file), wrapped by the fake programs
 * `bin-fixtures.ts` supplies on the world's PATH; and the GitHub tracker
 * adapter's issue nodes served as a GraphQL endpoint the adapter reaches
 * through `JIG_GITHUB_GRAPHQL_URL`. The tick runs as a child with its own
 * home, so its receipts and lock never touch the real ones.
 */
import { requireUnshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { OrcaRow } from "./orca-row-fixture.ts";
import {
  FAKE_CODEX,
  FAKE_DRIVE,
  FAKE_DOCTOR,
  FAKE_ORCA,
  GIT_SHIM,
  SLUG,
  WRAPPER,
} from "./bin-fixtures.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  conn,
  issueNode,
} from "../../skills/do-item/__tests__/github-fixtures.ts";
import {
  fakeForge,
  forgeComment,
  ledgerBody,
} from "../../skills/drive-pr/__tests__/ledger-forge-fixtures.ts";
import {
  type Ledger,
  ledgerFromState,
} from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { freshState } from "../../skills/drive-pr/scripts/lib/state/schema.ts";
import {
  issuesByNumber,
  releaseTrackerAnswer,
} from "./fixtures/release-fake.ts";
import { orcaInstalledName } from "../../shared/orca.ts";
import { currentIso } from "../../shared/time.ts";
import { FAKE_CLAUDE } from "./claude-fake.ts";
import { footprintBatch } from "./footprint-fake.ts";

export { SLUG };

/**
 * The tick tests' shared configuration: the tracker's GitHub repository,
 * the dispatch identity and its follow-up command, as the forge's
 * repository query and the origin's default branch both give it
 * (`setConfig`, `publishConfig`).
 */
export const TICK_CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  identity: factory-bot
  followup_command: /followup
`;

/** The stages an enrolled host's machine file gives each of its repositories. */
export const TICK_STAGES = ["rearm", "pickup", "followup"];
const JIG = resolve(import.meta.dir, "../../jig.ts");
const BUNFIG = resolve(import.meta.dir, "../bunfig.toml");

export type { OrcaRow } from "./orca-row-fixture.ts";

/** The head commit an open pull request reports unless a test names another. */
export const HEAD_SHA = "a".repeat(40);

/** The head commit of the base branch unless a test names another. */
export const BASE_SHA = "c".repeat(40);

/** An open pull request as `gh pr list --json` returns it: at `HEAD_SHA` and mergeable, unless `extra` says otherwise. */
export const openPr = (
  number: number,
  head: string,
  extra: { headRefOid?: string; mergeable?: string; baseRefName?: string } = {},
) => ({
  number,
  url: `https://github.com/${SLUG}/pull/${number}`,
  title: `Pull request ${number}`,
  headRefName: head,
  headRefOid: HEAD_SHA,
  baseRefName: "main",
  mergeable: "MERGEABLE",
  labels: [] as Array<{ name: string }>,
  ...extra,
});

/** A failed check on an open pull request's head, as the listing gives it. */
export const FAILING = {
  statusCheckRollup: [
    {
      __typename: "CheckRun",
      name: "ci",
      status: "COMPLETED",
      conclusion: "FAILURE",
    },
  ],
};

/** A pull request as the listing returns it, carrying `labels`. */
export const labeled = <T extends object>(pr: T, ...labels: string[]) => ({
  ...pr,
  labels: labels.map((name) => ({ name })),
});

/** A merged pull request as `gh pr list --json` returns it. */
export const mergedPr = (number: number, head: string, mergedAt: string) => ({
  ...openPr(number, head),
  mergedAt,
});

/** A drive ledger whose driver stopped with `exit` (absent: no exit). */
export function stoppedLedger(
  pr: number,
  exit: number | undefined,
  extra: Partial<Ledger> = {},
): Ledger {
  return {
    ...ledgerFromState(freshState(pr), {
      generation: 3,
      driver: {
        actor: "wt-0123456789abcdef",
        clone: "clone-a",
        heartbeat: "2026-10-30T22:00:00.000Z",
        state: "stopped",
        ...(exit === undefined ? {} : { exit }),
      },
      narrative: [],
      claims: [],
    }),
    ...extra,
  };
}

/** A drive running now: the stopped ledger's driver back to running, its heartbeat fresh. */
export function runningLedger(pr: number): Ledger {
  const running = stoppedLedger(pr, undefined);
  running.driver = {
    ...running.driver,
    state: "running",
    heartbeat: currentIso(),
  };
  return running;
}

/** The ledger comment a pull request carries, written by a member. */
export const ledgerComment = (id: number, ledger: Ledger) =>
  forgeComment(id, ledgerBody(ledger), "maintainer", "MEMBER");

export interface World {
  root: string;
  repo: string;
  home: string;
  dir: string;
  env: Record<string, string>;
  /** The tracker's issues assigned to the identity, as GitHub nodes. */
  setIssues(nodes: Array<Record<string, unknown>>): void;
  /** From the issue listing after the `n`th on, the tracker answers with `nodes` instead: a change between a tick's reads. */
  setIssuesAfter(n: number, nodes: Array<Record<string, unknown>>): void;
  /** The tracker's GraphQL operations the world answered so far, by name, in the order they came. */
  trackerOps(): string[];
  /** Who made each issue's assignment, by issue number. */
  setAssigner(number: number, login: string, permission: string): void;
  setPrs(state: "open" | "merged" | "closed", prs: unknown[]): void;
  setComments(pr: number, comments: unknown[]): void;
  /** Refuse every forge call whose arguments hold `match` as `gh` would, printing `stderr`; a pull request's comments it refuses are not read in full by the repository's query either. */
  failCall(match: string, stderr: string): void;
  /** The head of the base branch; `null` for a branch that does not read. With `next`, the head after the next read of it. */
  setBaseHead(sha: string | null, next?: string): void;
  setWorkspaces(rows: OrcaRow[]): void;
  setConfig(yaml: string | null): void;
  /** The files a pull request changes, as the forge lists them. */
  setFiles(pr: number, files: string[]): void;
  /** A file the default branch holds beside `.config/jig.yaml`. */
  setRepoFile(path: string, text: string): void;
  /** Run `jig dispatch` with `args` (or the script `entry` in its place), `extra` added to its environment; resolves to its exit and output. */
  dispatch(
    args: string[],
    entry?: string,
    extra?: Record<string, string>,
  ): Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
  }>;
  close(): void;
}

/**
 * Make `path` a checkout of the clone at `repo` on `branch`, as a workspace
 * Orca lists is, keeping every file it already holds: the branch is made
 * from `main` when the clone lacks it, and the clone gets an `origin` (the
 * clone itself) when it has none, and the branch is published there, so a
 * workspace's proof reads it. A path
 * that already is a checkout is left as it is.
 */
export function checkoutOn(
  repo: string,
  path: string,
  branch: string,
  env: Record<string, string>,
): void {
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], { env, stdout: "pipe", stderr: "pipe" });
  mkdirSync(path, { recursive: true });
  if (git("-C", path, "rev-parse", "--show-prefix").stdout.toString() === "\n")
    return;
  if (git("-C", repo, "remote", "get-url", "origin").exitCode !== 0)
    expectSpawnExit(git("-C", repo, "remote", "add", "origin", repo), 0);
  if (
    git("-C", repo, "rev-parse", "--verify", `refs/heads/${branch}`)
      .exitCode !== 0
  )
    expectSpawnExit(git("-C", repo, "branch", branch, "main"), 0);
  const published = git(
    "-C",
    repo,
    "ls-remote",
    "--exit-code",
    "origin",
    `refs/heads/${branch}`,
  );
  if (published.exitCode !== 0)
    expectSpawnExit(git("-C", repo, "push", "-q", "origin", branch), 0);
  // git adds a worktree only into an empty folder: add it beside, then move its link in.
  const beside = `${path}.checkout`;
  expectSpawnExit(
    git(
      "-C",
      repo,
      "worktree",
      "add",
      "-q",
      "-f",
      "--no-checkout",
      beside,
      branch,
    ),
    0,
  );
  renameSync(join(beside, ".git"), join(path, ".git"));
  rmSync(beside, { recursive: true });
  expectSpawnExit(git("-C", repo, "worktree", "repair", path), 0);
  expectSpawnExit(git("-C", path, "reset", "-q"), 0);
  // The branch's files the folder lacks; one it holds keeps its content.
  git("-C", path, "checkout-index", "-a", "-q");
}

export function world(
  trackerAnswer?: (
    operation: string | undefined,
    variables: Record<string, unknown>,
  ) => unknown,
): World {
  const forge = fakeForge([], { login: "drive-bot" });
  const root = mkdtempSync(join(tmpdir(), "dispatch-tick-"));
  const dir = forge.dir;
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFakeProgram(
    join(bin, "gh"),
    WRAPPER(join((forge.env.PATH ?? "").split(delimiter)[0] ?? "", "gh")),
  );
  writeFakeProgram(join(bin, "git"), GIT_SHIM(requireUnshimmedGit()));
  writeFakeProgram(join(bin, orcaInstalledName()), FAKE_ORCA);
  writeFakeProgram(join(bin, "claude"), FAKE_CLAUDE);
  writeFakeProgram(join(bin, "codex"), FAKE_CODEX);
  writeFileSync(join(root, "fake-drive.js"), FAKE_DRIVE);
  writeFileSync(join(root, "fake-doctor.js"), FAKE_DOCTOR);
  const write = (name: string, value: unknown) =>
    writeFileSync(
      join(dir, name),
      typeof value === "string" ? value : JSON.stringify(value),
    );
  write("prs-open.json", []);
  write("prs-merged.json", []);
  write("prs-closed.json", []);
  write("base-head", BASE_SHA);
  write("orca-repos.json", {
    repos: [
      {
        id: "repo-1",
        path: forge.repo,
        gitRemoteIdentity: { canonicalKey: `github.com/${SLUG}` },
      },
      // The repository a checkout named "other" belongs to (the fake gh's repository view).
      {
        id: "repo-2",
        path: `${forge.repo}-other`,
        gitRemoteIdentity: {
          canonicalKey: "github.com/example-org/other-repo",
        },
      },
    ],
  });
  write("orca-ps.json", {
    worktrees: [],
    hostScope: { hostIds: ["local"], omittedHostIds: [] },
    totalCount: 0,
    truncated: false,
  });

  let issues: Array<Record<string, unknown>> = [];
  const ops: string[] = [];
  const assigners = new Map<number, { login: string; permission: string }>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { query, variables } = (await request.json()) as {
        query: string;
        variables: Record<string, unknown>;
      };
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
      ops.push(op ?? "");
      // The tracker preflight's read, which every repository of the world answers.
      const data =
        trackerAnswer?.(op, variables) ??
        (op?.startsWith("TrackerFacet")
          ? { repository: noFacetStores(query) }
          : op === "TrackerRepository"
            ? { repository: { id: "R_repo" } }
            : op === "TrackerIssuesByNumber"
              ? issuesByNumber(query, issues)
              : answer(op, variables));
      return Response.json(
        data === undefined
          ? { errors: [{ message: `unhandled ${op}` }] }
          : { data },
      );
    },
  });
  let listings = 0;
  let later: { after: number; nodes: Array<Record<string, unknown>> } | null =
    null;
  function answer(op: string | undefined, v: Record<string, unknown>): unknown {
    const release = releaseTrackerAnswer(op, v, issues, SLUG);
    if (release !== undefined) return release;
    if (op === "footprint") return footprintBatch(v);
    if (op === "TrackerDispatchChanges")
      return { repository: { issues: conn([], "unmodelled-changes") } };
    if (op === "TrackerDispatchIssues")
      return Object.fromEntries(
        Object.keys(v)
          .filter((key) => /^number\d+$/.test(key))
          .map((key) => [
            `i${key.slice(6)}`,
            { issue: issues.find((node) => node.number === v[key]) ?? null },
          ]),
      );
    if (op === "TrackerIssues" || op === "TrackerDispatchQueue") {
      listings += 1;
      if (later !== null && listings > later.after) issues = later.nodes;
      const assignee =
        op === "TrackerDispatchQueue"
          ? v.identity
          : (v.filterBy as Record<string, unknown>).assignee;
      return {
        repository: {
          issues: conn(
            issues.filter((n) =>
              (n.assignees as { nodes: Array<{ login: string }> }).nodes.some(
                (a) => a.login === assignee,
              ),
            ),
          ),
        },
      };
    }
    if (op === "TrackerUser")
      return { user: { id: `U_${String(v.login)}`, login: v.login } };
    if (op === "TrackerIssue" || op === "TrackerDispatchIssue") {
      const found = issues.find((n) => n.number === v.number);
      return {
        repository: {
          issue:
            found === undefined
              ? null
              : {
                  ...found,
                  parent: found.parent ?? null,
                  relatesTo: conn([]),
                  blockedBy: conn([]),
                  blocking: conn([]),
                  duplicateOf: null,
                  timelineItems: conn([]),
                },
        },
      };
    }
    if (op === "TrackerDispatchChildren") {
      const children = issues.filter(
        (n) =>
          (n.parent as { number?: number } | undefined)?.number === v.number,
      );
      return {
        repository: {
          issue: { subIssues: conn(children) },
        },
      };
    }
    if (op === "TrackerComments") {
      const found = issues.find((n) => n.number === v.number);
      return {
        repository: {
          issue: {
            id: `i-${String(v.number)}`,
            comments: found?.comments ?? conn([]),
          },
        },
      };
    }
    if (op === "TrackerAssignedBy") {
      const found = issues.find((n) => n.number === v.number);
      const by = assigners.get(Number(v.number));
      const assignee = (found?.assignees as { nodes: Array<{ login: string }> })
        ?.nodes[0];
      return {
        repository: {
          issue: {
            assignees: { nodes: assignee ? [assignee] : [] },
            timelineItems: {
              pageInfo: { hasPreviousPage: false },
              nodes:
                by && assignee
                  ? [
                      {
                        createdAt: "2026-10-30T08:00:00Z",
                        actor: { login: by.login },
                        assignee: { login: assignee.login },
                      },
                    ]
                  : [],
            },
          },
        },
      };
    }
    if (op === "TrackerCollaborator") {
      const match = [...assigners.values()].find((a) => a.login === v.login);
      return {
        repository: {
          collaborators: {
            edges: match
              ? [{ permission: match.permission, node: { login: match.login } }]
              : [],
          },
        },
      };
    }
    return undefined;
  }

  const env: Record<string, string> = {
    ...forge.env,
    PATH: `${bin}${delimiter}${forge.env.PATH ?? ""}`,
    HOME: home,
    USERPROFILE: home,
    JIG_HOME: join(home, ".jig"),
    JIG_USER_LAYER: "off",
    DISPATCH_FAKE_DIR: dir,
    JIG_DISPATCH_DRIVE_SCRIPT: join(root, "fake-drive.js"),
    JIG_DISPATCH_DOCTOR_SCRIPT: join(root, "fake-doctor.js"),
    JIG_GITHUB_GRAPHQL_URL: `http://127.0.0.1:${server.port}/graphql`,
    GH_TOKEN: "test-token",
  };
  delete env.ORCA_CLI_COMMAND;
  delete env.ORCA_CLI_BIN_DIR;
  delete env.JIG_CONSUMER_ROOT;

  return {
    root,
    repo: forge.repo,
    home,
    dir,
    env,
    setIssues: (nodes) => {
      issues = nodes;
      write("issues.json", nodes);
    },
    setIssuesAfter: (after, nodes) => {
      later = { after: listings + after, nodes };
    },
    trackerOps: () => [...ops],
    setAssigner: (number, login, permission) => {
      assigners.set(number, { login, permission });
    },
    setPrs: (state, prs) => {
      if (state !== "merged") {
        write(`prs-${state}.json`, prs);
        return;
      }
      const head = Bun.spawnSync(
        ["git", "-C", forge.repo, "rev-parse", "HEAD"],
        {
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expectSpawnExit(head, 0);
      const oid = head.stdout.toString().trim();
      write(
        `prs-${state}.json`,
        prs.map((pr) =>
          typeof pr === "object" &&
          pr !== null &&
          "headRefOid" in pr &&
          pr.headRefOid === HEAD_SHA
            ? { ...pr, headRefOid: oid }
            : pr,
        ),
      );
    },
    setComments: (pr, comments) => write(`comments-${pr}.json`, comments),
    failCall: (match, stderr) => {
      const file = join(dir, "forge-fails.json");
      const rules = existsSync(file)
        ? JSON.parse(readFileSync(file, "utf8"))
        : [];
      write("forge-fails.json", [...rules, { match, stderr }]);
    },
    setBaseHead: (sha, next) => {
      if (sha === null) rmSync(join(dir, "base-head"), { force: true });
      else write("base-head", sha);
      if (next !== undefined) write("base-head-next", next);
    },
    setWorkspaces: (rows) => {
      // Listed on-disk stage workspaces are checkouts of the clone, as the real runtime requires.
      for (const r of rows)
        if (r.path?.startsWith(root) && r.checkout !== false)
          checkoutOn(forge.repo, r.path, r.branch, env);
      write("orca-ps.json", {
        worktrees: rows.map((r, i) => ({
          worktreeId: `repo-1::/ws/${i}`,
          repoId: "repo-1",
          path: r.path ?? `/ws/${i}`,
          branch: `refs/heads/${r.branch}`,
          isArchived: false,
          linkedPR:
            r.linkedPR === undefined
              ? null
              : { number: r.linkedPR, state: "open" },
          linkedIssue: null,
          linkedLinearIssue: null,
          linkedItems: [],
          comment: r.comment ?? "",
          unread: r.unread ?? false,
          displayName: r.name ?? r.branch,
          unverifiableTerminalCount: r.unverifiableTerminalCount ?? 0,
          agents: (r.agents ?? []).map((a, j) => ({
            paneKey: a.paneKey ?? `pane-${i}-${j}`,
            state: a.state,
            agentType: "claude",
            ...(a.since === undefined ? {} : { stateStartedAt: a.since }),
          })),
        })),
        hostScope: { hostIds: ["local"], omittedHostIds: [] },
        totalCount: rows.length,
        truncated: false,
      });
    },
    setFiles: (pr, files) => write(`files-${pr}.json`, files),
    setRepoFile: (path, text) => {
      mkdirSync(dirname(join(dir, "repo-files", path)), { recursive: true });
      writeFileSync(join(dir, "repo-files", path), text);
    },
    setConfig: (yaml) => {
      if (yaml === null) rmSync(join(dir, "jig.yaml"), { force: true });
      else write("jig.yaml", yaml);
    },
    async dispatch(args, entry, extra = {}) {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          `--config=${BUNFIG}`,
          ...(entry === undefined ? [JIG, "dispatch"] : [entry]),
          ...args,
        ],
        {
          cwd: forge.repo,
          env: { ...env, ...extra },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const deadline = setTimeout(() => child.kill(), 60_000);
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      clearTimeout(deadline);
      return { exitCode, stdout, stderr };
    },
    close: () => {
      server.stop(true);
    },
  };
}

/**
 * The tracker's facet reads (detection, store health) answered for a
 * repository with no issue types, no issue fields and no issue carrying a
 * facet's label: every count aliased in `query` is zero, so each facet the
 * configuration leaves unnamed stays in labels.
 */
function noFacetStores(query: string): Record<string, unknown> {
  const none = { pageInfo: { hasNextPage: false }, nodes: [] };
  const counts = [...query.matchAll(/(\w+):\s*issues\(/g)].map((m) => [
    m[1] as string,
    { totalCount: 0 },
  ]);
  return {
    issueTypes: none,
    issueFields: none,
    owner: { __typename: "User", login: "example-org" },
    ...Object.fromEntries(counts),
  };
}

/**
 * An open issue of the tracker, assigned to `login`, in GitHub node form:
 * ranked medium unless `labels` names its priority or `ranked` is false,
 * since the dispatcher holds an item with none (`dispatch.missing_priority`).
 */
export function assignedIssue(
  number: number,
  login: string,
  labels: string[],
  ranked = true,
) {
  return issueNode({
    number,
    repo: SLUG,
    assignee: login,
    labels:
      !ranked || labels.some((l) => l.startsWith("priority:"))
        ? labels
        : [...labels, "priority: medium"],
    extra: { subIssues: { pageInfo: { hasNextPage: false }, nodes: [] } },
  });
}
