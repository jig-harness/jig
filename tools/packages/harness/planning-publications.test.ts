// The planning and filing scripts that write to the tracker, run as
// `jig skill` runs them, with the publication guard (`OP-ID-11`) on a target
// that becomes managed while they run. Every write of each script takes its
// turn as the first one after the change: what came before it was sent, and
// nothing from it on. `publication.test.ts` covers each way of publishing,
// whatever script uses it.
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { git } from "../../plugin/artifact.ts";
import { thePlan, repository } from "./plan-epic/adapter-github-epic.ts";
import { GitHubRepo, repoIssue } from "./plan-epic/adapter-github-fixtures.ts";
import { answering, asked, filed, SIZES, TAXONOMY } from "./tracker-answers.ts";

const PROGRAM = join(import.meta.dir, "guarded-skill-program.ts");
const root = mkdtempSync(join(tmpdir(), "planning-publications-"));
const servers: { stop(now?: boolean): unknown }[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
  rmSync(root, { recursive: true, force: true });
});
let count = 0;

/** Where a repository's sizes are: in labels of their own names, or behind a prefix. */
const LABELLED = "size: { store: label }";
const PREFIXED = 'size: { store: label, prefix: "size: " }';
const FACETS = `    type: { store: label }
    priority: { store: label, prefix: "priority: " }
    ${LABELLED}
`;
const MOVE = ["file-issue", "check-fields", "move"];
const APPLY = ["plan-epic", "plan-epic", "apply", "#1", "--plan", "plan.json"];

/** One checkout of `acme/app` whose GitHub is `repo`, and what was written to it. */
class World {
  readonly dir = join(root, `w${count++}`);
  readonly sent: string[] = [];
  /** What a case's preparation found out, for its arguments to name in braces. */
  readonly vars: Record<string, string> = {};
  readonly #url: string;

  constructor(repo: GitHubRepo) {
    mkdirSync(join(this.dir, "home"), { recursive: true });
    mkdirSync(join(this.dir, ".config"));
    git(this.dir, ["init", "-q"]);
    git(this.dir, [
      "remote",
      "add",
      "origin",
      "https://github.com/acme/app.git",
    ]);
    this.configure(FACETS);
    writeFileSync(join(this.dir, "label-taxonomy.yaml"), TAXONOMY);
    git(this.dir, ["add", "--all"]);
    git(this.dir, [
      "-c",
      "user.name=Jig Test",
      "-c",
      "user.email=jig@example.invalid",
      "commit",
      "-q",
      "-m",
      "chore: configure",
    ]);
    git(this.dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(this.dir, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
    mkdirSync(join(this.dir, "bin"));
    // A `gh` that refuses to set an issue type, so a bug is filed in two tries.
    writeFakeProgram(
      join(this.dir, "bin/gh"),
      `#!/bin/sh
case "$1 $2" in
"issue list") echo "[]" ;;
"issue view") echo '{"issueType":null}' ;;
"issue create")
  echo "$*" | sed "s/ --.*//" >> "${join(this.dir, "filed.log")}"
  case " $* " in *" --type "*) echo "cannot set the issue type" >&2; exit 1 ;; esac
  echo https://github.com/jig-harness/jig/issues/900 ;;
*) exit 7 ;;
esac
`,
    );
    // The one read a script makes of the remote itself, which is never asked.
    writeFakeProgram(
      join(this.dir, "bin/git"),
      `#!/bin/sh\ncase " $* " in *" fetch "*) exit 0 ;; esac\nexec "${unshimmedGit() ?? "git"}" "$@"\n`,
    );
    const answer = answering(repo);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const { op, query, variables } = asked(await request.text());
        if (/^\s*mutation\b/.test(query)) this.sent.push(op);
        const data = answer({ op, query, variables });
        return Response.json(
          data instanceof Error
            ? { errors: [{ message: data.message }] }
            : { data },
        );
      },
    });
    servers.push(server);
    this.#url = `http://127.0.0.1:${server.port}/graphql`;
  }

  /** Commits where the repository keeps its facets. */
  configure(facets: string): void {
    this.file(
      ".config/jig.yaml",
      `dispatch:\n  identity: planner\nissue_tracker:\n  adapter: github\n  github:\n    repository: acme/app\n  facets:\n${facets}`,
    );
  }

  file(name: string, text: string): string {
    writeFileSync(join(this.dir, name), text);
    return name;
  }

  /** Runs a script; with `after`, the repository is managed once that many publications went out. */
  async run(args: readonly string[], after?: number) {
    const given = args.map((arg) =>
      arg.replace(/^\{(\w+)\}$/, (_, name: string) => this.vars[name] ?? ""),
    );
    const child = Bun.spawn([process.execPath, PROGRAM, ...given], {
      cwd: this.dir,
      env: {
        PATH: `${join(this.dir, "bin")}${delimiter}${process.env.PATH}`,
        HOME: join(this.dir, "home"),
        JIG_HOME: join(this.dir, "home/.jig"),
        GH_TOKEN: "gho_the_person",
        // `gh` takes no such address, and the guard refuses a run that gives it one.
        ...(args[0] === "jig" ? {} : { JIG_GITHUB_GRAPHQL_URL: this.#url }),
        ...(after === undefined
          ? {}
          : { JIG_TEST_MANAGED_AFTER: String(after) }),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  }

  /** Every write that reached GitHub, over HTTPS or through `gh`. */
  get written(): readonly string[] {
    const filed = join(this.dir, "filed.log");
    return [
      ...this.sent,
      ...(existsSync(filed)
        ? readFileSync(filed, "utf8").trim().split("\n")
        : []),
    ];
  }

  /** Runs a script that must succeed. */
  async passes(args: readonly string[]): Promise<void> {
    const ran = await this.run(args);
    expect(ran).toMatchObject({ code: 0 });
  }
}

/** How a script is run, and the fewest writes it makes when nothing stops it: a turn is started for each. */
interface Case {
  readonly repo: () => GitHubRepo;
  readonly args: readonly string[];
  readonly least: number;
  /** What comes before it, unmanaged and unguarded by the count. */
  readonly prepare?: (world: World) => Promise<void>;
}

const CASES: Readonly<Record<string, Case>> = {
  "the weekly sweep": {
    repo: () => filed(),
    args: ["file-issue", "check-fields", "check", "--yes"],
    least: 2,
  },
  "the check of one issue": {
    repo: () => filed(),
    args: ["file-issue", "check-fields", "check", "--issue", "#2", "--yes"],
    least: 2,
  },
  "the copy of a move between stores": {
    repo: () => sized(),
    prepare: async (world) => {
      world.file("target.yaml", FACETS.replace(LABELLED, PREFIXED));
      await world.passes([
        ...MOVE,
        "--target",
        "target.yaml",
        "--record",
        "record.json",
      ]);
    },
    args: [...MOVE, "--record", "record.json", "--copy", "--yes"],
    least: 2,
  },
  "the retirement after a move": {
    repo: () => sized(),
    prepare: async (world) => {
      world.file("target.yaml", FACETS.replace(LABELLED, PREFIXED));
      await world.passes([
        ...MOVE,
        "--target",
        "target.yaml",
        "--record",
        "record.json",
      ]);
      await world.passes([
        ...MOVE,
        "--record",
        "record.json",
        "--copy",
        "--yes",
      ]);
      world.configure(FACETS.replace(LABELLED, PREFIXED));
    },
    args: [...MOVE, "--record", "record.json", "--retire", "--yes"],
    least: 2,
  },
  "the hand-off of a filed issue": {
    repo: () => filed(),
    args: ["file-issue", "hand-off", "#1", "--to", "planner"],
    least: 1,
  },
  "the plan of an epic": {
    repo: () => repository(),
    prepare: async (world) => {
      world.file("plan.json", JSON.stringify(thePlan));
      const preview = await world.run([...APPLY]);
      const digest = /--approve (\w+)/.exec(preview.stdout)?.[1];
      world.vars.digest = digest ?? "none";
    },
    args: [...APPLY, "--approve", "{digest}"],
    least: 10,
  },
  "the verdict on an epic": {
    repo: () => repository(),
    prepare: async (world) => {
      world.file("report.md", "## Report\n\nNot met.\n");
      await world.passes([
        "accept-epic",
        "accept-epic",
        "snapshot",
        "--epic",
        "#1",
        "--out",
        "snapshot.json",
      ]);
    },
    args: [
      "accept-epic",
      "accept-epic",
      "post",
      "--epic",
      "#1",
      "--verdict",
      "REJECT",
      "--report",
      "report.md",
      "--snapshot",
      "snapshot.json",
    ],
    least: 1,
  },
  "a bug report": {
    repo: () => filed(),
    prepare: async (world) => {
      world.file(
        "draft.json",
        JSON.stringify({ title: "t", body: "b", labels: [], url: "u" }),
      );
    },
    args: ["jig", "report-bug", "file", "draft.json"],
    least: 2,
  },
};

/** Two issues whose size is a label of its own name, in a repository that also has the prefixed ones. */
function sized(): GitHubRepo {
  const repo = new GitHubRepo([
    repoIssue(1, { labels: ["bug", "small", "priority: high"] }),
    repoIssue(2, { labels: ["docs", "large", "priority: low"] }),
  ]);
  for (const size of SIZES) repo.labels.add(`size: ${size}`);
  return repo;
}

for (const [name, { repo, args, least, prepare }] of Object.entries(CASES))
  test.concurrent(`${name}: each write refuses once the target is managed`, async () => {
    const started = async () => {
      const world = new World(repo());
      await prepare?.(world);
      world.sent.length = 0;
      return world;
    };
    const stoppedAfter = async (after: number) => {
      const world = await started();
      const stopped = await world.run(args, after);
      expect(stopped.stderr).toContain("authority-unverified: ");
      expect(stopped.code).not.toBe(0);
      return world.written;
    };
    /** Each write from one to another, as the first after the change. */
    const turns = (from: number, to: number) =>
      Promise.all(
        Array.from({ length: to - from }, (_, at) => stoppedAfter(from + at)),
      );
    // The writes of a run are paced, so the turns known beforehand start with it.
    const whole = await started();
    const [ran, first] = await Promise.all([whole.run(args), turns(0, least)]);
    expect({ code: ran.code, stderr: ran.stderr }).toMatchObject({
      code: 0,
      stderr: expect.not.stringContaining("authority-unverified"),
    });
    expect(whole.written.length).toBeGreaterThanOrEqual(least);
    const each = [...first, ...(await turns(least, whole.written.length))];
    expect(each).toEqual(
      whole.written.map((_, after) => whole.written.slice(0, after)),
    );
  }, 120_000);
