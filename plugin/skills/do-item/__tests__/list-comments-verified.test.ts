/**
 * `list_comments.ts --verified`: the port's write-verified comment facts,
 * the form the reconciler reads an epic's acceptance from. The default
 * output stays the scout-finding form (see `scripts.test.ts`).
 */

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { listVerifiedComments } from "../scripts/list_comments.ts";
import type { Tracker } from "../scripts/lib/tracker/port.ts";
import { gitCleanEnv, linearApiStub, SCRIPTS } from "./scripts-harness.ts";

const OP = "query TrackerComments";
const comments = (nodes: string, pageInfo = '{"hasNextPage":false}') =>
  `{"data":{"issue":{"id":"uuid-1","comments":{"pageInfo":${pageInfo},"nodes":${nodes}}}}}`;

const MEMBER =
  '{"id":"u","name":"maintainer","guest":false,"teams":{"nodes":[{"key":"ENG"}]}}';

describe("list_comments.ts --verified", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  const run = (
    args: string[],
    payload: string,
    more: Array<{ variables: string; payload: string }> = [],
  ) => {
    const bin = mkdtempSync(join(tmpdir(), "do-item-verified-comments-"));
    dirs.push(bin);
    writeFakeProgram(
      join(bin, "linear"),
      linearApiStub([
        {
          operation: OP,
          variables: '{"id":"ENG-1","team":"ENG","after":null}',
          payload,
        },
        ...more.map((m) => ({ operation: OP, ...m })),
      ]),
    );
    return spawnSync(
      process.execPath,
      [join(SCRIPTS, "list_comments.ts"), ...args],
      {
        encoding: "utf8",
        env: {
          ...gitCleanEnv(),
          PATH: `${bin}${delimiter}${process.env.PATH}`,
        },
      },
    );
  };

  const page = (user: string, id = "c1", body = "hello") =>
    `{"id":"${id}","url":"https://tracker.example/${id}","body":"${body}","createdAt":"2026-09-01T00:00:00.000Z","editedAt":null,"user":${user}}`;

  it("prints the port's verified comment facts, oldest first, across pages", () => {
    const r = run(
      ["--verified", "ENG-1"],
      comments(
        `[${page('{"id":"g","name":"outsider","guest":true}', "c2", "second")}]`,
        '{"hasNextPage":true,"endCursor":"cur-1"}',
      ),
      [
        {
          variables: '{"id":"ENG-1","team":"ENG","after":"cur-1"}',
          payload: comments(`[${page(MEMBER, "c1", "first")}]`),
        },
      ],
    );
    expectSpawnExit(
      { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
      0,
    );
    expect(JSON.parse(r.stdout)).toEqual([
      {
        id: "c1",
        body: "first",
        createdAt: "2026-09-01T00:00:00.000Z",
        trusted: true,
        author: { id: "u", name: "maintainer" },
        url: "https://tracker.example/c1",
        editedAt: null,
      },
      {
        id: "c2",
        body: "second",
        createdAt: "2026-09-01T00:00:00.000Z",
        trusted: false,
        author: { id: "g", name: "outsider" },
        url: "https://tracker.example/c2",
        editedAt: null,
      },
    ]);
  });

  it("marks a comment whose author cannot be verified", () => {
    const r = run(["--verified", "ENG-1"], comments(`[${page('{"id":"x"}')}]`));
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject([
      { trusted: false, unverifiedAuthority: true },
    ]);
  });

  it("takes the flag after the key too", () => {
    const r = run(["ENG-1", "--verified"], comments("[]"));
    expect({ status: r.status, stdout: JSON.parse(r.stdout) }).toEqual({
      status: 0,
      stdout: [],
    });
  });

  it("keeps the default output without the flag", () => {
    const r = run(["ENG-1"], comments(`[${page(MEMBER)}]`));
    expect(JSON.parse(r.stdout)).toEqual([
      {
        body: "hello",
        createdAt: "2026-09-01T00:00:00.000Z",
        author: "maintainer",
        authorAssociation: "MEMBER",
        trustedAuthor: true,
      },
    ]);
  });

  it("never prints a partial list: an unreadable page exits 1 with no output", () => {
    const r = run(["--verified", "ENG-1"], comments('[{"id":"c","body":7}]'));
    expect({ status: r.status, stdout: r.stdout }).toEqual({
      status: 1,
      stdout: "",
    });
    expect(r.stderr).toContain("could not read the comments of ENG-1");
  });

  it("refuses a repeated page cursor with exit 1 and no output", () => {
    const loop = (id: string) =>
      comments(
        `[{"id":"${id}","body":"x"}]`,
        '{"hasNextPage":true,"endCursor":"cur-1"}',
      );
    const r = run(["--verified", "ENG-1"], loop("c1"), [
      {
        variables: '{"id":"ENG-1","team":"ENG","after":"cur-1"}',
        payload: loop("c2"),
      },
    ]);
    expect({ status: r.status, stdout: r.stdout }).toEqual({
      status: 1,
      stdout: "",
    });
  });

  it("is a usage error without a key", () => {
    const r = run(["--verified"], comments("[]"));
    expect({ status: r.status, stdout: r.stdout }).toEqual({
      status: 2,
      stdout: "",
    });
    expect(r.stderr).toContain("missing required argument");
  });
});

describe("listVerifiedComments", () => {
  const trackerOf = (issueComments: Tracker["issueComments"]) =>
    ({ issueComments }) as unknown as Tracker;

  it("returns the port's facts untouched", async () => {
    const facts = [
      {
        body: "x",
        createdAt: "2026-09-01T00:00:00.000Z",
        trusted: true,
        authorRepositoryWriter: true,
        ownReadBack: false,
      },
    ];
    expect(
      await listVerifiedComments(
        "ENG-1",
        trackerOf(async () => ({ uuid: "u", comments: facts })),
      ),
    ).toEqual(facts);
  });

  it("returns null, not a partial list, when the read fails", async () => {
    expect(
      await listVerifiedComments(
        "ENG-1",
        trackerOf(async () => {
          throw new Error("rate limited");
        }),
      ),
    ).toBeNull();
  });
});
