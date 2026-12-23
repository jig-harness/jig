/**
 * The quota reader on a provider account: a provider's refusal in the pass's
 * transcript is read as its class (`rate-limited`, `too-costly`,
 * `unauthorized`), never as an unknown wall; the same records on a
 * subscription account's pass read exactly as they always have. The reader
 * runs in a child given the variables it reads, so this process's
 * environment is never changed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { planFor } from "../../../packages/harness/src/skills/drive-pr/lib/quota/index.ts";
import {
  isWallRecord,
  mayHoldWall,
  onProviderAccount,
  providerBlockOf,
} from "../../../packages/harness/src/skills/drive-pr/lib/quota/provider.ts";
import {
  afterStartup,
  signInBlockOf,
  workLineOfThisPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/quota/sign-in.ts";
import { parseMs } from "../../../plugin/shared/time.ts";

const FIXTURES = resolve(
  import.meta.dir,
  "../../../plugin/shared/__tests__/fixtures/provider-answers",
);
const CLAUDE = resolve(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib/quota/claude.ts",
);
const QUOTA = resolve(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib/quota/index.ts",
);
const SEEN = parseMs("2026-11-29T09:00:05.000Z");
/** The session every fixture record carries, the id an exact resume binds to. */
const SESSION = "0b6d8f2e-1c3a-4e5f-9a7b-2d4c6e8f0a1b";

/** A model turn, optionally missing its timestamp as a torn record could. */
function workLine(timestamp?: string): string {
  return JSON.stringify({
    type: "assistant",
    cwd: "/work/tree",
    sessionId: SESSION,
    timestamp,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "A turn." }],
    },
  });
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function record(name: string): Record<string, unknown> {
  const lines = readFileSync(join(FIXTURES, name), "utf8").trim().split("\n");
  return JSON.parse(lines.at(-1) as string) as Record<string, unknown>;
}

/** What the Claude reader finds in a transcript this test writes, run in a child with `env`. */
function detectWritten(
  content: string,
  env: Record<string, string>,
  resume?: {
    since: string;
    priorContent: string;
    refreshUnavailable?: boolean;
  },
): unknown {
  const root = mkdtempSync(join(tmpdir(), "quota-provider-"));
  roots.push(root);
  const project = join(root, "projects", "work-tree");
  mkdirSync(project, { recursive: true });
  const file = join(project, "0b6d8f2e-1c3a-4e5f-9a7b-2d4c6e8f0a1b.jsonl");
  writeFileSync(file, resume?.priorContent ?? content);
  const written = (SEEN + 1_000) / 1_000;
  utimesSync(file, written, written);
  const script = `
    import { claudeAdapter } from ${JSON.stringify(CLAUDE)};
    import { snapshotQuotaSessions } from ${JSON.stringify(QUOTA)};
    import { appendFileSync, renameSync, utimesSync } from "node:fs";
    const snapshot = ${resume === undefined ? "null" : "snapshotQuotaSessions()"};
    let transcripts = snapshot?.transcripts;
    if (snapshot !== null) {
      const path = ${JSON.stringify(file)};
      appendFileSync(path, ${JSON.stringify(resume === undefined ? "" : content)});
      if (${resume?.refreshUnavailable === true}) {
        if (!snapshot.transcripts.has(path)) throw new Error("Missing initial append position");
        const unavailable = path + ".unavailable";
        renameSync(path, unavailable);
        transcripts = claudeAdapter.resampleSession(snapshot.transcripts, ${JSON.stringify(SESSION)});
        renameSync(unavailable, path);
      }
      utimesSync(path, ${written}, ${written});
    }
    const block = claudeAdapter.detect({
      cwd: "/work/tree",
      since: Temporal.Instant.from(${JSON.stringify(resume?.since ?? "2026-11-29T09:00:00Z")}),
      now: Temporal.Instant.from("2026-11-29T09:01:00Z"),
      ${
        resume === undefined
          ? ""
          : `correlation: { vendor: "claude", sessionId: ${JSON.stringify(SESSION)} },
             preexistingSessions: snapshot.files,
             preexistingTranscripts: transcripts,`
      }
    });
    console.log(JSON.stringify(block === null ? null : { ...block, resetAt: block.resetAt?.toString() ?? null, observedAt: block.observedAt.toString() }));
  `;
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (
      value !== undefined &&
      !key.startsWith("DRIVE_PR_") &&
      key !== "JIG_PROVIDER_IDENTITY"
    )
      base[key] = value;
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    env: {
      ...base,
      DRIVE_PR_CLAUDE_PROJECTS_DIR: join(root, "projects"),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout.toString());
}

/** What the Claude reader finds in `fixture`, run in a child with `env`. */
function detect(fixture: string, env: Record<string, string>): unknown {
  return detectWritten(readFileSync(join(FIXTURES, fixture), "utf8"), env);
}

const PROVIDER = { JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab" };

describe("on a provider account", () => {
  test("a recorded 429 is rate-limited at the reset it names, and the drive sleeps through it", () => {
    const block = detect("claude-code-transcript-429.jsonl", PROVIDER);
    expect(block).toMatchObject({
      vendor: "claude",
      window: "rate-limited",
      resetAt: "2026-11-29T09:02:05Z",
      evidence: "the provider answered 429 (rate-limited), try again in 2m0s",
    });
    const reread = providerBlockOf(
      record("claude-code-transcript-429.jsonl"),
      SEEN,
      "t",
      "claude",
      true,
    );
    expect(reread).not.toBeNull();
    if (reread === null) return;
    expect(
      planFor(reread, Temporal.Instant.fromEpochMilliseconds(SEEN + 1_000)),
    ).toMatchObject({
      action: "sleep",
    });
  });

  test("a recorded 402 is too-costly: the drive stops and its park carries the class", () => {
    const block = detect("claude-code-transcript-402.jsonl", PROVIDER);
    expect(block).toMatchObject({ window: "too-costly", resetAt: null });
    const reread = providerBlockOf(
      record("claude-code-transcript-402.jsonl"),
      SEEN,
      "t",
      "claude",
      true,
    );
    if (reread === null) throw new Error("no block");
    expect(
      planFor(reread, Temporal.Instant.fromEpochMilliseconds(SEEN)),
    ).toMatchObject({
      action: "stop",
      why: expect.stringContaining("too costly"),
    });
  });
});

describe("on a subscription account", () => {
  test("the same 429 record classifies as before: a wall whose window is unknown", () => {
    expect(detect("claude-code-transcript-429.jsonl", {})).toMatchObject({
      window: "unknown",
      resetAt: null,
    });
  });

  test("a 402 record is no wall at all", () => {
    expect(detect("claude-code-transcript-402.jsonl", {})).toBeNull();
  });

  test("a refused sign-in is the account's refusal: unauthorized, keeping only the recognised phrase", () => {
    const block = detect("claude-code-transcript-sign-in.jsonl", {});
    expect(block).toMatchObject({
      vendor: "claude",
      window: "unauthorized",
      resetAt: null,
      evidence: "the account's sign-in was refused (Failed to authenticate)",
    });
    expect(JSON.stringify(block)).not.toContain("OAuth session expired");
  });

  test("a refused sign-in after the pass's first model turn is no wall: the pass may have changed the tree", () => {
    expect(
      detect("claude-code-transcript-sign-in-after-work.jsonl", {}),
    ).toBeNull();
  });

  test("a refused sign-in the pass retried past is no wall: the startup reading is settled over the whole transcript", () => {
    // The refusal comes first, this pass's own model turn follows (the
    // retry that succeeded), and the pass then stops on an unrelated
    // error. The refusal selected while the scan still read the pass as
    // un-started is stale the moment its own turns appear: reporting it
    // would park the drive on a sign-in the account has evidently since
    // given and release a repair pass uncharged while the tree may have
    // changed.
    expect(
      detect("claude-code-transcript-sign-in-recovered.jsonl", {}),
    ).toBeNull();
  });

  test("a resumed session's earlier turns do not end this pass's startup", () => {
    // The transcript an explicit `--resume <id>` pass appends to carries
    // the earlier invocation's turns before this pass's spawn; a refusal
    // this pass met before its own first turn still parks, because those
    // turns are not this pass's work.
    expect(
      detectWritten(
        `${JSON.stringify(record("claude-code-transcript-sign-in-resumed.jsonl"))}\n`,
        {},
        {
          since: "2026-11-29T09:00:00Z",
          priorContent: `${workLine("2026-11-29T08:59:59Z")}\n`,
        },
      ),
    ).toMatchObject({ window: "unauthorized", atStartup: true });
  });

  test("a resumed session ignores a refusal recorded earlier in the spawn second", () => {
    const refusal = {
      ...record("claude-code-transcript-sign-in.jsonl"),
      timestamp: "2026-11-29T09:00:00.100Z",
    };
    expect(
      detectWritten(
        "",
        {},
        {
          since: "2026-11-29T09:00:00.500Z",
          priorContent: `${JSON.stringify(refusal)}\n`,
        },
      ),
    ).toBeNull();
  });

  test("a failed refresh cannot attribute an intervening refusal to the resumed pass", () => {
    const refusal = {
      ...record("claude-code-transcript-sign-in.jsonl"),
      timestamp: "2026-11-29T09:00:00.100Z",
    };
    expect(
      detectWritten(
        `${JSON.stringify(refusal)}\n`,
        {},
        {
          since: "2026-11-29T09:00:00.500Z",
          priorContent: "\n",
          refreshUnavailable: true,
        },
      ),
    ).toBeNull();
  });

  test("a refusal appended after a refresh but before the exact spawn time is ignored", () => {
    const refusal = {
      ...record("claude-code-transcript-sign-in.jsonl"),
      timestamp: "2026-11-29T09:00:00.100Z",
    };
    expect(
      detectWritten(
        `${JSON.stringify(refusal)}\n`,
        {},
        {
          since: "2026-11-29T09:00:00.500Z",
          priorContent: "\n",
        },
      ),
    ).toBeNull();
  });

  test("a resumed session's work earlier in the spawn second leaves startup open", () => {
    const refusal = {
      ...record("claude-code-transcript-sign-in.jsonl"),
      timestamp: "2026-11-29T09:00:00Z",
    };
    expect(
      detectWritten(
        `${JSON.stringify(refusal)}\n`,
        {},
        {
          since: "2026-11-29T09:00:00.500Z",
          priorContent: `${workLine("2026-11-29T09:00:00Z")}\n`,
        },
      ),
    ).toMatchObject({ window: "unauthorized", atStartup: true });
  });

  test("a model turn appended by the resumed pass in the same second ends startup", () => {
    const refusal = JSON.stringify(
      record("claude-code-transcript-sign-in.jsonl"),
    );
    expect(
      detectWritten(
        `${workLine("2026-11-29T09:00:00Z")}\n${refusal}\n`,
        {},
        {
          since: "2026-11-29T09:00:00.500Z",
          priorContent: `${workLine("2026-11-29T08:59:59Z")}\n`,
        },
      ),
    ).toBeNull();
  });

  test("a transcript whose beginning the bounded tail omitted reads as after the startup", () => {
    // A transcript larger than the tail cap shows only its end: the work
    // turn at its beginning is invisible, so absence of earlier work is
    // not established and a later refusal is an ordinary failed pass, not
    // a startup park that releases the repair uncharged.
    const work = JSON.stringify({
      type: "assistant",
      cwd: "/work/tree",
      sessionId: SESSION,
      timestamp: "2026-11-29T09:00:01.000Z",
      message: {
        id: "msg_1",
        role: "assistant",
        content: [{ type: "text", text: "Work before the refusal." }],
      },
    });
    const filler = JSON.stringify({
      type: "user",
      cwd: "/work/tree",
      sessionId: SESSION,
      timestamp: "2026-11-29T09:00:02.000Z",
      message: { role: "user", content: "x".repeat(9 * 1024 * 1024) },
    });
    const refusal = readFileSync(
      join(FIXTURES, "claude-code-transcript-sign-in.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .at(-1);
    expect(detectWritten(`${work}\n${filler}\n${refusal}\n`, {})).toBeNull();
  });

  test("a work line whose timestamp cannot be read counts as work, never as the startup", () => {
    expect(workLineOfThisPass(workLine(), 0)).toBe(true);
    expect(workLineOfThisPass(workLine(), Number.MAX_SAFE_INTEGER)).toBe(true);
  });
});

test("a provider's refused credential parks only before the pass's first model turn", () => {
  expect(
    detect("claude-code-transcript-sign-in.jsonl", PROVIDER),
  ).toMatchObject({ window: "unauthorized", atStartup: true });
  // After the first model turn the pass may have changed the tree, so the
  // refusal is an ordinary failed pass whose stop settles what it left —
  // no block at all, exactly as a subscription account's later refusal
  // reads, not a block the review path would still park on.
  expect(
    detect("claude-code-transcript-sign-in-after-work.jsonl", PROVIDER),
  ).toBeNull();
  // The same holds for a credential refused before the first turn and
  // then retried past: this pass's own turn after the refusal settles the
  // startup reading, and the unrelated error that stopped the pass is no
  // provider refusal to report in its place.
  expect(
    detect("claude-code-transcript-sign-in-recovered.jsonl", PROVIDER),
  ).toBeNull();
});

test.each([
  { env: {}, window: "unknown" },
  { env: PROVIDER, window: "rate-limited" },
])(
  "a recovered sign-in leaves an earlier $window usage wall",
  ({ env, window }) => {
    const usageWall = {
      ...record("claude-code-transcript-429.jsonl"),
      timestamp: "2026-11-29T09:00:02Z",
    };
    const recovered = readFileSync(
      join(FIXTURES, "claude-code-transcript-sign-in-recovered.jsonl"),
      "utf8",
    );
    expect(
      detectWritten(`${JSON.stringify(usageWall)}\n${recovered}`, env),
    ).toMatchObject({
      window,
      observedAt: "2026-11-29T09:00:02Z",
    });
  },
);

describe("a refused sign-in", () => {
  const signIn = record("claude-code-transcript-sign-in.jsonl");

  test("is a wall record on any account, and never slept through", () => {
    expect(isWallRecord(signIn, false)).toBe(true);
    expect(isWallRecord(signIn, true)).toBe(true);
    const block = signInBlockOf(signIn, SEEN, "t", "claude");
    if (block === null) throw new Error("no block");
    expect(
      planFor(block, Temporal.Instant.fromEpochMilliseconds(SEEN)),
    ).toMatchObject({ action: "stop" });
  });

  test("is read from the error code when the text names no phrase", () => {
    const coded = {
      ...signIn,
      message: { content: [{ type: "text", text: "Something went wrong." }] },
    };
    expect(signInBlockOf(coded, SEEN, "t", "claude")).toMatchObject({
      evidence: "the account's sign-in was refused (authentication_failed)",
    });
  });

  test("is never at the pass's startup in a subagent's transcript", () => {
    expect(afterStartup(join("p", "s", "subagents", "agent-1.jsonl"))).toBe(
      true,
    );
    expect(afterStartup(join("p", "s.jsonl"))).toBe(false);
  });

  test("is no API error record's unless the record says it is one", () => {
    const { isApiErrorMessage: _dropped, ...plain } = signIn;
    expect(isWallRecord(plain, false)).toBe(false);
    expect(signInBlockOf(plain, SEEN, "t", "claude")).toBeNull();
  });
});

test("the provider reading is off unless the dispatcher declared a provider account", () => {
  expect(onProviderAccount({})).toBe(false);
  expect(onProviderAccount(PROVIDER)).toBe(true);
  const refusal = record("claude-code-transcript-402.jsonl");
  expect(isWallRecord(refusal, false)).toBe(false);
  expect(isWallRecord(refusal, true)).toBe(true);
  expect(providerBlockOf(refusal, SEEN, "t", "claude", false)).toBeNull();
  // Any API error may be a refused sign-in, so the cheap test passes it on every account.
  expect(mayHoldWall('{"isApiErrorMessage":true}')).toBe(true);
  expect(mayHoldWall('{"type":"assistant"}')).toBe(false);
  const unauthorized = { ...refusal, apiErrorStatus: 401 };
  expect(
    providerBlockOf(unauthorized, SEEN, "t", "claude", true),
  ).toMatchObject({
    window: "unauthorized",
  });
  // A usage refusal stays a wall after the pass's first model turn; a
  // refused credential does not, on either reading of the same record.
  expect(
    providerBlockOf(unauthorized, SEEN, "t", "claude", true, false),
  ).toBeNull();
  expect(isWallRecord(unauthorized, true, false)).toBe(false);
  expect(isWallRecord(unauthorized, true)).toBe(true);
  expect(
    providerBlockOf(refusal, SEEN, "t", "claude", true, false),
  ).not.toBeNull();
  expect(isWallRecord(refusal, true, false)).toBe(true);
});
