/**
 * Who may resolve a thread that one login wrote alone. The scripts run against
 * a fake GitHub that keeps its comments, so each case is what an agent and a
 * person sharing a login can really post, copy and edit.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { spawnSync } from "../../../../plugin/shared/guarded-git-spawn.ts";
import { scriptArgv } from "../skill-argv.ts";
import { checkedSpawn, gitCleanEnv } from "./scripts-harness.ts";

const REVIEWED = "a".repeat(40);
const FIX = "b".repeat(40);
const HEAD = "c".repeat(40);
const ELSEWHERE = "d".repeat(40);
/** Older than the finding, on a branch merged into the pull request after it. */
const PARALLEL = "e".repeat(40);
const TEST = "tests/guard.test.ts";

interface Comment {
  id: string;
  /** The thread it is in: 0 is `PRRT_x`, the one the tests answer and resolve. */
  thread: number;
  number: number;
  login: string;
  body: string;
}
interface OpenThreadRequest {
  commit_id: string;
  path: string;
  line: number;
  side: string;
  body: string;
}
interface Forge {
  state: "open" | "closed";
  /** The head while the finding is written; the fix lands after it. */
  headAtFinding: string;
  comments: Comment[];
  /** Every request body posted to `pulls/42/comments`, in order. */
  requests: OpenThreadRequest[];
  resolved: boolean;
}

const FAKE_GH = `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const file = process.env.FAKE_FORGE;
const forge = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const text = args.join(" ");
const save = () => writeFileSync(file, JSON.stringify(forge));
const answer = (value) => {
  save();
  console.log(typeof value === "string" ? value : JSON.stringify(value));
  process.exit(0);
};
const unhandled = () => {
  console.error("fake gh: unhandled: " + text);
  process.exit(2);
};
const input = () => JSON.parse(readFileSync(0, "utf8"));
const url = (comment) =>
  "https://github.com/acme/widgets/pull/42#discussion_r" + comment.number;
const add = (body, thread) => {
  const number = 100 + forge.comments.length;
  const comment = { id: "PRRC_" + number, thread, number, login: "operator", body: body.trimEnd() };
  forge.comments.push(comment);
  return comment;
};
const posted = (comment) =>
  url(comment) + "\\n" + JSON.stringify({ id: comment.id, body: comment.body });
const pullRequest = {
  headRefOid: "${HEAD}",
  repository: { nameWithOwner: "acme/widgets", url: "https://github.example/acme/widgets" },
  number: 42,
  state: forge.state.toUpperCase(),
};
if (args[0] === "repo") answer("acme/widgets");
if (args[0] !== "api") unhandled();
if (args[1] === "graphql") {
  if (args.includes("--input")) {
    const { query, variables } = input();
    if (!query.includes("addPullRequestReviewThreadReply")) unhandled();
    const comment = add(variables.body, 0);
    answer(posted(comment));
  }
  if (text.includes("resolveReviewThread")) {
    forge.resolved = true;
    answer("true");
  }
  answer({
    data: {
      viewer: { login: "operator" },
      node: {
        __typename: "PullRequestReviewThread",
        id: "PRRT_x",
        pullRequest,
        comments: {
          nodes: forge.comments.filter(({ thread }) => thread === 0).map(({ id, login, body }, minute) => ({
            id,
            body,
            author: { login },
            originalCommit: { oid: "${REVIEWED}" },
            createdAt: "2026-01-01T00:" + String(minute).padStart(2, "0") + ":00Z",
          })),
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  });
}
const path = args.find((arg) => arg.startsWith("repos/acme/widgets/"))?.slice(19) ?? unhandled();
if (path === "pulls/42") answer({ state: forge.state, head: forge.headAtFinding });
if (path === "pulls/42/comments") {
  const request = input();
  forge.requests = [...(forge.requests ?? []), request];
  const threads = new Set(forge.comments.map(({ thread }) => thread));
  answer(posted(add(request.body, threads.size)));
}
const parents = {
  "${FIX}": ["${REVIEWED}"],
  "${HEAD}": ["${FIX}", "${PARALLEL}"],
};
const reaches = (from, to) =>
  from === to || (parents[from] ?? []).some((parent) => reaches(parent, to));
const [from, to] = /^compare\\/(\\w+)\\.\\.\\.(\\w+)/.exec(path)?.slice(1) ?? [];
if (from !== undefined)
  answer(from === to ? "identical" : reaches(to, from) ? "ahead" : reaches(from, to) ? "behind" : "diverged");
if (/^commits\\/\\w+$/.test(path)) answer("src/guard.ts\\n${TEST}");
unhandled();
`;

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "agent-thread-"));
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "home"));
  writeFakeProgram(join(root, "bin", "gh"), FAKE_GH);
  const repo = join(root, "repo");
  checkedSpawn("git", ["init", "-q", repo], {
    encoding: "utf8",
    env: gitCleanEnv(),
  });
  checkedSpawn(
    "git",
    [
      "-C",
      repo,
      "remote",
      "add",
      "origin",
      "https://github.com/acme/widgets.git",
    ],
    { encoding: "utf8", env: gitCleanEnv() },
  );
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

let sequence = 0;

/** One pull request with one thread, and the machine an agent runs on. */
function scene() {
  const dir = join(root, `scene-${++sequence}`);
  mkdirSync(dir);
  const file = join(dir, "forge.json");
  const write = (forge: Forge) => writeFileSync(file, JSON.stringify(forge));
  const read = (): Forge => JSON.parse(readFileSync(file, "utf8"));
  write({
    state: "open",
    headAtFinding: REVIEWED,
    comments: [],
    requests: [],
    resolved: false,
  });
  const run = (
    script: string,
    args: string[],
    {
      input = "",
      home = join(dir, "jig"),
      env = {},
    }: { input?: string; home?: string; env?: Record<string, string> } = {},
  ) => {
    const r = spawnSync(
      process.execPath,
      [...scriptArgv("resolve-review-comments", script), ...args],
      {
        cwd: join(root, "repo"),
        env: {
          ...gitCleanEnv(),
          HOME: join(root, "home"),
          USERPROFILE: join(root, "home"),
          JIG_HOME: home,
          PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`,
          FAKE_FORGE: file,
          GH_CALL_TIMEOUT: "20",
          ...env,
        },
        encoding: "utf8",
        input,
        timeout: 30_000,
      },
    );
    return { ...r, exitCode: r.status };
  };
  const finding = join(dir, "finding.md");
  writeFileSync(finding, "The guard is missing.\n");
  return {
    dir,
    read,
    run,
    edit(change: (forge: Forge) => void) {
      const forge = read();
      change(forge);
      write(forge);
    },
    open: (...extra: string[]) =>
      run("open-thread", [
        "42",
        ...["--commit", REVIEWED],
        ...["--path", "src/guard.ts", "--line", "7"],
        ...["--station", "independent-check", "--run", "run-1"],
        ...["--body-file", finding],
        ...extra,
      ]),
    answer: (commit = FIX, test = TEST) =>
      run(
        "reply-to-thread",
        ["PRRT_x", "--fix-commit", commit, "--failing-test", test],
        { input: "**accepted** — added the guard.\n" },
      ),
    /** What a person types on GitHub under the same login. */
    person(body: string) {
      this.edit(({ comments }) => {
        const number = 900 + comments.length;
        comments.push({
          id: `PRRC_${number}`,
          thread: 0,
          number,
          login: "operator",
          body,
        });
      });
    },
    refuses(why: string) {
      const r = run("resolve-thread", ["PRRT_x"]);
      expectSpawnExit(r, 6);
      expect(r.stderr).toContain("REPLY_REQUIRED");
      expect(r.stderr).toContain(why);
      expect(read().resolved).toBe(false);
    },
  };
}

const NOT_ALL_AGENTS =
  "no agent on this machine posted every comment in it as it stands now";

const NO_PROOF = "does not name a fixing commit and a test";

describe("a thread that only the resolving login wrote in", () => {
  it("is resolved when an agent opened it and answered it with proof", () => {
    const s = scene();
    const opened = s.open();
    expectSpawnExit(opened, 0);
    expect(opened.stdout).toBe(
      "https://github.com/acme/widgets/pull/42#discussion_r100\n",
    );
    expectSpawnExit(s.answer(), 0);
    const [finding, answer] = s.read().comments;
    expect(finding?.body).toMatch(
      /^The guard is missing\.\n\n<!-- jig:agent-comment station=independent-check run=run-1 -->$/,
    );
    expect(answer?.body).toStartWith("**accepted** — added the guard.\n\n");
    expect(answer?.body).toContain(
      `(https://github.example/acme/widgets/commit/${FIX})`,
    );
    expect(answer?.body).toContain(`\`${TEST}\``);
    const r = s.run("resolve-thread", ["PRRT_x"]);
    expectSpawnExit(r, 0);
    expect(s.read().resolved).toBe(true);
    const receipts = join(s.dir, "jig", "agent-comments");
    const files = readdirSync(receipts);
    expect(files).toHaveLength(2);
    if (process.platform !== "win32")
      for (const file of files)
        expect(statSync(join(receipts, file)).mode & 0o777).toBe(0o600);
  });

  it("still verifies when GitHub answers with CRLF line endings", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    expectSpawnExit(s.answer(), 0);
    s.edit(({ comments }) => {
      for (const comment of comments)
        comment.body = comment.body.replaceAll("\n", "\r\n");
    });
    expectSpawnExit(s.run("resolve-thread", ["PRRT_x"]), 0);
  });

  it("stays open when a person opened it, whoever answered", () => {
    const s = scene();
    s.person("Please rename this.");
    expectSpawnExit(s.answer(), 0);
    s.refuses(NOT_ALL_AGENTS);
  });

  for (const place of ["between", "after"] as const)
    it(`stays open when a person wrote ${place} the agent's comments`, () => {
      const s = scene();
      expectSpawnExit(s.open(), 0);
      if (place === "between") s.person("I would rather keep it.");
      expectSpawnExit(s.answer(), 0);
      if (place === "after") s.person("I am not convinced.");
      s.refuses(NOT_ALL_AGENTS);
    });

  it("stays open when a person copied an agent's marker into their comment", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    const [opened] = s.read().comments;
    const marker = opened?.body.split("\n").at(-1) ?? "";
    expect(marker).toStartWith("<!-- jig:agent-comment ");
    // The marker under other words, and the agent's comment copied whole.
    for (const body of [
      `Please rename this.\n\n${marker}`,
      opened?.body ?? "",
    ]) {
      s.edit((forge) => {
        forge.comments = [];
      });
      s.person(body);
      expectSpawnExit(s.answer(), 0);
      s.refuses(NOT_ALL_AGENTS);
      rmSync(join(s.dir, "jig"), { recursive: true });
      expectSpawnExit(s.open(), 0);
    }
  });

  it("stays open when a receipt is cut short", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    const receipts = join(s.dir, "jig", "agent-comments");
    for (const file of readdirSync(receipts))
      writeFileSync(join(receipts, file), '{"v":1');
    expectSpawnExit(s.answer(), 0);
    s.refuses(NOT_ALL_AGENTS);
  });

  it("stays open when a person edited the agent's comment", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    expectSpawnExit(s.answer(), 0);
    s.edit(({ comments }) => {
      const [finding] = comments;
      if (finding) finding.body = `Wait for me.\n${finding.body}`;
    });
    s.refuses(NOT_ALL_AGENTS);
  });

  it("stays open on a machine that did not write the markers", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    expectSpawnExit(s.answer(), 0);
    const other = join(s.dir, "other-machine");
    const r = s.run("resolve-thread", ["PRRT_x"], { home: other });
    expectSpawnExit(r, 6);
    expect(r.stderr).toContain(NOT_ALL_AGENTS);
    expect(s.read().resolved).toBe(false);
    expect(existsSync(other)).toBe(false);
  });

  it("is resolved by the proven answer after a reply that had no proof yet", () => {
    const s = scene();
    const reply = () =>
      expectSpawnExit(
        s.run("reply-to-thread", ["PRRT_x"], {
          input: "**accepted** — added the guard; not yet pushed.\n",
        }),
        0,
      );
    expectSpawnExit(s.open(), 0);
    s.refuses(NO_PROOF);
    reply();
    s.refuses(NO_PROOF);
    expectSpawnExit(s.answer(), 0);
    // A reply after the proof reopens the question.
    reply();
    s.refuses(NO_PROOF);
    expectSpawnExit(s.answer(), 0);
    expectSpawnExit(s.run("resolve-thread", ["PRRT_x"]), 0);
  });

  it("is judged apart from another thread the agent opened", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    expectSpawnExit(s.answer(), 0);
    expectSpawnExit(s.open(), 0);
    expect(s.read().comments.map(({ thread }) => thread)).toEqual([0, 0, 1]);
    expectSpawnExit(s.run("resolve-thread", ["PRRT_x"]), 0);
  });

  it("stays open when it opens with an answer", () => {
    const s = scene();
    s.person("placeholder");
    expectSpawnExit(s.answer(), 0);
    s.edit(({ comments }) => comments.shift());
    s.refuses("does not open with a finding");
  });

  it("stays open once the fix left the pull request", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    expectSpawnExit(s.answer(), 0);
    const gh = join(root, "bin", "gh");
    const script = readFileSync(gh, "utf8");
    if (process.platform === "win32") return;
    writeFileSync(gh, script.replace(`["${FIX}", "${PARALLEL}"]`, "[]"));
    try {
      s.refuses("is not on the pull request's head");
    } finally {
      writeFileSync(gh, script);
    }
  });
});

describe("an answer whose proof GitHub does not confirm", () => {
  for (const [name, commit, test, why] of [
    [
      "a commit elsewhere",
      ELSEWHERE,
      TEST,
      "is not on the pull request's head",
    ],
    ["the reviewed commit", REVIEWED, TEST, "does not descend from"],
    ["an older commit merged later", PARALLEL, TEST, "does not descend from"],
    [
      "an untouched test",
      FIX,
      "tests/other.test.ts",
      "does not change the test",
    ],
  ] as const)
    it(`is not posted: ${name}`, () => {
      const s = scene();
      expectSpawnExit(s.open(), 0);
      const r = s.answer(commit, test);
      expectSpawnExit(r, 6);
      expect(r.stderr).toContain(why);
      expect(s.read().comments).toHaveLength(1);
    });

  it("is not posted with half a proof, a short commit or another outcome", () => {
    const s = scene();
    for (const [args, input] of [
      [["--fix-commit", FIX], "**accepted** — done.\n"],
      [["--failing-test", TEST], "**accepted** — done.\n"],
      [
        ["--fix-commit", "bbbbbbb", "--failing-test", TEST],
        "**accepted** — done.\n",
      ],
      [
        ["--fix-commit", FIX, "--failing-test", TEST],
        "**rejected** — intended.\n",
      ],
    ] as const)
      expectSpawnExit(
        s.run("reply-to-thread", ["PRRT_x", ...args], { input }),
        2,
      );
    expect(s.read().comments).toEqual([]);
  });
});

describe("open-thread", () => {
  it("posts the finding on the reviewed commit and line", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    const requests = s.read().requests;
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) throw new Error("open-thread sent no request");
    expect(Object.keys(request).sort()).toEqual([
      "body",
      "commit_id",
      "line",
      "path",
      "side",
    ]);
    expect(request.commit_id).toBe(REVIEWED);
    expect(request.path).toBe("src/guard.ts");
    expect(request.line).toBe(7);
    expect(request.side).toBe("RIGHT");
    expect(request.body).toMatch(
      /<!-- jig:agent-comment station=independent-check run=run-1 -->$/,
    );
  });

  it("posts the finding on the left side when asked", () => {
    const s = scene();
    expectSpawnExit(s.open("--side", "LEFT"), 0);
    const requests = s.read().requests;
    expect(requests).toHaveLength(1);
    expect(requests[0]?.side).toBe("LEFT");
  });

  it("refuses a closed pull request and a bad name", () => {
    const s = scene();
    expectSpawnExit(s.open("--run", "a b"), 2);
    s.edit((forge) => {
      forge.state = "closed";
    });
    expectSpawnExit(s.open(), 5);
    expect(s.read().comments).toEqual([]);
  });

  it("refuses once the head moved past the commit that was read", () => {
    const s = scene();
    s.edit((forge) => {
      forge.headAtFinding = HEAD;
    });
    const r = s.open();
    expectSpawnExit(r, 1);
    expect(r.stderr).toContain("read the finding again on the head");
    expect(s.read().comments).toEqual([]);
  });

  it("asks the drive lease fence right before it posts", () => {
    const s = scene();
    const r = s.run(
      "open-thread",
      [
        "42",
        ...["--commit", REVIEWED],
        ...["--path", "src/guard.ts", "--line", "7"],
        ...["--station", "check", "--run", "1"],
        ...["--body-file", join(s.dir, "finding.md")],
      ],
      // A session that names no running process cannot pass the fence.
      { env: { DRIVE_PR_SESSION: "not-a-pid" } },
    );
    expectSpawnExit(r, 2);
    expect(r.stderr).toContain("DRIVE_PR_SESSION");
    expect(s.read().comments).toEqual([]);
  });

  it("names the comment and leaves the thread for a person when no receipt could be left", () => {
    const s = scene();
    writeFileSync(join(s.dir, "jig"), "a file where the Jig home should be");
    const r = s.open();
    expectSpawnExit(r, 0);
    expect(r.stdout).toContain("#discussion_r100");
    expect(r.stderr).toContain("left no receipt");
    expect(s.read().comments).toHaveLength(1);
    rmSync(join(s.dir, "jig"));
    expectSpawnExit(s.answer(), 0);
    s.refuses(NOT_ALL_AGENTS);
  });
});
