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
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { planFor } from "../scripts/lib/quota/index.ts";
import {
  isWallRecord,
  mayHoldWall,
  onProviderAccount,
  providerBlockOf,
} from "../scripts/lib/quota/provider.ts";
import { afterStartup, signInBlockOf } from "../scripts/lib/quota/sign-in.ts";
import { parseMs } from "../../../shared/time.ts";

const FIXTURES = resolve(
  import.meta.dir,
  "../../../shared/__tests__/fixtures/provider-answers",
);
const CLAUDE = resolve(import.meta.dir, "../scripts/lib/quota/claude.ts");
const SEEN = parseMs("2026-11-29T09:00:05.000Z");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function record(name: string): Record<string, unknown> {
  const lines = readFileSync(join(FIXTURES, name), "utf8").trim().split("\n");
  return JSON.parse(lines.at(-1) as string) as Record<string, unknown>;
}

/** What the Claude reader finds in `fixture`, run in a child with `env`. */
function detect(fixture: string, env: Record<string, string>): unknown {
  const root = mkdtempSync(join(tmpdir(), "quota-provider-"));
  roots.push(root);
  const project = join(root, "projects", "work-tree");
  mkdirSync(project, { recursive: true });
  const file = join(project, "0b6d8f2e-1c3a-4e5f-9a7b-2d4c6e8f0a1b.jsonl");
  copyFileSync(join(FIXTURES, fixture), file);
  const written = (SEEN + 1_000) / 1_000;
  utimesSync(file, written, written);
  const script = `
    import { claudeAdapter } from ${JSON.stringify(CLAUDE)};
    const block = claudeAdapter.detect({
      cwd: "/work/tree",
      since: Temporal.Instant.from("2026-11-29T09:00:00Z"),
      now: Temporal.Instant.from("2026-11-29T09:01:00Z"),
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
});

test("a provider's refused credential says whether it came before the pass's first model turn", () => {
  expect(
    detect("claude-code-transcript-sign-in.jsonl", PROVIDER),
  ).toMatchObject({ window: "unauthorized", atStartup: true });
  expect(
    detect("claude-code-transcript-sign-in-after-work.jsonl", PROVIDER),
  ).toMatchObject({ window: "unauthorized", atStartup: false });
});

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
});
