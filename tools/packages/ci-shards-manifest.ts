/**
 * Measured CI shard manifest for the `packages` job in `.github/workflows/gates.yml`.
 *
 * Shards are balanced from the ten green `main` runs of 2026-12-27 so that
 * each PostgreSQL job, which runs its two halves at once, takes about 5
 * minutes including setup:
 * - `boundary`: package boundary checks with Turborepo cache (no PostgreSQL)
 * - `first-run`: `tools/packages/first-run.test.ts`
 * - `repair-rounds`: `tools/packages/repair-rounds.test.ts`
 * - `repair-base`: `tools/packages/repair-base.test.ts` and the owners' first run
 *   (~560s of tests)
 * - `after-merge`: `tools/packages/after-merge.test.ts` and the PostgreSQL
 *   store's cases (~612s of tests)
 * - `program`: the remaining walkthroughs and retry cases (~633s of tests),
 *   and every other PostgreSQL test file that no shard names
 * - `hub-postgres`: the Hub's database in PostgreSQL. It holds every
 *   `hub-postgres-*` and `postgres-*` file that no shard names, the recovery
 *   checkpoint tests, and the walkthroughs of an outage of one of two hosts and
 *   of a follow-up that keeps its result (~727s)
 * - `hub-storage`: the last part of the storage tests' second run, and the
 *   walkthroughs of a host's refusal and of a pause (~180s)
 *
 * The storage tests' second run (`hub-postgres-storage-<number>`) keeps three
 * cores busy, so no shard has two parts of it, and `repair-rounds`, the longest
 * one, has none.
 */
export type PhaseKind = "walkthrough" | "retry" | "checkpoint";

export interface ShardPhase {
  readonly kind: PhaseKind;
  readonly files: readonly string[];
  /** Per-file required passing test names (non-empty for walkthrough/checkpoint). */
  readonly requiredCases?: Readonly<Record<string, readonly string[]>>;
}

export interface PackageShard {
  readonly name: string;
  readonly postgres: boolean;
  readonly phases: readonly ShardPhase[];
}

export const MAX_SHARD_TIMEOUT_MINUTES = 15;

export const PACKAGE_SHARDS: readonly PackageShard[] = [
  {
    name: "boundary",
    postgres: false,
    phases: [],
  },
  {
    name: "first-run",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        files: [
          "tools/packages/first-run.test.ts",
          "tools/packages/hub-postgres-storage-1.test.ts",
        ],
        requiredCases: {
          "tools/packages/first-run.test.ts": [
            "take an issue from dispatch to one draft pull request, and then the next issue",
            "do nothing twice when the Hub, the dispatcher or the harness is killed",
            "a result that waits for approval outlives a restart of the dispatcher",
            "outlive every token while a timer renews them, and wait when none does",
            "claim and publish from the configured base after it changes",
          ],
          "tools/packages/hub-postgres-storage-1.test.ts": [
            "every storage test of part 1 passes on PostgreSQL",
          ],
        },
      },
    ],
  },
  {
    name: "repair-rounds",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        files: ["tools/packages/repair-rounds.test.ts"],
        requiredCases: {
          "tools/packages/repair-rounds.test.ts": [
            "Chromium approves installed repair rounds and refuses a moved head",
            "an existing private member comment starts one repair after the Hub restarts",
            "answer a review and repair the checks, one bounded round after the other",
            "repair a pull request once when the Hub or the dispatcher is killed",
            "a conflict merge against an older base publishes after the base advances and starts no new round when it does not conflict",
            "a conflict merge against an older base starts another round when the base still conflicts",
            "a conflict round whose branch moved while it worked pushes nothing",
            "a repair round waiting for evidence lapses and is offered once more",
            "resolve a conflict once when the Hub or the dispatcher is killed",
            "repair the original base after changing the setting and refuse a retargeted pull",
            "a retarget after repair approval was requested stops the push and replies",
            "end a round when its pull request is merged, and follow the merge up",
          ],
        },
      },
    ],
  },
  {
    name: "repair-base",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        files: [
          "tools/packages/first-run-owners.test.ts",
          "tools/packages/repair-base.test.ts",
          "tools/packages/hub-postgres-storage-2.test.ts",
        ],
        requiredCases: {
          "tools/packages/first-run-owners.test.ts": [
            "take an issue of each owner to a draft with that owner's tokens alone",
          ],
          "tools/packages/repair-base.test.ts": [
            "review repair with a recorded base SHA: advance",
            "review repair with a recorded base SHA: rewrite",
            "review repair with a recorded base SHA: retarget",
            "a conflict never launches an agent for a stale offer",
            "a conflict never launches an agent for a base advance during admission",
            "a conflict never launches an agent for a retarget during admission",
            "a token that is lost during admission ends its own attempt and not the host",
            "a round waits when the live policy newly protects its file during the agent run",
            "a round waits when the live policy newly protects its file after push admission",
            "a repair against an advancing base pushes once when killed before reservation",
            "a repair against an advancing base pushes once when killed before consume",
            "a repair against an advancing base pushes once when killed after consume",
            "a repair against an advancing base pushes once when killed after handover",
            "a repair against an advancing base pushes once when killed after push",
            "a repair against an advancing base pushes once when killed before reconciliation",
            "a repair against an advancing base pushes once when killed before reporting the result",
            "a round killed at every step after its agent pushes, replies and resolves once (reserve)",
            "a round killed at every step after its agent pushes, replies and resolves once (consume)",
            "a round whose branch moved during a restart pushes nothing and says why: before the Hub had the result",
            "a round whose branch moved during a restart pushes nothing and says why: while it waited for approval",
          ],
          "tools/packages/hub-postgres-storage-2.test.ts": [
            "every storage test of part 2 passes on PostgreSQL",
          ],
        },
      },
    ],
  },
  {
    name: "after-merge",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        files: [
          "tools/packages/after-merge.test.ts",
          "tools/packages/hub-postgres-store.test.ts",
          "tools/packages/hub-postgres-storage-3.test.ts",
        ],
        requiredCases: {
          "tools/packages/hub-postgres-store.test.ts": [
            "a store that cannot learn what became of a decision decides and reads nothing more",
            "a decision is on the server's disk before the Hub hears of it, whatever the server's default",
          ],
          "tools/packages/after-merge.test.ts": [
            "settle a merge once and follow it up, also when nobody told the Hub",
            "a merge into the managed base ends its issue, and one into another base settles nothing",
            "write nothing twice when the host dies, and nothing after a stop or a revert",
            "a follow-up whose agent never answers ends at its deadline, and the next one writes once",
            "a follow-up killed at every step after its agent files, comments and closes once (reserve)",
            "a follow-up killed at every step after its agent files, comments and closes once (consume)",
            "an upgrade writes a follow-up that waited for approval once, and a reopened issue stays open",
            "settle five queued merges through one host slot",
            "leave the issue of a pull request closed without a merge to a person",
          ],
          "tools/packages/hub-postgres-storage-3.test.ts": [
            "every storage test of part 3 passes on PostgreSQL",
          ],
        },
      },
    ],
  },
  {
    name: "program",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        files: [
          "tools/packages/hub-program.test.ts",
          "tools/packages/hub-sources-program.test.ts",
          "tools/packages/hub-connector-program.test.ts",
          "tools/packages/hub-dispatch-program.test.ts",
          "tools/packages/hub-shipped-routes.test.ts",
          "tools/packages/hub-restore-bindings.test.ts",
          "tools/packages/hub-merge-readiness.test.ts",
          "tools/packages/hub-postgres-storage-4.test.ts",
        ],
        requiredCases: {
          "tools/packages/hub-program.test.ts": [
            "open Relay, try login and work, stop during a held request and restart",
            "the installed Hub refuses a backup until the restore command has opened it",
          ],
          "tools/packages/hub-sources-program.test.ts": [
            "take signed deliveries on the installed Hub, read their items and hold what it cannot read",
            "read the bound repository's work with the installed client and no host",
            "installed Hub recovers a GitHub burst, downtime and an interrupted repair",
            "installed Hub without an App key says so and finds a pull whose delivery was lost",
          ],
          "tools/packages/hub-connector-program.test.ts": [
            "take an enrolled connector's reports on the installed Hub, and nothing its grant does not cover",
          ],
          "tools/packages/hub-dispatch-program.test.ts": [
            "offer one issue to the enrolled host on the installed Hub, also after a restart",
          ],
          "tools/packages/hub-shipped-routes.test.ts": [
            "the installed Hub serves the registry's routes, tools and handlers and no others",
          ],
          "tools/packages/hub-restore-bindings.test.ts": [
            "a restore refuses the source that moved since the backup, and stops when a registry gives no answer",
          ],
          "tools/packages/hub-merge-readiness.test.ts": [
            "readiness follows the tip of the base branch",
            "a check that is not required withholds nothing",
            "a head moving between pages retires the earlier readiness",
            "a rerun turning red changes readiness at the same head",
            "a newly unresolved thread blocks readiness",
            "a cut-short check page cannot keep a ready verdict",
            "GitHub returning 403 retires readiness",
            "GitHub returning null retires readiness",
            "a green reviewer check needs a witness for this head",
            "readiness keeps a complete pinned comparison including previous paths",
            "a Hub restart keeps the comparison and original readiness expiry",
          ],
          "tools/packages/hub-postgres-storage-4.test.ts": [
            "every storage test of part 4 passes on PostgreSQL",
          ],
        },
      },
      {
        kind: "retry",
        files: ["tools/packages/hub-retry.test.ts"],
      },
    ],
  },
  {
    name: "hub-postgres",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        files: [
          "tools/packages/host-outage.test.ts",
          "tools/packages/followup-kept.test.ts",
          "tools/packages/hub-postgres-storage-5.test.ts",
        ],
        requiredCases: {
          "tools/packages/host-outage.test.ts": [
            "an issue whose host is away past its lease gets one draft, from the host that took it over",
            "a result that the Hub knows stays with its host while that host is away",
            "a result that ended while the Hub was killed is published by its own host, also when that one is back last",
          ],
          "tools/packages/followup-kept.test.ts": [
            "a result whose evidence cannot be read waits for the request budget and lands once, also when the Hub dies meanwhile (SQLite)",
            "a result whose evidence cannot be read waits for the request budget and lands once, also when the Hub dies meanwhile (PostgreSQL)",
            "a result lands once when gh takes one second a call, and when the Hub is silent for twelve seconds (SQLite)",
            "a result lands once when gh takes one second a call, and when the Hub is silent for twelve seconds (PostgreSQL)",
            "two results that wait on one host at the same time land once each (SQLite)",
            "two results that wait on one host at the same time land once each (PostgreSQL)",
            "a result whose evidence changed while unread, during the look, or while the Hub is silent is refused (SQLite)",
            "a result whose evidence changed while unread, during the look, or while the Hub is silent is refused (PostgreSQL)",
            "a follow-up whose host is killed on the last try gets it once more, and not for ever (SQLite)",
            "a follow-up whose host is killed on the last try gets it once more, and not for ever (PostgreSQL)",
            "a stop of the host before the launch, and a budget that comes back after the run's own deadline, cost no try",
          ],
          "tools/packages/hub-postgres-storage-5.test.ts": [
            "every storage test of part 5 passes on PostgreSQL",
          ],
        },
      },
      {
        kind: "checkpoint",
        files: [
          "tools/packages/recovery-log/postgres-checkpoint.test.ts",
          "tools/packages/recovery-log/hub-start.test.ts",
          "tools/packages/hub-postgres-schema.test.ts",
          "tools/packages/hub-head-changes.test.ts",
        ],
        requiredCases: {
          "tools/packages/recovery-log/postgres-checkpoint.test.ts": [
            "a start reads from its checkpoint, pages a long log by page, and refuses a log that does not reach it",
            "the chain below a checkpoint is refused for any column, payload or link that changed",
            "a chain check that cannot finish refuses the start",
            "a restore records its authority generation, and one that is not higher moves nothing",
          ],
          "tools/packages/recovery-log/hub-start.test.ts": [
            "a start refuses a log that lost or changed anything below its checkpoint",
            "a start refuses retained PostgreSQL payload damage after rehearsal",
            "a start that another start overtakes refuses before it serves",
            "every pause logs its code, partition and entry once, and nothing else",
            "a start verifies a log of 400,000 entries over a 10 ms round trip",
            "a hole below the checkpoint stops the start before a restore would need it",
            "a Hub that serves decides nothing more once its newest entry or payload is lost or changed",
          ],
          "tools/packages/hub-head-changes.test.ts": [
            "the kept changes of a head are those that its reads tell of",
            "an upgraded Hub has the changes that its stored reads tell of",
            "the release before gets the schema it knows with every read, and an upgrade makes the changes again",
            "a stored read cannot be rewritten, and what is no part of it can",
            "replaying the log makes the changes again, and the log leaves them out",
            "PostgreSQL keeps the same changes",
            "two PostgreSQL transactions at once keep the changes of both",
          ],
          "tools/packages/hub-postgres-schema.test.ts": [
            "every SQLite schema step has a PostgreSQL side",
            "a PostgreSQL database holds the same tables, keys and indexes as SQLite at every version",
            "a PostgreSQL database accepts and refuses the same rows as SQLite",
            "a PostgreSQL database sorts identifiers and folds case by bytes, as SQLite does",
            "a database put back from a dump is still the Hub's",
            "an upgrade that is interrupted leaves the earlier version, and one that ends keeps its rows",
            "a foreign, later or altered database is refused unchanged",
            "provisioning replaces the functions that an earlier Hub left",
            "a database whose text does not sort by bytes is refused",
            "a PostgreSQL index takes every document that SQLite takes and finds each run once",
            "a PostgreSQL column holds every whole number that SQLite's holds",
            "provisioning ends with its signal and refuses a version that it doesn't have",
          ],
        },
      },
    ],
  },
  {
    name: "hub-storage",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        files: [
          "tools/packages/dispatcher-host-refusal.test.ts",
          "tools/packages/hub-pause-program.test.ts",
          "tools/packages/hub-postgres-storage-6.test.ts",
        ],
        requiredCases: {
          "tools/packages/dispatcher-host-refusal.test.ts": [
            "of one attempt's evidence does so with the recovery log on PostgreSQL",
          ],
          "tools/packages/hub-pause-program.test.ts": [
            "another Hub that starts during the proof keeps the Hub: database in PostgreSQL",
            "another Hub that starts during the proof keeps the Hub: log in PostgreSQL",
            "the same with the database in PostgreSQL: flush recovery-log.sqlite-wal",
            "the same with the database in PostgreSQL: commit recovery-log.sqlite",
            "the same with the database in PostgreSQL: a commit whose answer is lost",
          ],
          "tools/packages/hub-postgres-storage-6.test.ts": [
            "every storage test of part 6 passes on PostgreSQL",
          ],
        },
      },
    ],
  },
];

/** The shard of a PostgreSQL test file that no shard names: the Hub's own
 * PostgreSQL store has one, and every other file goes to the walkthroughs. */
export const shardOfUnnamed = (file: string) =>
  /\/(?:hub-)?postgres-[^/]+$/.test(file) ? "hub-postgres" : "program";

/** The shards that `shardOfUnnamed` can give a file to; no other looks for one. */
export const SHARDS_FOR_UNNAMED: ReadonlySet<string> = new Set([
  "hub-postgres",
  "program",
]);
