/**
 * Pure Optique command definition for `jig dispatch` and its subcommands.
 * Kept free of runtime handlers, SQLite, forge/tracker clients, and the
 * dashboard server so `jig --help`, `jig dispatch --help`, and shell
 * completion parse without loading the dispatcher's runtime modules.
 */
import { dateValue, pathValue } from "../shared/command-line.ts";
import { pickupConditionOptions } from "../shared/pickup-condition-options.ts";
import {
  argument,
  choice,
  command,
  constant,
  flag,
  type InferValue,
  map,
  message,
  multiple,
  object,
  option,
  optional,
  or,
  string,
  text,
  type ValueParser,
  withDefault,
} from "../shared/vendor/optique.mjs";
import {
  CAPACITY_DAYS,
  DEFAULT_PORT,
  OWED_PLAN_STATES,
  PROBE_COMMAND_SERVICES,
} from "./lib/command-constants.ts";
import {
  duration,
  LOCAL_LOOP_DEFAULT_MS,
  localInterval,
} from "../shared/machine-file/duration.ts";

/** A positive whole number: a pull request's, or a comment's id. */
const countValue = (metavar: "PR" | "ID"): ValueParser<"sync", number> => ({
  mode: "sync",
  metavar,
  placeholder: 1,
  parse: (input) =>
    /^[1-9][0-9]*$/.test(input) && Number.isSafeInteger(Number(input))
      ? { success: true, value: Number(input) }
      : {
          success: false,
          error: message`Expected a positive whole number, but got ${input}.`,
        },
  format: (value) => String(value),
});

/**
 * A duration (`90s`, `5m`, `1h`) in milliseconds. `install` requires whole
 * minutes of the interval that wins, so the lenient form takes any duration
 * and `winningIntervalArguments` feeds the strict one the winner alone.
 */
const intervalValue = (wholeMinutes: boolean): ValueParser<"sync", number> => ({
  mode: "sync",
  metavar: "DURATION",
  placeholder: 60_000,
  parse: (input) => {
    const ms = duration(input, "The interval");
    if (!ms.ok)
      return { success: false, error: [text(`${ms.failure.reason}.`)] };
    if (wholeMinutes && ms.value % 60_000 !== 0)
      return {
        success: false,
        error: [text(`The interval must be whole minutes, but got ${input}.`)],
      };
    return { success: true, value: ms.value };
  },
  format: (ms) => `${ms / 60_000}m`,
});

/** The local loop's interval (`30s`, `1m`) in milliseconds: whole seconds, minutes or hours, within the loop's bounds. */
const localIntervalValue: ValueParser<"sync", number> = {
  mode: "sync",
  metavar: "DURATION",
  placeholder: LOCAL_LOOP_DEFAULT_MS,
  parse: (input) => {
    const ms = localInterval(input, "The local loop's interval");
    return ms.ok
      ? { success: true, value: ms.value }
      : { success: false, error: [text(`${ms.failure.reason}.`)] };
  },
  format: (ms) => `${ms / 1000}s`,
};

/** A port between 1 and 65535. */
const portValue: ValueParser<"sync", number> = {
  mode: "sync",
  metavar: "PORT",
  placeholder: 1,
  parse: (input) =>
    /^[1-9][0-9]*$/.test(input) && Number(input) <= 65_535
      ? { success: true, value: Number(input) }
      : {
          success: false,
          error: message`Expected a port between 1 and 65535, but got ${input}.`,
        },
  format: (value) => String(value),
};

const dashboard = command(
  "dashboard",
  object({
    action: constant("dashboard"),
    install: option("--install"),
    uninstall: option("--uninstall"),
    confirm: option("--yes"),
    status: option("--status"),
    access: option("--access"),
    scheduled: option("--scheduled"),
    port: optional(
      option("--port", portValue, {
        description: message`The port to listen on. Without it, the port dashboard.listen names, else ${String(DEFAULT_PORT)}.`,
      }),
    ),
    snapshot: optional(
      option("--snapshot", pathValue, {
        description: message`Write the page's snapshot of the state database to this file and exit: the whole schema, and the rows of the tables the page and its opener read, for a dashboard that reads it in place.`,
      }),
    ),
  }),
  {
    brief: message`Serve one page over the outcome log, filtered by time, repository, stage, account and class.`,
    description: message`Listens on the machine file's dashboard.listen, an address in the private or loopback ranges, until stopped; prints its URL with the token a request needs. It reads the log when the page asks and writes nothing. --access prints the installed reader's URL, or the token-free address of a front named as dashboard.front with its QR code. --snapshot writes the page's snapshot of the state database for a dashboard that cannot reach it.`,
  },
);

export type DashboardArgs = InferValue<typeof dashboard>;

const probe = command(
  "probe",
  object({
    action: constant("probe"),
    jira: option("--jira", {
      description: message`Run only Jira's probe.`,
    }),
    service: optional(
      option("--service", choice(PROBE_COMMAND_SERVICES), {
        description: message`The service whose probe runs: the forge's (the default) or Linear's, each on its own timer.`,
      }),
    ),
    apply: option("--apply", {
      description: message`Wake the tick of each repository that changed, and keep what the probe saw for the next one. Without it, the probe only says what it would wake, and writes nothing.`,
    }),
    json: option("--json", {
      description: message`Print the probe's report as JSON.`,
    }),
  }),
  {
    brief: message`Read the forge, each Linear scope or Jira's scopes, once for what changed since the last probe, and wake those repositories' ticks.`,
    description: message`The forge's probe: one search over every repository the machine file dispatches, the pull requests updated since the last probe and every open one's checks. With --service linear, one request for each Linear scope the tick recorded: the latest issue and the latest comment updated since the last probe among the items it serves, and a change wakes every repository of the scope. With --apply, each repository where something changed has its tick woken, under the rule jig send's wakes follow; each probe's own timer runs it every minute by default. A dry run also shows Jira's changes on hosts with Jira scopes when no --service is named; pass --service forge to run only the forge probe, and --jira to run only Jira's probe, the command its own timer applies. A forge or a scope that does not read wakes nothing and exits 1.`,
  },
);

const local = command(
  "local",
  object({
    action: constant("local"),
    apply: option("--apply", {
      description: message`Write the local view to the state database and wake the tick of each repository where it saw what a tick would act on, printing nothing when it wakes nothing and the view with its wakes when it wakes a tick, unless --json asks for the view. With local_loop: false in the machine file it does nothing. Without it, the run only prints what it read and would wake.`,
    }),
    json: option("--json", {
      description: message`Print the local view as JSON.`,
    }),
  }),
  {
    brief: message`Read this host alone (its gauges, each recorded run's processes, the sessions) and wake the ticks that have something to act on.`,
    description: message`One run of the local loop, which its own timer runs every local_loop.interval: the gauges as the tick's load factor reads them, whether each recorded run's processes are alive, and each session's state, every value stamped with the time it was read. With --apply it writes that local view, which the dashboard shows beside the tick's line, and wakes a repository's tick for a run that is gone with no end recorded, a session that ended while its launch record is open, or a launch held for load that the gauges would now let start. It calls nothing outside the host and starts nothing itself.`,
  },
);

const wholeValue = (
  metavar: "DAYS" | "COUNT",
  min: number,
): ValueParser<"sync", number> => ({
  mode: "sync",
  metavar,
  placeholder: min,
  parse: (input) => {
    const value = Number(input);
    return /^[0-9]+$/.test(input) &&
      Number.isSafeInteger(value) &&
      value <= 100_000 &&
      value >= min
      ? { success: true, value }
      : {
          success: false,
          error: message`Expected a whole number of at least ${String(min)}, but got ${input}.`,
        };
  },
  format: (value) => String(value),
});

const sweeps = command(
  "sweeps",
  object({
    action: constant("sweeps"),
    days: optional(
      option("--days", wholeValue("DAYS", 1), {
        description: message`The days the count covers, ending now. Default: 7.`,
      }),
    ),
    threshold: optional(
      option("--threshold", wholeValue("COUNT", 0), {
        description: message`The most launches nothing woke over the days that still support the longer interval. Default: 7, one a day.`,
      }),
    ),
    json: option("--json", { description: message`Print the count as JSON.` }),
  }),
  {
    brief: message`Count the launches the sweep started that no wake, probe or local loop had brought, and the sweep interval that count supports.`,
    description: message`Reads this host's tick receipts and launch records over the last week: the ticks by what started them, the launches a sweep started, the ones among them that nothing had woken (no tick a wake, a probe or the local loop started read the repository after the change and before the sweep), and the interval that count supports: 15 minutes at or under the threshold, the default 5 above it, nothing while the receipts cover less than the week. It changes nothing; a person changes the machine file's interval.`,
  },
);

const daysValue: ValueParser<"sync", number> = {
  mode: "sync",
  metavar: "DAYS",
  placeholder: CAPACITY_DAYS,
  parse: (input) => {
    const value = Number(input);
    return /^[0-9]+$/.test(input) &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      value <= 366
      ? { success: true, value }
      : {
          success: false,
          error: message`Expected a whole number of days from 1 to 366, but got ${input}.`,
        };
  },
  format: (value) => String(value),
};

const capacity = command(
  "capacity",
  object({
    action: constant("capacity"),
    days: optional(
      option("--days", daysValue, {
        description: message`The days the report covers, ending now. Default: ${String(CAPACITY_DAYS)}.`,
      }),
    ),
    reviewDatabases: multiple(
      option("--ai-review-db", pathValue, {
        description: message`A reviewer's review-usage export (a SQLite file in Jig's jig-review-usage schema) to join as the ai-review stage; repeat it for more.`,
      }),
    ),
    json: option("--json", {
      description: message`Print the capacity-snapshot/v1 report as JSON.`,
    }),
  }),
  {
    brief: message`Report how this host's dispatch accounts, stages and models spent tokens and agent-hours over the last days.`,
    description: message`Reads this host's dispatch state, tick receipts, machine file, account walls and its accounts' session files, read-only and without any network call, and reports per account (launches, agent-hours a day, the share of ticks at the safety ceiling, walled or weighted 0, startup faults, the quota its program last recorded), per stage (tokens uncached, cache-written, cache-read, output and reasoning, cache hit and models), the launches each pickup brings downstream, how many launches ran at once, and waste findings.`,
  },
);

const reports = or(sweeps, capacity);
export type ReportArguments = InferValue<typeof reports>;

const tick = object({
  action: constant("tick"),
  apply: option("--apply", {
    description: message`Start what the machine file (~/.jig/dispatch.yaml) enables for each repository. Without it, the run only reports.`,
  }),
  repos: multiple(
    option("--repo", pathValue, {
      description: message`A repository to read; repeat it for more. Without it, the machine file's repositories, else the current checkout.`,
    }),
  ),
  followupSince: map(
    multiple(
      option("--followup-since", dateValue, {
        description: message`Start the window that merges owe follow-ups from at this date, for every repository. The last one given wins.`,
      }),
    ),
    (values) => values.at(-1),
  ),
  json: option("--json", {
    description: message`Print the receipt as JSON.`,
  }),
});

const installation = (wholeMinutes: boolean) =>
  command(
    "install",
    object({
      action: constant("install"),
      intervalMs: map(
        multiple(
          option("--interval", intervalValue(wholeMinutes), {
            description: message`How often the timer runs, in whole minutes (5m, 1h). Without it, the machine file's interval, else five minutes. The last one given wins.`,
          }),
        ),
        (values) => values.at(-1),
      ),
      localIntervalMs: map(
        multiple(
          option("--local-interval", localIntervalValue, {
            description: message`How often the local loop's timer runs, in whole seconds, minutes or hours (30s, 1m), from 10s to 1h. Without it, the machine file's local_loop.interval, else 30 seconds. Cron runs it at whole minutes. The last one given wins.`,
          }),
        ),
        (values) => values.at(-1),
      ),
      confirm: option("--yes", {
        description: message`Write the job the preview shows.`,
      }),
      uninstall: option("--uninstall", {
        description: message`Remove the job instead.`,
      }),
      env: multiple(
        option("--env", string({ metavar: "NAME" }), {
          description: message`On macOS, write this variable's value from this shell into the launchd jobs; a name only, never NAME=VALUE. Repeat for more. The preview names it and never shows its value.`,
        }),
      ),
    }),
    {
      brief: message`Install the timer that runs dispatch --apply.`,
      description: message`Previews the scheduler job that runs jig dispatch --apply every interval; --yes writes it. The same as jig install dispatch, or with --uninstall jig uninstall dispatch --machine, with --interval in place of the machine file's; kept for the command lines that use this form.`,
      hidden: true,
    },
  );

const receipts = command(
  "receipts",
  object({
    action: constant("receipts"),
    runId: optional(
      argument(string({ metavar: "RUN-ID" }), {
        description: message`Print the run with that id. Without it, list every run.`,
      }),
    ),
  }),
  {
    brief: message`List the receipts of earlier runs, or print one.`,
    description: message`The same as jig receipts dispatch; kept for the command lines that use this form.`,
    hidden: true,
  },
);

const result = command(
  "result",
  object({
    action: constant("result"),
    record: argument(string({ metavar: "RECORD" }), {
      description: message`The launch record the session was started under.`,
    }),
    token: argument(string({ metavar: "TOKEN" }), {
      description: message`The record's token, named in the session's prompt.`,
    }),
    outcome: argument(string({ metavar: "done|failed|waits" }), {
      description: message`How the session ended; waits is a pickup or a follow-up a rate limit stopped, a follow-up whose arm is still pending, or a claimed pickup whose push the host's test lock held past its wait.`,
    }),
    pr: optional(
      option("--pr", countValue("PR"), {
        description: message`The pull request a completed pickup opened; its next owner is the drive station.`,
      }),
    ),
    none: optional(
      option("--none", string({ metavar: "REASON" }), {
        description: message`Why a completed pickup needs no pull request. Mutually exclusive with --pr.`,
      }),
    ),
    refused: multiple(
      option("--refused", string({ metavar: "UPDATED-AT" }), {
        description: message`A failed pickup whose claim the repository's start rules refused: the item's updatedAt the claim printed. Needs --reason. Repeat it with --key for each batch member refused.`,
      }),
    ),
    keys: multiple(
      option("--key", string({ metavar: "ITEM" }), {
        description: message`The batch member the --refused in the same place belongs to; only the members named are held. Without it, the one --refused holds the whole pickup.`,
      }),
    ),
    reasons: multiple(
      option("--reason", string({ metavar: "REASON" }), {
        description: message`The reason the refused claim printed: once, or once per --key. With waits: what it waits for, rate-limit (the default), pending, a follow-up's arm still pending, or test-lock, a claimed pickup whose push the pre-push hook refused only because its wait for the host's test lock ran out.`,
      }),
    ),
    until: optional(
      option("--until", string({ metavar: "TIME" }), {
        description: message`With waits: when the rate limit resets, or when to look at the pending arm again (ISO 8601, at most a day ahead); the item or the follow-up starts again after it. Optional with --reason test-lock, whose relaunch waits for the host's validation capacity.`,
      }),
    ),
    ...pickupConditionOptions({
      merged: message`With waits: resume the single-item pickup after the pull request merges.`,
      closed: message`With waits: resume the single-item pickup after the tracker item closes.`,
    }),
    arm: optional(
      option("--arm", string({ metavar: "NAME" }), {
        description: message`With waits --reason pending: the arm still pending and what it waits for, in one line, which a person is told if it stays pending past dispatch.followup_within.`,
      }),
    ),
    decision: optional(
      option("--decision", string({ metavar: "FILE" }), {
        description: message`With failed: the framed decision the pass stopped on, a parked-decision/v1 record as JSON in FILE, or - for standard input; checked as a park's is.`,
      }),
    ),
  }),
  { brief: message`Record how a dispatched interactive session ended.` },
);

const report = command(
  "report",
  object({
    action: constant("report"),
    record: argument(string({ metavar: "RECORD" }), {
      description: message`The launch record the pass was started under.`,
    }),
    token: argument(string({ metavar: "TOKEN" }), {
      description: message`The record's token, named in the pass's prompt.`,
    }),
    file: argument(string({ metavar: "FILE" }), {
      description: message`The closing report, a closing-report/v1 record as JSON, or - for standard input.`,
    }),
  }),
  {
    brief: message`Record a dispatched pass's closing report: what it concluded and what comes next.`,
    description: message`Redacts and checks the report, then keeps it on the launch record and its outcome row. May run more than once, before or after jig dispatch result; the last report that passes the check stands, and none touches a recorded result. A refused report names what is wrong and records nothing.`,
  },
);

const releaseOwed = command(
  "release-owed",
  object({
    action: constant("release-owed"),
    record: argument(string({ metavar: "RECORD" })),
    token: argument(string({ metavar: "TOKEN" })),
    tag: argument(string({ metavar: "TAG" })),
    item: optional(argument(string({ metavar: "ITEM" }))),
    state: optional(
      option("--state", choice(OWED_PLAN_STATES), {
        description: message`The version's state in the tag plan, which tells the release decision whether a re-run of the failed gates is left to try.`,
      }),
    ),
  }),
  {
    brief: message`Reserve a release's tracker filing or record its item.`,
  },
);

const marker = command(
  "marker",
  object({
    action: constant("marker"),
    verb: argument(choice(["claim", "check", "done", "failed"] as const), {
      description: message`claim posts a manual run's marker; check stops a run an earlier marker holds; done marks a manual run's marker done; failed labels a manual run's follow-up failed, leaving its marker.`,
    }),
    pr: argument(countValue("PR"), {
      description: message`The merged pull request.`,
    }),
    comment: optional(
      option("--comment", countValue("ID"), {
        description: message`The marker's comment id, as claim printed it or the session's prompt names it (check, done and failed).`,
      }),
    ),
    repo: optional(
      option("--repo", string({ metavar: "OWNER/NAME" }), {
        description: message`The repository. Without it, the current checkout's.`,
      }),
    ),
  }),
  {
    brief: message`Claim a merged pull request's follow-up, check the claim, mark it done, or label it failed.`,
  },
);

const labels = command(
  "labels",
  object({
    action: constant("labels"),
    repos: multiple(
      option("--repo", pathValue, {
        description: message`A checkout of the repository whose labels to check. Without it, the current checkout's. Repeat for several.`,
      }),
    ),
    confirm: option("--yes", {
      description: message`Create or update the labels the preview lists.`,
    }),
  }),
  {
    brief: message`Create the pull request state labels a repository turns on, or update their descriptions.`,
    description: message`For a repository whose dispatch.labels (read from its default branch) is on, lists the state and command labels it lacks, with its manual-operations label and automation, and those whose description an earlier release wrote; --yes creates or updates them (the description only, never the color) and lists, with the command that does each, those the signed-in account may not create or edit. Installs no job: drives and follow-ups write the labels without the dispatcher.`,
  },
);

const check = command(
  "check",
  object({
    action: constant("check"),
    repo: optional(
      option("--repo", pathValue, {
        description: message`The checkout whose configuration to check. Without it, the current one.`,
      }),
    ),
  }),
  {
    brief: message`Check the configuration a tick reads from a repository, for its CI.`,
    description: message`Reads the checkout's .config/jig.yaml with the tick's own readers: its dispatch section, the tracker it names with the issue facets, and the change-area catalog drive.change_areas_catalog names. Prints each reading the tick would refuse with the tick's message and exits 1; exits 0 when the tick reads it whole. The tick resolves the label taxonomy from the host's checkout, which is current only once the host has updated, so a taxonomy change must reach the dispatch hosts too. Refuses a path that is not a git checkout. Reads files only: nothing is sent to the tracker or the forge.`,
  },
);

const log = command(
  "log",
  object({
    action: constant("log"),
    since: optional(
      option("--since", dateValue, {
        description: message`Leave out the rows timed before this date.`,
      }),
    ),
    jsonl: option("--jsonl", {
      description: message`Print each row as the JSON line the month files hold.`,
    }),
    acceptance: option("--acceptance", {
      description: message`Report, per repository and decision class, how many parks were answered, how many with the recommended option and no note, and the median wait, instead of the rows.`,
    }),
  }),
  {
    brief: message`Print the outcome log as text, in the order the rows were written.`,
    description: message`Reads the state database and prints one line a row; --jsonl prints the rows as the log-<year>-<month>.jsonl files hold them. --acceptance prints one line per repository and decision class (or one JSON line with --jsonl) over the parked decisions the log counted; it acts on nothing.`,
  },
);

const line = command(
  "line",
  object({
    action: constant("line"),
    json: flag("--json", {
      description: message`Print the line as JSON, the one form it has.`,
    }),
  }),
  {
    brief: message`Print the newest tick's line as JSON, as the dashboard's GET /state answers.`,
    description: message`Reads the state database and prints one JSON document, the answer the dashboard's GET /state gives: {"ok":true,"value":{now, timeZone, plugin, schema, line}}, its line versioned by the line's own version field. It takes no lock and never creates the database; with no database or no line yet, line is null and it exits 0. A line that cannot be read exits 1 with one line on standard error.`,
  },
);

const clear = command(
  "clear",
  object({
    action: constant("clear"),
    record: argument(string({ metavar: "RECORD" }), {
      description: message`The launch record to remove.`,
    }),
  }),
  {
    brief: message`Remove a launch record only a person can settle.`,
    description: message`Removes a launch record that is unknown, pending or unreadable, which holds its stage and its account's slot until it is cleared; refuses one whose session is running. It then settles this host's own shared claim of the launch on the forge (a drive's launch claim, a follow-up's marker): withdrawn for a launch that never started, ended as died otherwise. Exit 4: the record is cleared, but a claim is not confirmed settled; this host's next --apply tick that reads the pull request ends an open one that reads and names this host, and any other is a person's to settle. A drive that never started always stays as a cancelled record, which the tick prunes.`,
  },
);

const attach = command(
  "attach",
  object({
    action: constant("attach"),
    record: argument(string({ metavar: "RECORD" }), {
      description: message`The launch record of the process run.`,
    }),
    takeOver: option("--take-over", {
      description: message`Hold the run's target in your name, stop the run, record its end as yours and print the command that resumes its session.`,
    }),
  }),
  {
    brief: message`Watch a process run's output until it ends, or take the run over.`,
    description: message`Prints the run's worktree, account, stage and how long it has run, then follows its output until it ends; interrupting detaches and leaves the run going. --take-over holds the run's target as jig send hold does, stops the run, records its end by: person, and prints the command that resumes the session; running it again after an interruption finishes the take-over. Process runtime only.`,
  },
);

/**
 * `jig dispatch`: one tick by default, with its named commands. `install` and
 * `receipts` preserve their lifecycle-verb behavior, hidden from help.
 */
const dispatch = (wholeMinutes: boolean) =>
  command(
    "dispatch",
    withDefault(
      or(
        installation(wholeMinutes),
        receipts,
        result,
        report,
        releaseOwed,
        marker,
        labels,
        check,
        dashboard,
        log,
        line,
        clear,
        attach,
        or(or(probe, local), reports),
        tick,
      ),
      {
        action: "tick",
        apply: false,
        repos: [],
        followupSince: undefined,
        json: false,
      } as const,
    ),
    {
      brief: message`Say which stages of the delivery loop should be running, and start them.`,
      description: message`Reads the tracker, the pull requests' drive ledgers, the running sessions and this machine's launch records for each repository, and prints every action it would take, with the record that wants it and the evidence. Each run writes a receipt.`,
    },
  );

export const dispatchCommand = dispatch(false);

let cachedStrictDispatchCommand: ReturnType<typeof dispatch> | undefined;

/** The same command with `install --interval` held to whole minutes, constructed lazily on first use. */
export function strictDispatchCommand(): ReturnType<typeof dispatch> {
  cachedStrictDispatchCommand ??= dispatch(true);
  return cachedStrictDispatchCommand;
}

export type DispatchArguments = InferValue<typeof dispatchCommand>;

/**
 * `argv` with every `--interval` but the last removed: the one that wins,
 * which `strictDispatchCommand` then validates alone.
 */
function winningIntervalArguments(argv: readonly string[]): string[] {
  const starts: number[] = [];
  argv.forEach((arg, i) => {
    if (arg === "--interval" || arg.startsWith("--interval=")) starts.push(i);
  });
  const drop = new Set<number>();
  for (const i of starts.slice(0, -1)) {
    drop.add(i);
    if (argv[i] === "--interval") drop.add(i + 1);
  }
  return argv.filter((_, i) => !drop.has(i));
}

/** The command line to parse again strictly when `dispatch install --interval` is not whole minutes. */
export function strictDispatchArguments(
  args: DispatchArguments,
  argv: readonly string[],
): string[] | null {
  return args.action === "install" &&
    args.intervalMs !== undefined &&
    args.intervalMs % 60_000 !== 0
    ? winningIntervalArguments(argv)
    : null;
}
