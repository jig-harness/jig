import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  freshState,
  isUsableState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import type { FixtureThread } from "./drive-pr-harness.ts";
import { stateText } from "./state-rows.ts";

export function createStatusReconcileFixtures() {
  /** A thread whose last trusted comment already answered it, unresolved. */
  function repliedThread(id: string, token: string): FixtureThread {
    return {
      id,
      path: "a.ts",
      bot: false,
      comments: [
        { author: "example-review[bot]", bot: true, body: "a finding" },
        {
          author: "agent",
          authorAssociation: "MEMBER",
          body: `${token} — settled in an earlier, interrupted pass`,
        },
      ],
    };
  }

  function resolvedIn(dir: string): string[] {
    const f = join(dir, "resolved-threads.jsonl");
    if (!existsSync(f)) return [];
    return readFileSync(f, "utf8")
      .split("\n")
      .filter((l) => l !== "");
  }

  /**
   * Both readers below FAIL on a non-zero exit rather than returning the
   * empty answer.
   *
   * `held-keys` returns `''` and `held` returns `[]` when `drive-state.ts`
   * writes nothing to stdout — and those are exactly the values three of the
   * assertions in this describe block treat as the passing result. A broken
   * `drive-state.ts held` would therefore have kept them green while proving
   * nothing about the sweep at all: the vacuous-pass shape.
   */
  function readUsableState(stateDir: string) {
    const raw = stateText(stateDir, "999");
    if (raw === null) return freshState(999);
    const parsed: unknown = JSON.parse(raw);
    if (!isUsableState(parsed, 999)) {
      throw new Error(
        'drive-state.ts state row is unusable; its empty result would otherwise read as "nothing held"',
      );
    }
    return parsed;
  }

  async function heldKeysIn(stateDir: string): Promise<string> {
    return readUsableState(stateDir)
      .held.map((h) => h.key)
      .join("\n");
  }

  /**
   * The held RECORDS, not just their keys. A key proves only that some hold
   * mentioning the thread exists — an ordinary claimable hold at the current
   * round satisfies that just as well as the unconfirmed one the sweep is
   * required to write, so a regression from the latter to the former is
   * invisible to a key-only assertion and would let a fix-dependent thread be
   * resolved with no push verification.
   */
  async function heldIn(
    stateDir: string,
  ): Promise<Array<Record<string, unknown>>> {
    return readUsableState(stateDir).held as unknown as Array<
      Record<string, unknown>
    >;
  }

  /**
   * Same shape as `repliedThread`, but STARTED by a human — the first comment
   * decides, which is what `list-unresolved-threads.ts --bots-only` filters
   * on. The reply is still a trusted MEMBER one, so the only thing separating
   * this from the bot fixtures is the authorship the social boundary turns on.
   */
  function humanRepliedThread(id: string, token: string): FixtureThread {
    return {
      id,
      path: "a.ts",
      bot: false,
      comments: [
        {
          author: "a-human-reviewer",
          authorAssociation: "MEMBER" as const,
          body: "a finding",
        },
        {
          author: "agent",
          authorAssociation: "MEMBER" as const,
          body: `${token} — settled in an earlier, interrupted pass`,
        },
      ],
    };
  }
  return {
    repliedThread,
    resolvedIn,
    heldKeysIn,
    heldIn,
    humanRepliedThread,
  };
}
