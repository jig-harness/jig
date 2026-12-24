/**
 * The architecture page's words and what proves them. Each figure's steps are
 * the text beside its drawing (components/architecture/), and each names the
 * tests, proofs or documents that hold it. architecture.test.ts fails when one
 * of them is renamed or removed, so the figure is checked again.
 */
export interface Evidence {
  /** What it shows, for the reader. */
  says: string;
  file: string;
  /** A test's whole title (after its last placeholder), a theorem's name, or
      a sentence that must stand in it. */
  holds: string;
}

export interface Step {
  title: string;
  text: string;
}

/** The words of each stepped figure, step by step. */
export const STEPS = {
  journey: [
    {
      title: "An issue is ready",
      text: "The hub reads the issue from the tracker, checks that nothing holds it, and offers it to one machine.",
    },
    {
      title: "A machine claims it",
      text: "The machine checks its free capacity and claims the offer. It gets a lease: the sole right to work on this issue for five minutes, renewed while it works. Where the team has set it up, the tracker now shows the issue as in progress and assigned.",
    },
    {
      title: "A worker builds",
      text: "An agent works on a frozen copy of the issue, in an isolated checkout without a GitHub sign-in. It returns a proposed patch and the text for a pull request. The patch stays on the machine, and the hub records its fingerprint.",
    },
    {
      title: "The publisher opens a draft",
      text: "The publisher asks the hub before each write, and the hub records each permission. It pushes the branch and opens a draft pull request.",
    },
    {
      title: "Review finds something",
      text: "The hub offers a repair round for the open threads and failed checks. An agent works on them, and the publisher pushes the commit and posts the replies. When the rounds run out, a person takes over.",
    },
    {
      title: "A person merges",
      text: "You decide by default. A team can allow merges from the dashboard, and they are off until it does.",
    },
    {
      title: "Jig follows up",
      text: "The hub sees the merge and offers the follow-up. An agent checks what the issue still owes. The publisher comments on the issue, and closes it when nothing is left. The hub records the result.",
    },
  ],
  race: [
    {
      title: "Both machines hear of the work",
      text: "The hub offers the work to machine B first. B lets the offer run out, so the hub offers the work to machine A.",
    },
    {
      title: "Both claim it",
      text: "B answers its old offer after all, and both claims reach the hub at the same moment.",
    },
    {
      title: "One wins",
      text: "Machine A holds the offer that is still open, so the hub gives A the lease. It refuses machine B, which starts nothing.",
    },
    {
      title: "The winner falls silent",
      text: "Machine A stops renewing. Its lease runs out, and about a minute later the hub ends the attempt. Machine B gets the work under a new lease.",
    },
    {
      title: "The late result changes nothing",
      text: "Machine A comes back with a result. The hub keeps the report on record, but the attempt stays closed, and it refuses to let A publish.",
    },
    {
      title: "The current result counts",
      text: "Machine B reports under the live lease. Its publisher may send the proposal.",
    },
  ],
  fresh: [
    {
      title: "Commit A is ready",
      text: "The review and the checks that the repository requires have passed. The hub calls the pull request ready, for commit A only.",
    },
    {
      title: "A person asks for the merge",
      text: "The request names commit A. The publisher will check it once more before it sends anything.",
    },
    {
      title: "Commit B arrives",
      text: "What was said about commit A no longer makes the pull request ready. The merge request ends too, and stays ended even if commit B is taken back.",
    },
    {
      title: "Commit B earns its own evidence",
      text: "Review and checks report on commit B. The hub reads them and calls the pull request ready again.",
    },
    {
      title: "A new request merges it",
      text: "A person asks again. The publisher checks commit B and sends its exact ID along, so GitHub refuses the merge if the branch has moved.",
    },
  ],
} as const satisfies Record<string, readonly Step[]>;

/** Who may do what. The scopes are docs/architecture/hub.md § Who can act. */
export const ROLES = [
  {
    who: "Viewer",
    is: "A person, a command line or a service with a grant",
    may: "See the work of the repositories the grant names. With further grants: answer a question, hold or stop work, ask for a merge.",
    limit:
      "A service only reads. A merge needs its own grant, and dashboard merges start switched off.",
  },
  {
    who: "Machine",
    is: "A computer where agents work, enrolled by an administrator",
    may: "Claim work for its repositories, and refuse it when capacity or an account's limit says no.",
    limit: "It needs the hub's permission for each launch and each write.",
  },
  {
    who: "Worker",
    is: "One agent on one task, in an isolated checkout",
    may: "Read the task, change files, and return a proposal or a question.",
    limit: "It has no GitHub sign-in, so it cannot publish.",
  },
  {
    who: "Publisher",
    is: "A program on the machine, separate from the worker",
    may: "Push a branch, open a pull request, reply to reviews, comment on and close the issue, and send a merge that a person asked for.",
    limit:
      "It writes only to the place and for the action the hub permitted. Protected files can wait for a person's approval.",
  },
  {
    who: "Administrator",
    is: "Whoever runs the hub",
    may: "Connect repositories and trackers, enroll machines, give and end grants, and recover the hub.",
    limit:
      "Running the hub does not include merging from the dashboard. That takes a grant, which an administrator can give.",
  },
] as const;

export const LOST_CONTACT = [
  {
    when: "A machine loses the hub",
    outcome:
      "It starts no new work from the hub and sends no new write. An agent that is running stops shortly before its lease ends. Finished work stays on the machine, which hands it in once the hub answers, if the attempt is still open. A restart of the machine's program in between can leave it to a person.",
  },
  {
    when: "A machine is gone",
    outcome:
      "Its lease runs out and the hub offers the issue to another machine, once. After a second loss a person decides. If the lost machine had already reported a result, the hub does not offer the issue again, because only that machine has the patch. A person decides whether to wait for the machine or to stop the work.",
  },
  {
    when: "All machines are offline",
    outcome:
      "The dashboard shows the work and takes requests. New work waits for a machine.",
  },
  {
    when: "The answer to a write is lost",
    outcome:
      "The publisher looks at GitHub before anything is sent a second time. When what it finds settles nothing, a person decides.",
  },
  {
    when: "The hub's database is lost",
    outcome:
      "Each decision went to a separate log first. An administrator restores the hub from that log, and it admits no work until the restore is checked.",
  },
] as const;

/** What proves each figure, and LOST_CONTACT with ROLES (`outages`). */
export const EVIDENCE = {
  twoSteps: [
    {
      says: "The two steps are the decided shape of Jig",
      file: "docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md",
      holds: "Two steps: in your session, and with a hub (v1.17)",
    },
    {
      says: "In your session, records stay on the machine, in the checkout and on the pull request",
      file: "docs/adr/ADR-0013-records-not-a-daemon.md",
      holds: "media: the machine, the working tree, and the forge and tracker",
    },
    {
      says: "Your session runs with your own credentials and no hub",
      file: "packages/harness/src/local/run.ts",
      holds: "with the person's own credentials and no hub",
    },
    {
      says: "Your session publishes only where no hub manages the repository",
      file: "tools/packages/harness/publication.test.ts",
      holds:
        "is sent while the target is unmanaged, and refused once it is managed",
    },
    {
      says: "The publisher, not the worker, holds the write credential",
      file: "docs/architecture/hub.md",
      holds: "The dispatcher publisher keeps the automation credentials",
    },
  ],
  journey: [
    {
      says: "The whole journey of an issue, against stand-ins for the tracker and GitHub",
      file: "tools/packages/hub-linear-e2e.test.ts",
      holds:
        "works a Linear issue end to end: pickup brief, claim, Hub re-poll, draft PR with key in title & commit, merge, settlement with PR link, and cross-org/team/repo refusal",
    },
    {
      says: "The worker's frozen copy, without the write key",
      file: "tools/packages/hub-linear-e2e-attempt.test.ts",
      holds:
        "drives real hostAttempts -> claim -> frozen snapshot -> stub harness -> worker prompt, and invalidates on human reassignment",
    },
    {
      says: "A launch, a push and a pull request, each with its own permission",
      file: "tools/packages/hub-effects.test.ts",
      holds:
        "one attempt launches, pushes and opens its pull request, each once",
    },
    {
      says: "A repair round writes only to what it was offered for",
      file: "tools/packages/hub-rounds.test.ts",
      holds: "a round writes only to what it was offered for, and once",
    },
  ],
  race: [
    {
      says: "Two machines claim one round, and one gets it",
      file: "tools/packages/hub-rounds.test.ts",
      holds:
        "a round that its host lets expire goes to another host, and only that one can claim it",
    },
    {
      says: "One offer has one winner",
      file: "tools/packages/hub-lease.test.ts",
      holds:
        "one offer has one winner, and a lost reply gets the first answer again",
    },
    {
      says: "A lost machine's issue goes to the other one, once",
      file: "tools/packages/hub-several-hosts.test.ts",
      holds:
        "a host killed mid-attempt loses its issue once, to the other host",
    },
    {
      says: "A late result is kept and changes nothing",
      file: "tools/design/hub-storage-result.test.ts",
      holds: "a late result of a closed attempt is kept and changes nothing",
    },
    {
      says: "An expired attempt cannot publish",
      file: "tools/design/hub-storage-result.test.ts",
      holds:
        "a proposal of a stopped or expired attempt is kept but cannot be published",
    },
    {
      says: "The proof, in a model of the hub, that one attempt at most holds the work",
      file: "formal/JigFormal/HubAdmission/Model.lean",
      holds: "theorem reachable_one_holder",
    },
  ],
  fresh: [
    {
      says: "Another commit ends a merge request for good",
      file: "tools/packages/hub-merge-publisher.test.ts",
      holds: "ends a wish for good, also once it is undone",
    },
    {
      says: "The dashboard refuses a merge of a commit it did not show",
      file: "tools/packages/hub-open-view-writes.test.ts",
      holds: "a merge refuses the head, base, hold and right it was not shown",
    },
    {
      says: "News about a commit withholds the evidence until it is read again",
      file: "tools/packages/hub-merge-wishes.test.ts",
      holds:
        "a delivery withholds the file evidence until the same comparison is read again",
    },
    {
      says: "A repair offered for old findings ends when they change",
      file: "tools/packages/hub-rounds.test.ts",
      holds: "an offered round ends when what it answers changes",
    },
    {
      says: "The merge names the commit it was approved for",
      file: "packages/dispatcher/src/publisher/merge-github.ts",
      holds: "sha: target.headSha,",
    },
  ],
  outages: [
    {
      says: "A hub that cannot be reached permits nothing",
      file: "tools/packages/hub-effects.test.ts",
      holds: "a Hub that cannot be reached uses up no try",
    },
    {
      says: "Finished work is taken after an outage",
      file: "tools/packages/hub-several-hosts.test.ts",
      holds:
        "a result that waited out the Hub's absence is taken before its attempt can lapse",
    },
    {
      says: "A write whose answer was lost is settled by a later look",
      file: "tools/packages/hub-effects-recovery.test.ts",
      holds:
        "whose answer was lost is settled by a later look, after it escalated",
    },
    {
      says: "A lost machine's issue is offered again by itself only once",
      file: "tools/design/hub-storage-lapse.test.ts",
      holds: "a work's try is given back after its first lapse only",
    },
    {
      says: "A reported result waits for the machine that has it",
      file: "tools/design/hub-storage-lapse.test.ts",
      holds: "an attempt that proposed waits for its own host however long",
    },
    {
      says: "A lost database is rebuilt from the log",
      file: "tools/packages/hub-restore.test.ts",
      holds: "a lost database is rebuilt from the recovery log",
    },
  ],
} as const satisfies Record<string, readonly Evidence[]>;
