/**
 * Measured CI shard manifest for the `packages` job in `.github/workflows/gates.yml`.
 *
 * A shard has a PostgreSQL pair of its own and runs its two halves at once,
 * each a list of whole files (`ci-shard-halves.ts`, which also has the seconds
 * of each file). About 540-570 s of files keep the job of a shard to about
 * five to six minutes, its setup included. A shard has its name from the
 * walkthroughs that lead it; the others fill it up:
 * - `boundary`: package boundary checks with Turborepo cache (no PostgreSQL)
 * - `first-run`: an issue from its offer to one draft, also after a kill,
 *   the owners' first run, repairs against a changing base, and the Hub's dispatch, route and
 *   restore checks, and the commands of an agent's topic
 * - `repair-rounds`: review, checks and conflict rounds, the store's cases,
 *   what an agent writes to a topic, and the full-disk walkthrough
 * - `repair-base`: repairs whose base changes, merge readiness, the PostgreSQL
 *   flush walkthrough, and storage-test parts 2, 6 and 12 in one half
 * - `after-merge`: what follows a merge, kept follow-up waits, the private
 *   connector walkthrough, the retry cases, and storage-test parts 3 and 13
 * - `program`: the Hub's own walkthroughs, an agent question, storage-test parts 4 and 11 (kept in
 *   one half too), and every other PostgreSQL test file that no shard names
 * - `hub-postgres`: host outage recovery of kept results, kept follow-up
 *   refusals, the full-disk control walkthrough, the recovery checkpoint tests,
 *   and every `hub-postgres-*` and
 *   `postgres-*` file that no shard names
 * - `hub-storage`: the additional storage-test parts (`hub-postgres-storage-7`
 *   through `hub-postgres-storage-10`, kept in one half so two 3-worker runs
 *   never overlap), a host outage and host refusal, the SQLite kept follow-up
 *   kill walkthrough, the Hub program walkthrough, the follow-up deadline, the PostgreSQL pause
 *   walkthrough, and which topics a token and a person's page get
 *
 * The storage tests' second run (`hub-postgres-storage-<number>`) keeps three
 * cores busy, so `planPackageHalves` keeps any shard's storage parts in one
 * half and two parts never run at once.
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

function walkthroughShard(
  name: string,
  requiredCases: Readonly<Record<string, readonly string[]>>,
): PackageShard {
  return {
    name,
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        files: Object.keys(requiredCases),
        requiredCases,
      },
    ],
  };
}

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
          "tools/packages/first-run-kills.test.ts",
          "tools/packages/first-run-waits.test.ts",
          "tools/packages/first-run-outages.test.ts",
          "tools/packages/first-run-held.test.ts",
          "tools/packages/first-run-recovery.test.ts",
          "tools/packages/first-run-recovery-changes.test.ts",
          "tools/packages/first-run-owners.test.ts",
          "tools/packages/repair-base.test.ts",
          "tools/packages/hub-dispatch-program.test.ts",
          "tools/packages/hub-shipped-routes.test.ts",
          "tools/packages/hub-restore-bindings.test.ts",
          "tools/packages/hub-topic-cli.test.ts",
          "tools/packages/hub-postgres-storage-1.test.ts",
        ],
        requiredCases: {
          "tools/packages/repair-base.test.ts": [
            "review repair with a recorded base SHA: advance",
            "review repair with a recorded base SHA: rewrite",
            "review repair with a recorded base SHA: retarget",
          ],
          "tools/packages/first-run.test.ts": [
            "take an issue from dispatch to one draft pull request, and then the next issue",
            "claim and publish from the configured base after it changes",
          ],
          "tools/packages/first-run-kills.test.ts": [
            "do nothing twice when the Hub, the dispatcher or the harness is killed",
          ],
          "tools/packages/first-run-waits.test.ts": [
            "outlive every token while a timer renews them, and wait when none does",
          ],
          "tools/packages/first-run-outages.test.ts": [
            "a result that waits for approval outlives a restart of the dispatcher",
          ],
          "tools/packages/first-run-held.test.ts": [
            "recover an approved attempt after SIGKILL with a hold",
            "work on at the host's limit while finished results wait for a hold to end",
          ],
          "tools/packages/first-run-recovery.test.ts": [
            "recover an approved attempt after SIGKILL before the push was admitted",
            "recover an approved attempt after SIGKILL after the push",
            "recover an approved attempt after SIGKILL after the forge accepted the draft",
            "recover an approved attempt after SIGKILL before the Hub heard of the draft",
          ],
          "tools/packages/first-run-recovery-changes.test.ts": [
            "recover an approved attempt after SIGKILL before the push",
            "recover an approved attempt after SIGKILL with the branch deleted",
            "recover an approved attempt after SIGKILL with the branch replaced",
            "recover an approved attempt after SIGKILL with a stop",
            "recover an approved attempt after SIGKILL with an expired lease",
          ],
          "tools/packages/first-run-owners.test.ts": [
            "take an issue of each owner to a draft with that owner's tokens alone",
          ],
          "tools/packages/hub-dispatch-program.test.ts": [
            "offer one issue to the enrolled host on the installed Hub, also after a restart",
            "a Hub killed in its first sweep reads every open pull request after its restart",
          ],
          "tools/packages/hub-shipped-routes.test.ts": [
            "the installed Hub serves the registry's routes, tools and handlers and no others",
          ],
          "tools/packages/hub-restore-bindings.test.ts": [
            "a restore refuses the source that moved since the backup, and stops when a registry gives no answer",
          ],
          "tools/packages/hub-topic-cli.test.ts": [
            "a session keeps its topic and asks, and nothing prints the key of its lead",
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
        files: [
          "tools/packages/repair-rounds.test.ts",
          "tools/packages/repair-rounds-browser.test.ts",
          "tools/packages/repair-rounds-lapse.test.ts",
          "tools/packages/repair-rounds-kills.test.ts",
          "tools/packages/repair-rounds-conflicts.test.ts",
          "tools/packages/repair-rounds-base.test.ts",
          "tools/packages/hub-topic-writes.test.ts",
          "tools/packages/hub-topic-access.test.ts",
          "tools/packages/hub-topic-stops.test.ts",
          "tools/packages/hub-postgres-store.test.ts",
          "tools/packages/hub-postgres-store-breaks.test.ts",
          "tools/packages/followup-kept-kills-postgres.test.ts",
          "tools/packages/first-run-full-disk.test.ts",
        ],
        requiredCases: {
          "tools/packages/repair-rounds.test.ts": [
            "answer a review and repair the checks, one bounded round after the other",
          ],
          "tools/packages/repair-rounds-browser.test.ts": [
            "Chromium approves installed repair rounds and refuses a moved head",
            "an existing private member comment starts one repair after the Hub restarts",
          ],
          "tools/packages/repair-rounds-lapse.test.ts": [
            "a repair round waiting for evidence lapses and is offered once more",
          ],
          "tools/packages/repair-rounds-kills.test.ts": [
            "repair a pull request once when the Hub or the dispatcher is killed",
            "resolve a conflict once when the Hub or the dispatcher is killed",
          ],
          "tools/packages/repair-rounds-conflicts.test.ts": [
            "a conflict merge against an older base publishes after the base advances and starts no new round when it does not conflict",
            "a conflict merge against an older base starts another round when the base still conflicts",
            "a conflict round whose branch moved while it worked pushes nothing",
          ],
          "tools/packages/repair-rounds-base.test.ts": [
            "repair the original base after changing the setting and refuse a retargeted pull",
            "a retarget after repair approval was requested stops the push and replies",
            "end a round when its pull request is merged, and follow the merge up",
          ],
          "tools/packages/hub-postgres-store.test.ts": [
            "a decision is on the server's disk before the Hub hears of it, whatever the server's default",
          ],
          "tools/packages/hub-postgres-store-breaks.test.ts": [
            "a store that cannot learn what became of a decision decides and reads nothing more",
          ],
          "tools/packages/followup-kept-kills-postgres.test.ts": [
            "a follow-up whose host is killed on the last try gets it once more, and not for ever (PostgreSQL)",
          ],
          "tools/packages/hub-topic-writes.test.ts": [
            "a rebuild from the log brings back every topic, number and lead",
          ],
          "tools/packages/hub-topic-access.test.ts": [
            "a topic closes to its own token with the person's part in it",
          ],
          "tools/packages/hub-topic-stops.test.ts": [
            "each write ends in one row and one receipt, wherever the Hub stops",
          ],
          "tools/packages/first-run-full-disk.test.ts": [
            "a finished result waits out a full disk, whichever write it refuses, and is published once",
          ],
        },
      },
    ],
  },
  walkthroughShard("repair-base", {
    "tools/packages/hub-stop-flushes-postgres.test.ts": [
      "a stop flushes only what records its end, and the next start folds, with the log in PostgreSQL",
      "a kill at any flush of a stop or of the next start loses nothing, with the log in PostgreSQL",
      "a power cut during a stop loses nothing, whatever reached the disk, with the log in PostgreSQL",
    ],
    "tools/packages/repair-base-held.test.ts": [
      "a round waits when the live policy newly protects its file during the agent run",
      "a round waits when the live policy newly protects its file after push admission",
      "a round whose branch moved during a restart pushes nothing and says why: before the Hub had the result",
      "a round whose branch moved during a restart pushes nothing and says why: while it waited for approval",
    ],
    "tools/packages/repair-base-refusals.test.ts": [
      "a conflict never launches an agent for a stale offer",
      "a conflict never launches an agent for a base advance during admission",
      "a conflict never launches an agent for a retarget during admission",
      "a token that is lost during admission ends its own attempt and not the host",
    ],
    "tools/packages/repair-base-kills.test.ts": [
      "a repair against an advancing base pushes once when killed before reservation",
      "a repair against an advancing base pushes once when killed before consume",
      "a repair against an advancing base pushes once when killed after consume",
      "a repair against an advancing base pushes once when killed after handover",
    ],
    "tools/packages/repair-base-kills-once-pushed.test.ts": [
      "a repair against an advancing base pushes once when killed after push",
      "a repair against an advancing base pushes once when killed before reconciliation",
      "a repair against an advancing base pushes once when killed before reporting the result",
    ],
    "tools/packages/repair-base-survives.test.ts": [
      "a round killed at every step after its agent pushes, replies and resolves once (reserve)",
      "a round killed at every step after its agent pushes, replies and resolves once (consume)",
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
    "tools/packages/hub-postgres-storage-2.test.ts": [
      "every storage test of part 2 passes on PostgreSQL",
    ],
    "tools/packages/hub-postgres-storage-6.test.ts": [
      "every storage test of part 6 passes on PostgreSQL",
    ],
    "tools/packages/hub-postgres-storage-12.test.ts": [
      "every storage test of part 12 passes on PostgreSQL",
    ],
  }),
  {
    name: "after-merge",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        files: [
          "tools/packages/after-merge.test.ts",
          "tools/packages/after-merge-kills.test.ts",
          "tools/packages/after-merge-queue.test.ts",
          "tools/packages/after-merge-stops.test.ts",
          "tools/packages/followup-kept.test.ts",
          "tools/packages/followup-kept-postgres.test.ts",
          "tools/packages/hub-connector-program.test.ts",
          "tools/packages/hub-postgres-storage-3.test.ts",
          "tools/packages/hub-postgres-storage-13.test.ts",
        ],
        requiredCases: {
          "tools/packages/after-merge.test.ts": [
            "settle a merge once and follow it up, also when nobody told the Hub",
            "a merge into the managed base ends its issue, and one into another base settles nothing",
          ],
          "tools/packages/after-merge-kills.test.ts": [
            "a follow-up killed at every step after its agent files, comments and closes once (reserve)",
            "a follow-up killed at every step after its agent files, comments and closes once (consume)",
          ],
          "tools/packages/after-merge-queue.test.ts": [
            "an upgrade writes a follow-up that waited for approval once, and a reopened issue stays open",
            "settle five queued merges through one host slot",
          ],
          "tools/packages/after-merge-stops.test.ts": [
            "leave the issue of a pull request closed without a merge to a person",
            "write nothing twice when the host dies, and nothing after a stop or a revert",
          ],
          "tools/packages/followup-kept.test.ts": [
            "a result whose evidence cannot be read waits for the request budget and lands once, also when the Hub dies meanwhile (SQLite)",
            "a result lands once when gh takes one second a call, and when the Hub is silent for twelve seconds (SQLite)",
            "two results that wait on one host at the same time land once each (SQLite)",
          ],
          "tools/packages/followup-kept-postgres.test.ts": [
            "a result whose evidence cannot be read waits for the request budget and lands once, also when the Hub dies meanwhile (PostgreSQL)",
            "a result lands once when gh takes one second a call, and when the Hub is silent for twelve seconds (PostgreSQL)",
            "two results that wait on one host at the same time land once each (PostgreSQL)",
          ],
          "tools/packages/hub-connector-program.test.ts": [
            "take an enrolled connector's reports on the installed Hub, and nothing its grant does not cover",
          ],
          "tools/packages/hub-postgres-storage-3.test.ts": [
            "every storage test of part 3 passes on PostgreSQL",
          ],
          "tools/packages/hub-postgres-storage-13.test.ts": [
            "every storage test of part 13 passes on PostgreSQL",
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
    name: "program",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        files: [
          "tools/packages/agent-question.test.ts",
          "tools/packages/hub-sources-program.test.ts",
          "tools/packages/hub-sources-burst-program.test.ts",
          "tools/packages/hub-postgres-storage-4.test.ts",
          "tools/packages/hub-postgres-storage-11.test.ts",
        ],
        requiredCases: {
          "tools/packages/agent-question.test.ts": [
            "an agent asks, a person answers, and the next attempt has the answer",
          ],
          "tools/packages/hub-sources-program.test.ts": [
            "take signed deliveries on the installed Hub, read their items and hold what it cannot read",
            "read the bound repository's work with the installed client and no host",
          ],
          "tools/packages/hub-sources-burst-program.test.ts": [
            "installed Hub recovers a GitHub burst, downtime and an interrupted repair",
            "installed Hub without an App key says so and finds a pull whose delivery was lost",
          ],
          "tools/packages/hub-postgres-storage-4.test.ts": [
            "every storage test of part 4 passes on PostgreSQL",
          ],
          "tools/packages/hub-postgres-storage-11.test.ts": [
            "every storage test of part 11 passes on PostgreSQL",
          ],
        },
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
          "tools/packages/host-outage-kept.test.ts",
          "tools/packages/followup-kept-refusals.test.ts",
          "tools/packages/followup-kept-refusals-postgres.test.ts",
          "tools/packages/hub-postgres-model-performance.test.ts",
          "tools/packages/first-run-full-disk-controls.test.ts",
          "tools/packages/hub-postgres-storage-5.test.ts",
        ],
        requiredCases: {
          "tools/packages/host-outage-kept.test.ts": [
            "a result that the Hub knows stays with its host while that host is away",
            "a result that ended while the Hub was killed is published by its own host, also when that one is back last",
          ],
          "tools/packages/followup-kept-refusals.test.ts": [
            "a result whose evidence changed while unread, during the look, or while the Hub is silent is refused (SQLite)",
          ],
          "tools/packages/followup-kept-refusals-postgres.test.ts": [
            "a result whose evidence changed while unread, during the look, or while the Hub is silent is refused (PostgreSQL)",
          ],
          "tools/packages/hub-postgres-model-performance.test.ts": [
            "installed Hub and dispatcher report finished pickups, failed pickups without a pull, and finished repairs",
            "SQLite and PostgreSQL 18 agree on finished runs, failed pickups, and legacy rows",
            "SQLite and PostgreSQL 18 agree on an independent mixed month with open pulls, cancelled work, and pending openings",
          ],
          "tools/packages/first-run-full-disk-controls.test.ts": [
            "a stop, a hold and a restart count while and after a result waits for the disk",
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
          "tools/packages/recovery-log/multi-evidence.test.ts",
          "tools/packages/recovery-log/hub-start.test.ts",
          "tools/packages/hub-postgres-schema.test.ts",
          "tools/packages/hub-head-changes.test.ts",
          "tools/packages/hub-topics-schema.test.ts",
          "tools/packages/hub-topic-people.test.ts",
          "tools/packages/hub-topic-people-evidence.test.ts",
        ],
        requiredCases: {
          "tools/packages/recovery-log/postgres-checkpoint.test.ts": [
            "a start reads from its checkpoint, pages a long log by page, and refuses a log that does not reach it",
            "the chain below a checkpoint is refused for any column, payload or link that changed",
            "a chain check that cannot finish refuses the start",
            "a restore records its authority generation, and one that is not higher moves nothing",
          ],
          "tools/packages/recovery-log/multi-evidence.test.ts": [
            "SQLite: writes five texts in one entry, binds all five in entry_digest, and mirrors to synchronous copy",
            "SQLite: refuses sixth, repeated, missing, and oversized texts before writing anything",
            "SQLite: five or none on mid-write refusal and real SIGKILL with synchronous copy",
            "SQLite: erases one of five (live, copy, WAL, restored older backup, rehearse-restore) and replays mixed old/new entries",
            "SQLite: one of five damaged hurts only that text on a single file and triggers copy rebuild with a sync copy",
            "SQLite: repeatLostPurges re-erases 1 of 5 on an older log copy, and live Hub writes stay sqlite-redo-v1",
            "SQLite: tampered v2 manifests are refused on a read and at a start",
            "SQLite: the Hub's own writer keeps all five texts of a decision and refuses too large a list or too long a name without pausing",
            "PostgreSQL 18: five texts, refusals, kills, erase 1 of 5, restore, transfer, mixed replay, and 1-of-5 damage isolation",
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
          "tools/packages/hub-head-changes.test.ts": [
            "the kept changes of a head are those that its reads tell of",
            "an upgraded Hub has the changes that its stored reads tell of",
            "the release before gets the schema it knows with every read, and an upgrade makes the changes again",
            "a stored read cannot be rewritten, and what is no part of it can",
            "replaying the log makes the changes again, and the log leaves them out",
            "PostgreSQL keeps the same changes",
            "two PostgreSQL transactions at once keep the changes of both",
          ],
          "tools/packages/hub-topics-schema.test.ts": [
            "SQLite refuses every forbidden topic, decision and shelf insert",
            "PostgreSQL refuses every forbidden topic, decision and shelf insert",
            "upgrading a filled schema 13 SQLite database keeps every earlier row byte for byte",
            "upgrading a filled schema 13 PostgreSQL database keeps every earlier row byte for byte",
            "every schema 14 table is recorded in the recovery log and replayed identically on SQLite",
            "every schema 14 table is recorded in the recovery log and replayed identically on PostgreSQL",
            "SQLite returns to schema 13, 12 and 7 when unused, refuses once topics_used has a row, and PostgreSQL stays forward-only",
            "each topic reader uses its index on SQLite without ANALYZE and enforces membership and roles",
            "topic readers return the exact same rows and order on PostgreSQL as on SQLite",
            "a recovery log served by schema 14 without topic writes replays onto schema 13, and a topic write is refused",
            "only the calls of an agent and a person's own list offer topics, and none offers the shelf",
            "SIGKILL in the middle of step 14 leaves schema 13 intact and a retry finishes on SQLite",
            "SIGKILL in the middle of step 14 leaves schema 13 intact and a retry finishes on PostgreSQL",
          ],
          "tools/packages/hub-topic-people.test.ts": [
            "writes every person-naming topic table with a random number and leaves no person identifier in the SQLite recovery log",
            "writes every person-naming topic table with a random number and leaves no person identifier in the PostgreSQL recovery log",
            "restoring SQLite from backup and log keeps the same person number, while restoring without the joining entry grants nobody access",
            "restoring PostgreSQL from backup and log keeps the same person number, while restoring without the joining entry grants nobody access",
            "removing the joining entry on SQLite keeps the number with the choice and leads to nobody",
            "removing the joining entry on PostgreSQL keeps the number with the choice and leads to nobody",
            "signing the same person in twice and two people at once gives one unique number each on SQLite and never shows it in any reply",
            "signing the same person in twice and two people at once gives one unique number each on PostgreSQL",
            "schema-driven check reads migrations without a hand list and fails when a new recorded topic column names a person another way",
            "all 12 topic viewer readers stay on SQLite indexes and return identical absent and hidden replies on SQLite",
            "all 12 topic viewer readers return identical absent and hidden replies on PostgreSQL",
            "ADR-0039 and the design record the #5666 question rules",
            "person numbers use CSPRNG randomness (not sequential / first-free) on SQLite",
            "person numbers use CSPRNG randomness (not sequential / first-free) on PostgreSQL",
            "a doubled joining entry for the same person is refused on SQLite",
            "a doubled joining entry for the same person is refused on PostgreSQL",
            "first lookup after a start reads all joining entries and purge state in one go on SQLite",
            "first lookup after a start reads all joining entries and purge state in one go on PostgreSQL",
            "an unreadable or late joining-entry store refuses and binds nothing on SQLite",
            "an unreadable or late joining-entry store refuses and binds nothing on PostgreSQL",
          ],
          "tools/packages/hub-topic-people-evidence.test.ts": [
            "the permanent log alone cannot match person numbers to persons by order or by time on SQLite",
            "the permanent log alone cannot match person numbers to persons by order or by time on PostgreSQL",
            "storeEvidence is write-once, replicates synchronously to the SQLite copy, and survives crashes between log and local state",
            "storeEvidence is write-once and survives interrupted binding on PostgreSQL 18",
            "a missing joining entry does not free its number for a second person on SQLite (restore and without restore)",
            "a missing joining entry does not free its number for a second person on PostgreSQL (restore and without restore)",
            "one damaged joining entry concerns only its person and grants nobody access on SQLite",
            "one damaged joining entry concerns only its person and grants nobody access on PostgreSQL",
            "a damaged joining entry blocks new numbers and unbound lookups until repaired or removed on SQLite",
            "a damaged joining entry blocks new numbers and unbound lookups until repaired or removed on PostgreSQL",
          ],
        },
      },
    ],
  },
  walkthroughShard("hub-storage", {
    "tools/packages/after-merge-limits.test.ts": [
      "a follow-up whose agent never answers ends at its deadline, and the next one writes once",
    ],
    "tools/packages/host-outage.test.ts": [
      "an issue whose host is away past its lease gets one draft, from the host that took it over",
    ],
    "tools/packages/followup-kept-kills.test.ts": [
      "a follow-up whose host is killed on the last try gets it once more, and not for ever (SQLite)",
      "a stop of the host before the launch, and a budget that comes back after the run's own deadline, cost no try",
    ],
    "tools/packages/dispatcher-host-refusal.test.ts": [
      "of one attempt's evidence does so with the recovery log on PostgreSQL",
      "of one attempt's evidence does so with the Hub's store on PostgreSQL",
      "of one attempt's evidence does so with both store and recovery log on PostgreSQL",
    ],
    "tools/packages/hub-pause-program-postgres.test.ts": [
      "another Hub that starts during the proof keeps the Hub: database in PostgreSQL",
      "another Hub that starts during the proof keeps the Hub: log in PostgreSQL",
      "the same with the database in PostgreSQL: flush recovery-log.sqlite-wal",
      "the same with the database in PostgreSQL: commit recovery-log.sqlite",
      "the same with the database in PostgreSQL: a commit whose answer is lost",
    ],
    "tools/packages/hub-topic-token.test.ts": [
      "the recovery log gives back the same answers",
    ],
    "tools/packages/hub-topic-own.test.ts": [
      "a long list is cut short and says so, also while its topics close",
    ],
    "tools/packages/hub-program.test.ts": [
      "open Relay, try login and work, stop during a held request and restart",
      "the installed Hub refuses a backup until the restore command has opened it",
    ],
    "tools/packages/hub-postgres-storage-7.test.ts": [
      "every storage test of part 7 passes on PostgreSQL",
    ],
    "tools/packages/hub-postgres-storage-8.test.ts": [
      "every storage test of part 8 passes on PostgreSQL",
    ],
    "tools/packages/hub-postgres-storage-9.test.ts": [
      "every storage test of part 9 passes on PostgreSQL",
    ],
    "tools/packages/hub-postgres-storage-10.test.ts": [
      "every storage test of part 10 passes on PostgreSQL",
    ],
  }),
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
