// Scope: that the Hub and its hosts read the records of the earlier dispatcher
// line as that line writes them. The records come from its own writers.
import { expect, test } from "bun:test";
import { LEDGER_BEAT_SECONDS } from "../../plugin/shared/liveness.ts";
import {
  type AuthoredComment,
  claimsFollowup,
  type EarlierLine,
  earlierLineOf,
  isDriven,
  vouchedComments,
} from "../../packages/protocol/src/earlier-line.ts";
import { takenBy } from "../../packages/dispatcher/src/publisher/followup.ts";
import { githubForge } from "../../packages/dispatcher/src/publisher/forge.ts";
import {
  GitHubRateLimited,
  PublicationProblem,
  Unanswered,
} from "../../packages/dispatcher/src/publisher/problem.ts";
import { FOLLOWUP_CLAIM } from "../../packages/harness/src/shared/records/followup-claims.ts";
import {
  claimRule,
  renderClaim,
} from "../../packages/harness/src/skills/drive-pr/lib/state/ledger-claims.ts";
import {
  ledgerFromState,
  renderLedger,
} from "../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { freshState } from "../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { beatWindowMs } from "../../packages/harness/src/skills/drive-pr/lib/ledger-window.ts";

const AT = "2026-12-21T10:00:00.000Z";
const START = Temporal.Instant.from(AT).epochMilliseconds;
const read = (...bodies: string[]): EarlierLine =>
  earlierLineOf(bodies.map((body) => ({ body, createdAt: AT, vouched: true })));

function ledger(state: "running" | "stopped", beatSeconds?: number) {
  const rendered = renderLedger(
    ledgerFromState(freshState(7), {
      generation: 2,
      driver: {
        actor: "tree",
        clone: "clone",
        heartbeat: AT,
        state,
        ...(beatSeconds === undefined ? {} : { beatSeconds }),
      },
      narrative: ["A text with --> and <!-- in it."],
      claims: [],
    }),
  );
  if (!("body" in rendered)) throw new Error("the ledger did not render");
  return rendered.body;
}

const claim = (beatSeconds?: number) =>
  renderClaim({
    actor: "tree",
    clone: "clone",
    generation: 2,
    at: AT,
    ...(beatSeconds === undefined ? {} : { beatSeconds }),
  });

test("a drive counts for exactly as long as that line counts it", () => {
  for (const beat of [undefined, 1, LEDGER_BEAT_SECONDS, 600, 100_000]) {
    const until = START + beatWindowMs(beat);
    expect(read(ledger("running", beat))).toEqual({ drivenUntilMs: until });
    expect(read(claim(beat))).toEqual({ drivenUntilMs: until });
    const { lapseMs } = claimRule();
    if (typeof lapseMs !== "function") throw new Error("a fixed window");
    const payload = beat === undefined ? {} : { beatSeconds: beat };
    expect(lapseMs({ id: 1, key: "takeover:2", createdAt: AT, payload })).toBe(
      until - START,
    );
    expect(isDriven(read(claim(beat)), until - 1)).toBe(true);
    expect(isDriven(read(claim(beat)), until)).toBe(false);
  }
});

test("a claim counts from the forge creation time, not the at in its body", () => {
  const oldBody = renderClaim({
    actor: "tree",
    clone: "clone",
    generation: 2,
    at: "2020-01-01T00:00:00.000Z",
  });
  expect(
    earlierLineOf([{ body: oldBody, createdAt: AT, vouched: true }]),
  ).toEqual({ drivenUntilMs: START + beatWindowMs(undefined) });

  const freshBody = renderClaim({
    actor: "tree",
    clone: "clone",
    generation: 2,
    at: "2099-01-01T00:00:00.000Z",
  });
  const oldForge = Temporal.Instant.from(
    "2020-01-01T00:00:00.000Z",
  ).epochMilliseconds;
  expect(
    earlierLineOf([
      { body: freshBody, createdAt: "2020-01-01T00:00:00.000Z", vouched: true },
    ]),
  ).toEqual({ drivenUntilMs: oldForge + beatWindowMs(undefined) });
});

test("a drive that ended does not count, and a damaged record does", () => {
  expect(read(ledger("stopped"))).toEqual({});
  expect(read(ledger("running").replace(AT, "soon"))).toEqual({
    drivenUntilMs: START + beatWindowMs(undefined),
  });
  const damaged = ledger("running").replaceAll(AT, "soon");
  expect(read(damaged)).toEqual({ unreadable: true });
  expect(isDriven(read(damaged), START * 2)).toBe(true);
});

test("a follow-up counts by the word of somebody who can write there", () => {
  const body = `${FOLLOWUP_CLAIM.opens}\nIt is taken.`;
  const by = (...vouched: boolean[]) =>
    earlierLineOf(
      vouched.map((one) => ({ body, createdAt: AT, vouched: one })),
    );
  expect(by(true)).toEqual({ followedUp: true });
  expect(by(false)).toEqual({ followupUnproven: true });
  expect(by(false, true)).toEqual({ followedUp: true });
  expect(read(`> ${body}`)).toEqual({});
});

const MARKED = `${FOLLOWUP_CLAIM.opens}\nIt is taken.`;
const by = (
  id: unknown,
  kind = "User",
  login: unknown = `login-${id}`,
  body = MARKED,
): AuthoredComment => ({ body, createdAt: AT, author: { kind, id, login } });
const answer = (permission: unknown, id: unknown) => ({
  permission,
  user: { type: "User", login: "any", id },
});

async function judge(
  comments: readonly AuthoredComment[],
  ask: (login: string) => unknown,
) {
  const asked: string[] = [];
  const { comments: judged, isUnread } = await vouchedComments(
    comments,
    claimsFollowup,
    async (login) => {
      asked.push(login);
      return ask(login);
    },
  );
  return { vouched: judged.map(({ vouched }) => vouched), isUnread, asked };
}

test.each([
  ["admin", answer("admin", 7), true, false],
  ["maintain", answer("maintain", 7), true, false],
  ["write, its number kept as text", answer("write", "7"), true, false],
  ["triage", answer("triage", 7), false, false],
  ["read", answer("read", 7), false, false],
  ["none", answer("none", 7), false, false],
  ["a word it does not know", answer("push", 7), false, true],
  ["no permission", answer(undefined, 7), false, true],
  ["another account under that login", answer("admin", 8), false, true],
  ["no user", { permission: "admin", user: null }, false, true],
  ["no answer", undefined, false, true],
])(
  "GitHub's answer decides who counts: %s",
  async (_label, said, vouched, isUnread) => {
    expect(await judge([by(7)], () => said)).toEqual({
      vouched: [vouched],
      isUnread,
      asked: ["login-7"],
    });
  },
);

test("nobody asks about an app, a deleted account or an ordinary comment", async () => {
  const comments = [
    by(1, "Bot"),
    { ...by(1), author: { kind: undefined, id: undefined, login: undefined } },
    by(2, "Organization"),
    by(3, "Mannequin"),
    by(4, "User", "login-4", "Thanks."),
  ];
  expect(await judge(comments, () => answer("admin", 4))).toEqual({
    vouched: [true, false, false, false, false],
    isUnread: false,
    asked: [],
  });
});

test("an account without a number never counts", async () => {
  const comment = {
    ...by(1),
    author: { kind: "User", id: undefined, login: "a" },
  };
  const said = { permission: "admin", user: {} };
  expect(await judge([comment], () => said)).toMatchObject({
    vouched: [false],
    isUnread: true,
  });
});

test("an author is asked for once, and a crowd of strangers for eight", async () => {
  const crowd = Array.from({ length: 30 }, (_, at) => by(at + 1));
  const said = await judge([...crowd, ...crowd], (login) =>
    answer("read", Number(login.slice(6))),
  );
  expect(said.asked).toEqual(
    crowd.slice(0, 8).map(({ author }) => String(author.login)),
  );
  expect(said).toMatchObject({ isUnread: false });
  expect(said.vouched).not.toContain(true);
});

/** A loopback GitHub that the host asks right before it writes. */
async function onHost(
  comments: readonly object[],
  permission: (login: string) => Response,
  run: (
    forge: ReturnType<typeof githubForge>,
    paths: string[],
  ) => Promise<void>,
) {
  const paths: string[] = [];
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname.slice("/repos/o/r".length);
      paths.push(path);
      const [, kind, login = ""] = path.split("/");
      return kind === "collaborators"
        ? permission(login)
        : Response.json(comments);
    },
  });
  await run(
    githubForge(`http://127.0.0.1:${server.port}`, "o/r", () => "x"),
    paths,
  );
}
const written = (id: number, author_association: string, type = "User") => ({
  body: MARKED,
  created_at: AT,
  author_association,
  user: { login: `login-${id}`, id, type },
});
const TAKEN = { prNumber: 7, takenOver: true } as Parameters<typeof takenBy>[1];
const PERMISSION = "/collaborators/login-1/permission";

test("the host asks the same question right before it writes", async () => {
  for (const [association, permission, made] of [
    ["NONE", "write", true],
    ["CONTRIBUTOR", "admin", true],
    ["MEMBER", "read", false],
    ["OWNER", "none", false],
  ] as const)
    await onHost(
      [written(1, association), written(1, association)],
      () => Response.json(answer(permission, 1)),
      async (forge, paths) => {
        const taken = takenBy(forge, TAKEN)();
        if (made) expect(await taken).toBe(true);
        else await expect(taken).rejects.toBeInstanceOf(PublicationProblem);
        expect(paths).toEqual(["/issues/7/comments", PERMISSION]);
      },
    );
});

test("the host writes nothing while the permission cannot be read", async () => {
  const limited = new Headers({ "retry-after": "60" });
  for (const [reply, problem] of [
    [() => new Response("{}", { status: 403 }), Unanswered],
    [() => new Response("{}", { status: 404 }), Unanswered],
    [() => new Response("{}", { status: 503 }), Unanswered],
    [() => Response.json(answer("admin", 2)), Unanswered],
    [
      () => new Response("{}", { status: 429, headers: limited }),
      GitHubRateLimited,
    ],
  ] as const)
    await onHost([written(1, "OWNER")], reply, async (forge) => {
      await expect(takenBy(forge, TAKEN)()).rejects.toBeInstanceOf(problem);
    });
  // Another author who is proven settles it.
  await onHost(
    [written(1, "OWNER"), written(2, "NONE")],
    (login) =>
      login === "login-1"
        ? new Response("{}", { status: 404 })
        : Response.json(answer("write", 2)),
    async (forge) => expect(await takenBy(forge, TAKEN)()).toBe(true),
  );
});

test("a request limit after a proven author does not undo the proof", async () => {
  const limited = () =>
    new Response("{}", { status: 429, headers: { "retry-after": "60" } });
  const both = [written(1, "NONE"), written(2, "OWNER"), written(3, "OWNER")];
  await onHost(
    both,
    (login) =>
      login === "login-1" ? Response.json(answer("write", 1)) : limited(),
    async (forge, paths) => {
      expect(await takenBy(forge, TAKEN)()).toBe(true);
      expect(paths).toHaveLength(3);
    },
  );
});

test("the host reads every kind of author and permission as the Hub does", async () => {
  for (const [permission, made] of [
    ["maintain", true],
    ["triage", false],
  ] as const)
    await onHost(
      [written(1, "NONE")],
      () => Response.json(answer(permission, 1)),
      async (forge) => {
        const line = await forge.earlierLine(7, true);
        expect(line).toEqual(
          made ? { followedUp: true } : { followupUnproven: true },
        );
      },
    );
  for (const [comment, line] of [
    [written(1, "NONE", "Bot"), { followedUp: true }],
    [written(1, "OWNER", "Organization"), { followupUnproven: true }],
    [written(1, "OWNER", "Mannequin"), { followupUnproven: true }],
    [{ ...written(1, "OWNER"), user: null }, { followupUnproven: true }],
  ] as const)
    await onHost(
      [comment],
      () => Response.json(answer("admin", 1)),
      async (forge, paths) => {
        expect(await forge.earlierLine(7, true)).toEqual(line);
        expect(paths).toEqual(["/issues/7/comments"]);
      },
    );
});

test("a look for a running drive asks for nobody's permission", async () => {
  await onHost(
    [written(1, "OWNER")],
    () => new Response("{}", { status: 503 }),
    async (forge, paths) => {
      await forge.earlierLine(7);
      expect(paths).toEqual(["/issues/7/comments"]);
    },
  );
});
