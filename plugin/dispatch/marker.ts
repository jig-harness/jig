/**
 * `jig dispatch marker claim|check|done|failed <PR>`: how a follow-up command
 * honours the follow-up marker, the follow-up stage's shared record
 * (`shared/records/shared.ts`, on the forge through `shared-forge.ts`),
 * whether a person ran it or the tick started it.
 *
 * - `claim` posts a manual run's marker and reads the markers back, again a
 *   few times while the listing does not show it yet: when an earlier
 *   trusted marker is there, it deletes its own and exits 3, and the run
 *   stops before it acts. It prints the marker's comment id.
 * - `check --comment <id>` reads the markers again before an act that
 *   writes outside the pull request: it exits 3 when a trusted marker
 *   earlier than `<id>` has appeared, and the run stops.
 * - `done --comment <id>` marks a manual run's marker done once its last
 *   act succeeded, and sets the pull request's `followed-up` state label.
 *   A marker the tick posted is not marked: its session records its result
 *   through `jig dispatch result`, and the wrapper writes it onto the marker
 *   and sets the label.
 * - `failed --comment <id>` says a manual run failed and a person acts: it
 *   sets the `followup-failed` state label and leaves the marker as it is,
 *   so the run's claim holds until a person marks it done or deletes it.
 *
 * The state labels are written only where `dispatch.labels` on the
 * repository's default branch turns them on. `done`'s label is best effort:
 * one that is not written is one line on stderr, the exit stays the
 * marker's, and a dispatcher's tick projects it from the done marker where
 * one runs. `failed`'s label is all it records, so one that is not written
 * exits 1, and labels that are off are said to record nothing.
 *
 * `--repo owner/name` names the repository; without it, the current
 * checkout's.
 *
 * Exit codes: 0 done; 1 the forge could not be read or written (for
 * `failed`, its label too); 2 usage, or
 * a comment that is not a trusted marker of this pull request; 3 an earlier
 * marker holds the follow-up.
 */
import type {
  CheckAnswer,
  PullSharedTarget,
  SharedRecords,
} from "../shared/records/shared.ts";
import { openConfiguredSharedRecordsWithLogin } from "./lib/shared-records-config.ts";
import { localWriter } from "../shared/records/writer.ts";
import { ok, type Outcome } from "../shared/outcome.ts";
import { resolveLogin } from "../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import {
  type FollowupLabel,
  labelFailed,
  labelFollowupEnd,
} from "./lib/followup-label.ts";
import { repoTarget } from "../skills/drive-pr/scripts/lib/default-branch.ts";
import { failureText } from "../shared/failure-text.ts";
import { currentIso } from "../shared/time.ts";

export interface MarkerArguments {
  verb: "claim" | "check" | "done" | "failed";
  pr: number;
  comment: number | null;
  repo: string | null;
}

const EARLIER = 3;

async function slugOf(
  repo: string | null,
): Promise<Outcome<string, "unreadable">> {
  if (repo !== null) return ok(repo);
  const target = await repoTarget(process.cwd());
  return target.ok ? ok(target.value.slug) : target;
}

function stop(code: number, message: string): number {
  console.error(`jig dispatch marker: ${message}`);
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
    stage: "followup",
    pr,
    run: "manual",
    action: "followup",
    record: null,
    host: null,
    owner: null,
    writer: localWriter(shared.medium, login),
  });
  if (!answer.ok)
    return stop(1, `the marker could not be posted: ${answer.failure.reason}`);
  const seen = answer.value;
  if (seen.kind === "holds") {
    console.log(JSON.stringify({ pr, comment: seen.id }));
    return 0;
  }
  if (seen.kind === "held") return earlier(seen.by);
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
      `the posted marker (comment ${id}) no longer reads as a manual run's marker${kept}`,
    );
  return earlier(seen.by, kept);
}

/**
 * Whether the marker `check` and `done` were given may be acted on: its run,
 * or the exit code and message that stop the command.
 */
function ownStanding(
  { own, verdict, winner }: CheckAnswer,
  args: MarkerArguments & { comment: number },
): { refused: { code: number; message: string } } | { run: "tick" | "manual" } {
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
  return { run: own.says.value.run };
}

async function checkOrDone(
  shared: SharedRecords,
  target: PullSharedTarget,
  args: MarkerArguments & { comment: number },
): Promise<number> {
  const seen = await shared.check(target, "followup", args.comment);
  if (!seen.ok)
    return stop(1, `the markers could not be read: ${seen.failure.reason}`);
  const standing = ownStanding(seen.value, args);
  if ("refused" in standing)
    return stop(standing.refused.code, standing.refused.message);
  if (args.verb === "check") return 0;
  if (standing.run !== "manual")
    return stop(
      2,
      `comment ${args.comment} is the tick's marker: its session records its result through jig dispatch result`,
    );
  if (args.verb === "failed") return labelFailedRun(target);
  const ended = await shared.end(target, "followup", args.comment, {
    state: "ended",
    at: currentIso(),
    exit: null,
    outcome: "done",
  });
  if (!ended.ok)
    return stop(
      1,
      `the marker could not be marked done: ${ended.failure.reason}`,
    );
  await label(target, "done");
  return 0;
}

/** The follow-up's end as the pull request's state label, best effort: the marker it marked done records the end, and a dispatcher's tick projects it. */
async function label(target: PullSharedTarget, outcome: "done"): Promise<void> {
  const { line } = await labelFollowupEnd({
    slug: target.repo,
    pr: target.pr,
    outcome,
  });
  if (line !== null) console.error(`jig dispatch marker: ${line}`);
}

/**
 * `failed`: the `followup-failed` label is the only record of a person's
 * failed run (the tick leaves a manual run's labels as they are while its
 * marker holds), so a label that is not written fails the command, and
 * labels that are off are said to record nothing.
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
    if (label.line !== null)
      console.error(`jig dispatch marker: ${label.line}`);
    return 0;
  }
  return stop(
    1,
    `PR #${target.pr}'s followup-failed label was not written (${"detail" in label.write ? label.write.detail : ""}), and nothing else records the failed run: no tick sets it for a run a person claimed. Create a missing label with jig dispatch labels --yes, then run marker failed again, or add the label by hand`,
  );
}

export async function markerMain(args: MarkerArguments): Promise<number> {
  let named: Outcome<string, "unreadable">;
  try {
    named = await slugOf(args.repo);
  } catch (error) {
    return stop(1, `the repository cannot be named: ${failureText(error)}`);
  }
  if (!named.ok)
    return stop(1, `the repository cannot be named: ${named.failure.reason}`);
  const slug = named.value;
  let login: string | null = null;
  const opened = await openConfiguredSharedRecordsWithLogin(async () => {
    login = await resolveLogin();
    return login;
  });
  if (!opened.ok)
    return stop(
      1,
      `the shared records could not be opened: ${opened.failure.reason}`,
    );
  const shared = opened.value;
  const target: PullSharedTarget = { repo: slug, pr: args.pr };
  if (args.verb === "claim") return claim(shared, target, login);
  if (args.comment === null)
    return stop(2, `${args.verb} needs --comment <id>, the id claim printed`);
  return checkOrDone(shared, target, { ...args, comment: args.comment });
}
