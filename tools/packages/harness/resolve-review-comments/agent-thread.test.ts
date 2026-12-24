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
const TEST = "tests/guard.test.ts";

interface Comment {
  id: string;
  number: number;
  login: string;
  body: string;
}
interface Forge {
  state: "open" | "closed";
  /** The comments of the one thread, in order. */
  comments: Comment[];
  resolved: boolean;
  failPatch?: boolean;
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
const add = (body) => {
  const number = 100 + forge.comments.length;
  const comment = { id: "PRRC_" + number, number, login: "operator", body: body.trimEnd() };
  forge.comments.push(comment);
  return comment;
};
const pullRequest = {
  headRefOid: "${HEAD}",
  repository: { nameWithOwner: "acme/widgets" },
  number: 42,
  state: forge.state.toUpperCase(),
};
if (args[0] === "repo") answer("acme/widgets");
if (args[0] !== "api") unhandled();
if (args[1] === "graphql") {
  if (args.includes("--input")) {
    const { query, variables } = input();
    if (!query.includes("addPullRequestReviewThreadReply")) unhandled();
    const comment = add(variables.body);
    answer(
      query.includes("databaseId")
        ? { id: comment.id, databaseId: comment.number, url: url(comment), body: comment.body }
        : url(comment),
    );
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
          nodes: forge.comments.map(({ id, login, body }, minute) => ({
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
if (path === "pulls/42") answer({ state: forge.state, head: "${HEAD}" });
if (path === "pulls/42/comments") {
  const comment = add(input().body);
  answer({ node_id: comment.id, id: comment.number, html_url: url(comment), body: comment.body });
}
const patched = /^pulls\\/comments\\/(\\d+)$/.exec(path)?.[1];
if (patched !== undefined) {
  if (forge.failPatch) process.exit(1);
  const comment = forge.comments.find(({ number }) => number === Number(patched)) ?? unhandled();
  comment.body = input().body;
  answer(comment.body);
}
const order = ["${REVIEWED}", "${FIX}", "${HEAD}"];
const [from, to] = /^compare\\/(\\w+)\\.\\.\\.(\\w+)/.exec(path)?.slice(1).map((sha) => order.indexOf(sha)) ?? [];
if (from !== undefined)
  answer(from < 0 || to < 0 ? "diverged" : from === to ? "identical" : from < to ? "ahead" : "behind");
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
  write({ state: "open", comments: [], resolved: false });
  const run = (
    script: string,
    args: string[],
    { input = "", home = join(dir, "jig") } = {},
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

const NO_MARKER = "carries no marker of an agent on this machine";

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
      /^The guard is missing\.\n\n<!-- jig:agent-comment finding station=independent-check run=run-1 mac=[0-9a-f]{64} -->$/,
    );
    expect(answer?.body).toStartWith("**accepted** — added the guard.\n\n");
    expect(answer?.body).toContain(
      `https://github.com/acme/widgets/commit/${FIX}`,
    );
    expect(answer?.body).toContain(`\`${TEST}\``);
    const r = s.run("resolve-thread", ["PRRT_x"]);
    expectSpawnExit(r, 0);
    expect(s.read().resolved).toBe(true);
    if (process.platform !== "win32")
      expect(
        statSync(join(s.dir, "jig", "agent-comment-secret")).mode & 0o777,
      ).toBe(0o600);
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
    s.refuses(NO_MARKER);
  });

  for (const place of ["between", "after"] as const)
    it(`stays open when a person wrote ${place} the agent's comments`, () => {
      const s = scene();
      expectSpawnExit(s.open(), 0);
      if (place === "between") s.person("I would rather keep it.");
      expectSpawnExit(s.answer(), 0);
      if (place === "after") s.person("I am not convinced.");
      s.refuses(NO_MARKER);
    });

  it("stays open when a person copied an agent's marker into their comment", () => {
    const agent = scene();
    expectSpawnExit(agent.open(), 0);
    const [opened] = agent.read().comments;
    const marker = opened?.body.split("\n").at(-1) ?? "";
    // The marker under other words, and the agent's comment copied whole.
    for (const body of [
      `Please rename this.\n\n${marker}`,
      opened?.body ?? "",
    ]) {
      agent.edit((forge) => {
        forge.comments = [];
      });
      agent.person(body);
      expectSpawnExit(agent.answer(), 0);
      agent.refuses(NO_MARKER);
    }
  });

  it("stays open when a person typed a marker with a made-up signature", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    s.edit(({ comments }) => {
      for (const comment of comments)
        comment.body = comment.body.replace(/mac=\w+/, `mac=${"0".repeat(64)}`);
    });
    expectSpawnExit(s.answer(), 0);
    s.refuses(NO_MARKER);
  });

  it("stays open when a person edited the agent's comment", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    expectSpawnExit(s.answer(), 0);
    s.edit(({ comments }) => {
      const [finding] = comments;
      if (finding) finding.body = `Wait for me.\n${finding.body}`;
    });
    s.refuses(NO_MARKER);
  });

  it("stays open on a machine that did not write the markers", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    expectSpawnExit(s.answer(), 0);
    const other = join(s.dir, "other-machine");
    const r = s.run("resolve-thread", ["PRRT_x"], { home: other });
    expectSpawnExit(r, 6);
    expect(r.stderr).toContain(NO_MARKER);
    expect(s.read().resolved).toBe(false);
    expect(existsSync(other)).toBe(false);
  });

  it("stays open without an answer, or with one that names no proof", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    s.refuses("does not name a fixing commit and a test");
    expectSpawnExit(
      s.run("reply-to-thread", ["PRRT_x"], {
        input: "**accepted** — added the guard.\n",
      }),
      0,
    );
    s.refuses(NO_MARKER);
  });

  it("stays open when an agent's finding follows the answer", () => {
    const s = scene();
    expectSpawnExit(s.open(), 0);
    expectSpawnExit(s.answer(), 0);
    expectSpawnExit(s.open(), 0);
    s.refuses("does not name a fixing commit and a test");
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
    writeFileSync(gh, script.replace(`"${FIX}", "${HEAD}"]`, `"${HEAD}"]`));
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
    ["the reviewed commit", REVIEWED, TEST, "is not newer than the finding"],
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
  it("refuses a closed pull request, a marker in the text and a bad name", () => {
    const s = scene();
    expectSpawnExit(s.open("--run", "a b"), 2);
    writeFileSync(
      join(s.dir, "finding.md"),
      "Text\n<!-- jig:agent-comment finding -->\n",
    );
    expectSpawnExit(s.open(), 2);
    writeFileSync(join(s.dir, "finding.md"), "Text\n");
    s.edit((forge) => {
      forge.state = "closed";
    });
    expectSpawnExit(s.open(), 5);
    expect(s.read().comments).toEqual([]);
  });

  it("leaves a thread for a person when the marker could not be written", () => {
    const s = scene();
    s.edit((forge) => {
      forge.failPatch = true;
    });
    expectSpawnExit(s.open(), 1);
    expect(s.read().comments).toHaveLength(1);
    s.edit((forge) => {
      forge.failPatch = false;
    });
    expectSpawnExit(s.answer(), 0);
    s.refuses(NO_MARKER);
  });
});
