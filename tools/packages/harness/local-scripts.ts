/**
 * The local work of the do-item and followup skills as their scripts do it:
 * one case per duty and failure the parity inventory lists for them
 * (`design/hub-parity/cases/pickup.json` and `followup-settle.json`) that a
 * script carries out. Arming the drive is the drive-pr skill's script, the
 * pass's result is the dispatcher's, and running the gates is the session's
 * own, so none of them is here.
 *
 * Each case runs against a fake GitHub and leaves an outcome: what each
 * command printed and how it ended, and what was written where. The outcomes
 * of the last release that kept the scripts in the plugin are in
 * `fixtures/local-scripts-v0.442.5.json`:
 *
 *   bun tools/packages/harness/local-scripts.ts <plugin directory of v0.442.5>
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { isRecord } from "../../../plugin/shared/guards.ts";
import { claimBody } from "../../../packages/harness/src/shared/records/forge-claims.ts";
import {
  FOLLOWUP_CLAIM,
  manualClaim,
} from "../../../packages/harness/src/shared/records/followup-claims.ts";
import {
  type FakeForge,
  fakeForge,
  forgeComment,
} from "../../../plugin/shared/__tests__/ledger-forge-fixtures.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { git } from "../../plugin/artifact.ts";
import { trackerWorld, type WorldOptions } from "./do-item/tracker-world.ts";
import { APP, Estate, PERSON, records, UNMANAGED } from "./github-estate.ts";
import { seed } from "../source-bindings/github-registry.ts";
import { type PublicGitHub, startPublicGitHub } from "./public-github.ts";
import { type Ran, runProgram } from "./suite.ts";

export const SLUG = `${APP.owner}/${APP.name}`;
/** The pull request the followup cases settle; the fake forge's own number. */
export const MERGED = "999";
const ISSUE = {
  found: true,
  identifier: "#5",
  title: "Refuse an empty name",
  description: "The form accepts an empty name.",
  labels: ["bug"],
  type: "bug",
  priority: 2,
  size: "small",
};
const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
  states:
    blocked: Blocked
  facets:
    type: { store: label }
    priority: { store: label }
    size: { store: label }
repository:
  base_branch: main
followup:
  off: [live-verification]
  authority:
    stop-driver: person
`;
const TAXONOMY = `version: 1
types:
  - id: bug
    notes: a defect
statuses:
  - id: todo
    notes: ready to start
groups:
  - id: size
    required: true
    notes: effort estimate
    labels:
      - id: small
        notes: a day at most
`;
const RUN = {
  schema: 1,
  pr: Number(MERGED),
  facts: { mode: "post-merge", remote: "origin", integrationBranch: "main" },
  arms: { apply: [], skipped: [] },
  verdicts: {},
  marker: null,
};

/** One command of a case: the skill, the script and its arguments. */
export type Step = readonly [skill: string, script: string, ...args: string[]];

export interface Case {
  readonly steps: readonly Step[];
  /** What the tracker holds of issue #5, beyond an open, unassigned issue. */
  readonly world?: WorldOptions;
  /** Until when the tracker refuses every request for its rate limit. */
  readonly limitedUntil?: string;
  /** The comments the merged pull request already has. */
  readonly comments?: readonly unknown[];
}

export const marker = (id: number, login: string) =>
  forgeComment(
    id,
    claimBody(
      FOLLOWUP_CLAIM,
      manualClaim(Number(MERGED), { host: "sha256:0123456789abcdef" }, false),
    ),
    login,
  );

const followup = (...args: string[]): Step => ["followup", "followup", ...args];

/** The followup arms that apply to the run above with the configuration above. */
const ARMS = [
  "tracker",
  "deferred-findings",
  "out-of-tree",
  "scaffolding",
  "next-step",
];

export const CASES: Readonly<Record<string, Case>> = {
  "do-item: the item is read and its work derived": {
    steps: [
      ["do-item", "get_issue", "#5"],
      ["do-item", "list_comments", "#5"],
      ["do-item", "determine_type", "issue.json"],
      ["do-item", "determine_agent", "issue.json"],
      ["do-item", "determine_route", "issue.json"],
    ],
  },
  "do-item: the item is claimed and its findings are posted": {
    steps: [
      ["do-item", "tracker", "claim", "#5"],
      ["do-item", "tracker", "comment", "#5", "--body-file", "note.md"],
      ["do-item", "list_comments", "#5"],
    ],
  },
  "do-item: the branch and the pull request are planned": {
    steps: [
      ["do-item", "intent-chain", "--input", "chain.json"],
      [
        ...(["do-item", "pr-plan", "branch", "--issue", "#5"] as const),
        ...["--title", ISSUE.title, "--issue-json", "issue.json"],
      ],
      [
        ...(["do-item", "pr-plan", "open", "--issue", "#5"] as const),
        ...["--issue-json", "issue.json", "--json"],
      ],
    ],
  },
  "do-item: the start rules refuse the claim": {
    steps: [["do-item", "tracker", "claim", "#5"]],
    world: { blockers: [{ number: 4, state: "OPEN" }] },
  },
  "do-item: the tracker limits its rate": {
    steps: [["do-item", "tracker", "claim", "#5"]],
    limitedUntil: "2100-01-01T00:00:00Z",
  },
  "do-item: a question for a person is left on the item": {
    steps: [
      ["do-item", "tracker", "comment", "#5", "--body-file", "note.md"],
      ["do-item", "tracker", "transition", "#5", "blocked"],
    ],
    world: { repoLabels: ["Blocked"] },
  },
  "followup: the follow-up is claimed and every arm settled": {
    steps: [
      ["followup", "marker", "claim", MERGED, "--repo", SLUG],
      followup("arms", "--json"),
      followup("settle"),
      ...ARMS.map((arm) =>
        followup("record", arm, "not-owed", "--evidence", `${arm}: checked`),
      ),
      followup("settle", "--json"),
      followup("authority", "--json"),
      [
        ...(["followup", "marker", "done", MERGED] as const),
        ...["--comment", "101", "--repo", SLUG],
      ],
    ],
  },
  "followup: an arm needs a person": {
    steps: [
      followup(
        ...["record", "out-of-tree", "owed"],
        ...["--evidence", "a person rotates the key"],
      ),
      followup("settle", "--json"),
    ],
  },
  "followup: an earlier claim holds the follow-up": {
    steps: [["followup", "marker", "claim", MERGED, "--repo", SLUG]],
    comments: [marker(50, "maintainer")],
  },
};

/** What a case left behind. */
/**
 * Keys a step's printed object gained after the capture, by case and step
 * index: the output keeps every key the captured release printed, with the
 * same value, and adds these.
 */
export const ADDED_SINCE_CAPTURE: Readonly<
  Record<string, Readonly<Record<number, readonly string[]>>>
> = {
  "do-item: the item is read and its work derived": {
    4: ["delegation_model"],
  },
};

export interface Result {
  readonly steps: readonly { exitCode: number; stdout: unknown }[];
  /** What was written to the tracker, in order, and the issue after it. */
  readonly tracker: readonly string[];
  readonly issue: { labels: string[]; logins: string[] };
  /** The merged pull request's comments. */
  readonly comments: readonly string[];
}

/** How a step is started: the program and the arguments before the step's own. */
export type Starter = (step: Step) => readonly [string, ...string[]];

/**
 * `gh` for the cases: a GraphQL request goes to the tracker's world, at the
 * address in `TRACKER_WORLD`; every other command is the fake forge's, which
 * knows the headers by their short option and prints them for listings only.
 */
const GH = `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.slice(0, 2).join(" ") === "api graphql") {
  const answer = await fetch(process.env.TRACKER_WORLD, { method: "POST", body: await Bun.stdin.text() });
  let head = "HTTP/2.0 " + answer.status + "\\r\\n";
  answer.headers.forEach((value, name) => { head += name + ": " + value + "\\r\\n"; });
  process.stdout.write(head + "\\r\\n" + (await answer.text()));
  process.exit(0);
}
const forge = Bun.spawnSync([process.env.FORGE_GH, ...args.map((arg) => (arg === "--include" ? "-i" : arg))], { stdin: "inherit", stdout: "pipe", stderr: "inherit" });
const said = forge.stdout.toString();
const headed = !args.includes("--include") || forge.exitCode !== 0 || said.startsWith("HTTP/");
process.stdout.write((headed ? "" : "HTTP/2.0 200 OK\\r\\n\\r\\n") + said);
process.exit(forge.exitCode);
`;

/** Answers a GraphQL request the way GitHub refuses one for its rate limit. */
const limited = (until: string): Response =>
  Response.json(
    { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
    {
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Date.parse(until) / 1000),
      },
    },
  );

type Operation = { query: string; variables: Record<string, unknown> };

/** The nodes a request for their repositories names. */
function idsIn(request: unknown): readonly unknown[] {
  const variables = isRecord(request) ? request.variables : undefined;
  const ids = isRecord(variables) ? variables.ids : undefined;
  return Array.isArray(ids) ? ids : [];
}

/**
 * Git's transport for a checkout whose `origin` names GitHub: it serves the
 * local repository `fixture.upstream` names. The address stays GitHub's, since
 * the harness proves the repository from it; `url.<base>.insteadOf` would
 * change the address git reports.
 */
const TRANSPORT = `#!/bin/sh
upstream=$(git config --get fixture.upstream) || exit 1
unset GIT_DIR
while read -r line; do
  case "$line" in
    capabilities) printf 'connect\\n\\n' ;;
    "connect git-upload-pack") printf '\\n'; exec git upload-pack "$upstream" ;;
    connect*) printf 'fallback\\n' ;;
    *) exit 0 ;;
  esac
done
`;

/** Makes `dir`'s `origin` fetch from the local repository `upstream`. */
export function servesOrigin(dir: string, upstream: string): void {
  git(dir, ["config", "remote.origin.vcs", "fixture"]);
  git(dir, ["config", "fixture.upstream", upstream]);
}

/** GitHub, a checkout of `acme/app` and the places a person's shell names, for the cases. */
export class Desk {
  readonly scratch = mkdtempSync(join(tmpdir(), "jig-local-scripts-"));
  readonly #bin = join(this.scratch, "bin");
  #github: PublicGitHub | undefined;
  #tracker: ReturnType<typeof Bun.serve> | undefined;
  /** What GitHub shows of the repository and its registry. */
  estate = new Estate();
  #registry = this.estate.registry([{}]);
  #records: Record<string, string>[] = [];
  world = trackerWorld([], []);
  forge: FakeForge = fakeForge([], { login: "drive-bot" });
  #limited: string | undefined;
  #made = 0;
  checkout = "";

  /** GitHub as the harness itself asks it: who the repositories are and what the registry says. */
  #shown(url: string, init: RequestInit): Promise<Response> {
    const body = init.body === undefined ? "" : String(init.body);
    if (body.includes("JigNodeHomes"))
      this.estate.nodes = idsIn(JSON.parse(body)).map(() => ({
        __typename: "Issue",
        repository: { nameWithOwner: SLUG },
      }));
    return this.estate.fake.fetch(url, init);
  }

  async open(): Promise<void> {
    this.#github = await startPublicGitHub(this.scratch, (url, init) =>
      this.#shown(url, init),
    );
    this.#tracker = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) =>
        this.#limited === undefined
          ? this.world.answer((await request.json()) as Operation)
          : limited(this.#limited),
    });
    mkdirSync(this.#bin);
    writeFakeProgram(join(this.#bin, "gh"), GH);
    writeFakeProgram(join(this.#bin, "git-remote-fixture"), TRANSPORT);
  }

  close(): void {
    this.#github?.stop();
    void this.#tracker?.stop(true);
    this.forge.close();
    rmSync(this.scratch, { recursive: true, force: true });
  }

  /** Makes the owner's registry say, from its next reading on, that a hub manages the repository. */
  becomesManaged(): void {
    const { refs } = this.#registry;
    seed(
      this.#registry,
      this.#records.slice(2),
      refs.get("refs/heads/main") ?? null,
    );
  }

  /** A new checkout, tracker and forge for `given`, in a repository that is unmanaged. */
  async prepare(given: Omit<Case, "steps">): Promise<void> {
    this.estate = new Estate();
    this.#records = await records(UNMANAGED, { authorityGeneration: 2 });
    this.#registry = this.estate.registry(this.#records.slice(0, 2));
    this.forge.close();
    this.forge = fakeForge([...(given.comments ?? [])], { login: "drive-bot" });
    writeFileSync(join(this.forge.dir, "label-config"), "{}");
    this.world = trackerWorld([], [], undefined, given.world);
    this.#limited = given.limitedUntil;
    const dir = join(this.scratch, `checkout-${this.#made++}`);
    const files: Record<string, string> = {
      ".gitignore": ".context/\n*.json\n*.md\n",
      ".config/jig.yaml": CONFIG,
      "label-taxonomy.yaml": TAXONOMY,
      "issue.json": JSON.stringify(ISSUE),
      "chain.json": JSON.stringify({ issue: ISSUE }),
      "note.md": "## Scout Findings (abc1234)\n\nThe form has no check.\n",
      "patch.json": JSON.stringify({ title: "Refuse an empty name at once" }),
      "new.json": JSON.stringify({
        title: "Trim a name",
        description: "The form keeps the spaces around a name.",
        type: "bug",
        priority: 2,
        size: "small",
      }),
      "paths.txt": ".config/jig.yaml\n",
      [`.context/scratch/followup/pr-${MERGED}.json`]: JSON.stringify(RUN),
      ".context/scratch/followup/current.json": JSON.stringify({
        pr: Number(MERGED),
      }),
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    const origin = `https://github.com/${SLUG}.git`;
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["remote", "add", "origin", origin],
      ["add", "."],
      [...identity, "commit", "-q", "-m", "base"],
      ["update-ref", "refs/remotes/origin/main", "HEAD"],
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      ["checkout", "-q", "-b", "5-refuse-an-empty-name"],
      [...identity, "commit", "-q", "--allow-empty", "-m", "fix: refuse it"],
    ])
      git(dir, args);
    const upstream = `${dir}.git`;
    git(this.scratch, ["init", "-q", "--bare", "-b", "main", upstream]);
    git(dir, ["push", "-q", upstream, "main"]);
    servesOrigin(dir, upstream);
    this.checkout = dir;
  }

  /** What a person's shell there gives a command, with `gh` the fake forge's. */
  env(home: string): Record<string, string> {
    const [forge = ""] = (this.forge.env.PATH ?? "").split(delimiter);
    return {
      HOME: home,
      USERPROFILE: home,
      TMPDIR: this.scratch,
      PATH: [
        this.#bin,
        dirname(process.execPath),
        ...(process.env.PATH ?? "").split(delimiter),
      ].join(delimiter),
      FORGE_GH: join(forge, "gh"),
      TRACKER_WORLD: String(this.#tracker?.url),
      LEDGER_FAKE_DIR: this.forge.dir,
      GH_TOKEN: PERSON,
      ...this.#github?.env,
    };
  }

  run(
    step: Step,
    start: Starter,
    home: string,
    env: Record<string, string> = {},
  ): Promise<Ran> {
    const [program, ...before] = start(step);
    return runProgram(program, [...before, ...step.slice(2)], {
      cwd: this.checkout,
      env: { ...this.env(home), ...env },
    });
  }

  /** The text with what differs from run to run named instead. */
  #settled(text: string): string {
    return text
      .replaceAll(this.checkout, "<checkout>")
      .replaceAll(/"pid":\d+/g, '"pid":"<pid>"')
      .replaceAll(/\b[0-9a-f]{64}\b/g, "<digest>")
      .replaceAll(/\b[0-9a-f]{40}\b/g, "<commit>")
      .replaceAll(/\b[0-9a-f]{16}\b/g, "<host>")
      .replaceAll(/\b20[2-9]\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "<time>");
  }

  async result(given: Case, start: Starter, home: string): Promise<Result> {
    await this.prepare(given);
    const steps: { exitCode: number; stdout: unknown }[] = [];
    for (const step of given.steps) {
      const { exitCode, stdout } = await this.run(step, start, home);
      steps.push({ exitCode, stdout: readable(this.#settled(stdout)) });
    }
    return {
      steps,
      tracker: this.world.writes.map((write) => this.#settled(write)),
      issue: this.world.state(),
      comments: this.forge.comments().map(({ body }) => this.#settled(body)),
    };
  }
}

/** Printed JSON as its value, so a difference is named by its key; any other text as it is. */
function readable(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export const CAPTURED = join(
  import.meta.dir,
  "fixtures",
  "local-scripts-v0.442.5.json",
);

if (import.meta.main) {
  const plugin = process.argv[2] ?? "";
  const desk = new Desk();
  await desk.open();
  const home = join(desk.scratch, "home");
  mkdirSync(home);
  const captured: Record<string, Result> = {};
  for (const [name, given] of Object.entries(CASES))
    captured[name] = await desk.result(
      given,
      ([skill, script]) =>
        // That release claimed a follow-up through its dispatcher's command.
        script === "marker"
          ? [process.execPath, join(plugin, "jig.ts"), "dispatch", "marker"]
          : [
              process.execPath,
              join(plugin, "skills", skill, "scripts", `${script}.ts`),
            ],
      home,
    );
  desk.close();
  mkdirSync(dirname(CAPTURED), { recursive: true });
  writeFileSync(CAPTURED, `${JSON.stringify(captured, null, 2)}\n`);
}
