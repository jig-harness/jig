/**
 * `jig skill followup marker claim|check|done|failed <PR>`: how a follow-up command
 * honours the follow-up marker, the claim on the merged pull request that
 * stops two runs settling the same merge (`shared/records/shared.ts`, on the
 * forge through `shared-forge.ts`).
 *
 * Usage:
 *   jig skill followup marker claim <PR> [--repo owner/name]
 *   jig skill followup marker check <PR> --comment <id> [--repo owner/name]
 *   jig skill followup marker done <PR> --comment <id> [--repo owner/name]
 *   jig skill followup marker failed <PR> --comment <id> [--repo owner/name]
 *
 * - `claim` posts a person's run's marker and reads the markers back, again a
 *   few times while the listing does not show it yet: when an earlier
 *   trusted marker is there, it deletes its own and exits 3, and the run
 *   stops before it acts. It prints `{"pr": …, "comment": <id>}`.
 * - `check --comment <id>` reads the markers again before an act that
 *   writes outside the pull request: it exits 3 when a trusted marker
 *   earlier than `<id>` has appeared, and the run stops.
 * - `done --comment <id>` marks a person's run's marker done once its last
 *   act succeeded, and sets the pull request's `followed-up` state label. A
 *   marker a dispatcher posted is not marked here: the session it started
 *   records its result through `main`'s release `jig dispatch result` command
 *   its prompt names.
 * - `failed --comment <id>` says a person's run failed and a person acts: it
 *   sets the `followup-failed` state label and leaves the marker as it is, so
 *   the run's claim holds until a person marks it done or deletes it.
 *
 * The state labels are written only where `dispatch.labels` on the
 * repository's default branch turns them on. `done`'s label is best effort:
 * one that is not written is one line on stderr and the exit stays the
 * marker's. `failed`'s label is all it records, so one that is not written
 * exits 1, and labels that are off are said to record nothing.
 *
 * `--repo owner/name` names the repository; without it, the current
 * checkout's.
 *
 * Exit codes: 0 done; 1 the forge could not be read or written (for
 * `failed`, its label too); 2 usage, or a comment that is not a trusted
 * marker of this pull request; 3 an earlier marker holds the follow-up.
 */
import { parseArgs } from "node:util";
import { isSafeDigits } from "../../../../../plugin/shared/cli.ts";
import { failureText } from "../../../../../plugin/shared/failure-text.ts";
import { ok, type Outcome } from "../../../../../plugin/shared/outcome.ts";
import { localWriter } from "../../../../../plugin/shared/records/writer.ts";
import type {
  CheckAnswer,
  PullSharedTarget,
  SharedRecords,
} from "../../../../../plugin/shared/records/shared.ts";
import { forgeShared } from "../../../../../plugin/shared/records/shared-forge.ts";
import { repoTarget } from "../../../../../plugin/shared/drive/default-branch.ts";
import { resolveLogin } from "../../../../../plugin/shared/drive/forge-login.ts";
import {
  type FollowupLabel,
  labelFailed,
  labelFollowupEnd,
} from "./lib/marker-label.ts";

export type MarkerVerb = "claim" | "check" | "done" | "failed";

export interface MarkerArguments {
  verb: MarkerVerb;
  pr: number;
  comment: number | null;
  repo: string | null;
}

const EARLIER = 3;
const VERBS: readonly string[] = ["claim", "check", "done", "failed"];
const USAGE = [
  "usage: jig skill followup marker claim <PR> [--repo owner/name]",
  "       jig skill followup marker check|done|failed <PR> --comment <id> [--repo owner/name]",
];

async function slugOf(
  repo: string | null,
): Promise<Outcome<string, "unreadable">> {
  if (repo !== null) return ok(repo);
  const target = await repoTarget(process.cwd());
  return target.ok ? ok(target.value.slug) : target;
}

function stop(code: number, message: string): number {
  console.error(`followup marker: ${message}`);
  return code;
}

const earlier = (by: { id: number; login: string }, kept = "") =>
  stop(
    EARLIER,
    `an earlier marker (comment ${by.id} by ${by.login}) holds the follow-up; stop before acting${kept}`,
  );

async function claim(
  shared: SharedRecords,
  target: PullSharedTarget,
  login: string | null,
): Promise<number> {
  const { pr } = target;
  const answer = await shared.claim(target, {
    pr,
    writer: localWriter("forge", login),
  });
  if (!answer.ok)
    return stop(1, `the marker could not be posted: ${answer.failure.reason}`);
  const seen = answer.value;
  if (seen.kind === "holds") {
    console.log(JSON.stringify({ pr, comment: seen.id }));
    return 0;
  }
  const { id } = seen;
  if (seen.kind === "done")
    return stop(
      1,
      `the posted marker (comment ${id}) was marked done before the read-back finished; it is kept as the completion record, so do not act`,
    );
  const deleted = await shared.release(target, id);
  const kept = deleted.ok
    ? ""
    : `; its own marker (comment ${id}) could not be deleted (${deleted.failure.reason}): delete it by hand`;
  if (seen.kind === "unreadable")
    return stop(1, `the markers could not be read back: ${seen.reason}${kept}`);
  if (seen.kind === "missing")
    return stop(
      1,
      `the read-back does not list the posted marker (comment ${id}); retry${kept}`,
    );
  if (seen.kind === "altered")
    return stop(
      1,
      `the posted marker (comment ${id}) no longer reads as a person's run's marker${kept}`,
    );
  return earlier(seen.by, kept);
}

/**
 * Whether the marker `check`, `done` and `failed` were given may be acted
 * on: its run, or the exit code and message that stop the command.
 */
function ownStanding(
  { own, verdict, winner }: CheckAnswer,
  args: MarkerArguments & { comment: number },
):
  | { refused: { code: number; message: string } }
  | { run: "tick" | "manual"; ended: boolean } {
  if (own === null || !own.trusted)
    return {
      refused: {
        code: 2,
        message: `comment ${args.comment} is not a trusted follow-up marker of PR #${args.pr}`,
      },
    };
  if (!own.says.ok)
    return {
      refused: {
        code: 2,
        message: `comment ${args.comment} no longer reads as a follow-up marker: ${own.says.failure.reason}`,
      },
    };
  if (verdict === "lost-to" && winner !== null)
    return {
      refused: {
        code: EARLIER,
        message: `an earlier marker (comment ${winner.id} by ${winner.login}) holds the follow-up; stop before acting`,
      },
    };
  const { run, ended } = own.says.value;
  return { run, ended };
}

async function checkOrDone(
  shared: SharedRecords,
  target: PullSharedTarget,
  args: MarkerArguments & { comment: number },
): Promise<number> {
  const seen = await shared.check(target, args.comment);
  if (!seen.ok)
    return stop(1, `the markers could not be read: ${seen.failure.reason}`);
  const standing = ownStanding(seen.value, args);
  if ("refused" in standing)
    return stop(standing.refused.code, standing.refused.message);
  if (args.verb === "check") return 0;
  if (standing.run !== "manual")
    return stop(
      2,
      `comment ${args.comment} is a dispatcher's marker: on main's release its session records its result through the jig dispatch result command its prompt names`,
    );
  if (args.verb === "failed") return labelFailedRun(target);
  if (!standing.ended) {
    const ended = await shared.end(target, args.comment);
    if (!ended.ok)
      return stop(
        1,
        `the marker could not be marked done: ${ended.failure.reason}`,
      );
  }
  return labelDone(target);
}

/** Project the completion label. A repeat can repair the label once a refusal clears. */
async function labelDone(target: PullSharedTarget): Promise<number> {
  const label = await labelFollowupEnd({
    slug: target.repo,
    pr: target.pr,
    outcome: "done",
  });
  if (label.line !== null) console.error(`followup marker: ${label.line}`);
  return labelFailed(label)
    ? stop(
        1,
        "the marker is done; rerun marker done with the same comment to retry the label",
      )
    : 0;
}

/**
 * `failed`: the `followup-failed` label is the only record of a person's
 * failed run, so a label that is not written fails the command, and labels
 * that are off are said to record nothing.
 */
async function labelFailedRun(target: PullSharedTarget): Promise<number> {
  const label = await labelFollowupEnd({
    slug: target.repo,
    pr: target.pr,
    outcome: "failed",
  });
  return failedRunExit(target, label);
}

/** `failed`'s exit for what its label write did, each said on stderr: a defect with its stack, a refusal with what fixes it. */
export function failedRunExit(
  target: PullSharedTarget,
  label: FollowupLabel,
): number {
  if (label.write.outcome === "off")
    return stop(
      0,
      `dispatch.labels is off on the default branch, so nothing was recorded: the failed run is known only from its marker, which still claims the follow-up`,
    );
  if (label.write.outcome === "defect")
    return stop(1, label.line ?? "the followup-failed label hit a defect");
  if (!labelFailed(label)) {
    if (label.line !== null) console.error(`followup marker: ${label.line}`);
    return 0;
  }
  return stop(
    1,
    `PR #${target.pr}'s followup-failed label was not written (${"detail" in label.write ? label.write.detail : ""}), and nothing else records the failed run. Create the label if the repository lacks it, then run marker failed again, or add the label by hand`,
  );
}

async function markerMain(args: MarkerArguments): Promise<number> {
  let named: Outcome<string, "unreadable">;
  try {
    named = await slugOf(args.repo);
  } catch (error) {
    return stop(1, `the repository cannot be named: ${failureText(error)}`);
  }
  if (!named.ok)
    return stop(1, `the repository cannot be named: ${named.failure.reason}`);
  const login = await resolveLogin();
  const shared = forgeShared({ login });
  const target: PullSharedTarget = { repo: named.value, pr: args.pr };
  if (args.verb === "claim") return claim(shared, target, login);
  if (args.comment === null)
    return stop(2, `${args.verb} needs --comment <id>, the id claim printed`);
  return checkOrDone(shared, target, { ...args, comment: args.comment });
}

const parse = (argv: readonly string[]) =>
  parseArgs({
    args: [...argv],
    options: { comment: { type: "string" }, repo: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });

/** A positive safe integer the forge can receive exactly, or null when `text` is not one. */
function positiveId(text: string): number | null {
  if (!isSafeDigits(text)) return null;
  const value = Number(text);
  return value >= 1 ? value : null;
}

/** The command line as arguments, or why it is not one. */
export function parseMarkerArguments(
  argv: readonly string[],
): MarkerArguments | string {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    return failureText(error);
  }
  const [verb, pr, ...rest] = parsed.positionals;
  if (verb === undefined || !VERBS.includes(verb))
    return `the first argument is one of ${VERBS.join(", ")}`;
  const prNumber = pr === undefined ? null : positiveId(pr);
  if (prNumber === null || rest.length > 0)
    return `${verb} takes one pull request number`;
  const { comment, repo } = parsed.values;
  const commentId = comment === undefined ? null : positiveId(comment);
  if (comment !== undefined && commentId === null)
    return "give --comment the marker's comment id, a positive safe integer";
  if (repo !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(repo))
    return "give --repo as owner/name";
  return {
    verb: verb as MarkerVerb,
    pr: prNumber,
    comment: commentId,
    repo: repo ?? null,
  };
}

/** The command: its exit code. */
export async function main(argv: readonly string[]): Promise<number> {
  const args = parseMarkerArguments(argv);
  if (typeof args === "string") {
    console.error(`followup marker: ${args}`);
    for (const line of USAGE) console.error(line);
    return 2;
  }
  return markerMain(args);
}
