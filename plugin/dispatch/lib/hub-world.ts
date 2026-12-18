/**
 * The world view an enrolled host's tick reads through: the hub's copy
 * (`plugin/hub/core/world-host-read.ts`), asked over the host protocol's
 * `read` with each fact's freshness bound (`FRESHNESS_BOUND_MS`), so the
 * hub answers from its copy when a read confirmed it within the bound and
 * reads through to the forge for this host when none did.
 *
 * - **Which repository a checkout is**: its name and default branch, a
 *   `background` fact. The repository a checkout is comes from its `origin`
 *   remote, a local read; a checkout whose repository is outside the scope
 *   `hello` answered is read directly. The repositories of every checkout the
 *   tick opens are asked in separate concurrent calls.
 * - **The configuration on the default branch**: where the hub serves the
 *   repository, read in the checkout's own clone (`forgeBranchFile`), after
 *   checking that the clone's one remote URL is the forge's and the
 *   repository's own `HEAD` still names that branch, and fetching it. The
 *   hub's GitHub App has no Contents permission, so the hub keeps no file;
 *   the clone's fetch is a Git read, not a call against the forge's API
 *   limits. It takes at most `cloneReadSeconds` of the tick's bound, leaving
 *   the rest for the forge's read: a clone that cannot be trusted, a fetch
 *   that fails or no time left reads the file on the forge, as without a
 *   hub, and the log says why.
 * - **The forge's part**: the open pull requests with their drive ledgers,
 *   and what the pickup arms, adoption and work links read of them, from
 *   the copy (`hub-forge.ts`), taken apart by the same readers as the
 *   forge's (`tick-forge.ts`). The merges and their follow-up markers come
 *   from the copy where the follow-up window starts inside what its merge
 *   listing covers, asked in the open pulls' round, and from the forge
 *   otherwise (`hub-forge.ts` says when).
 *   The thread samples and serialization's file listings of the open pull
 *   requests the copy served come from the copy too (`ForgeRead.threadsHeld`,
 *   `filesHeld`); the base branch heads, release tags and change-area
 *   catalog are read through the checkout's clone (`clone-reads.ts`).
 *   The forge's login stays a host read: it names the host's own credential,
 *   which the hub never sees.
 * - **The tracker's queues**: board-less GitHub Issues queues
 *   (`hub-github-tracker.ts`, under the 2026-12-07 ruling 1B and ADR-0016
 *   v1.6) and Linear queues the hub can show whole and equal to what the
 *   host's own key reads (`hub-tracker.ts`) are served from the hub's copy.
 *   GitHub Issues queues that name a project board and Jira queues stay on
 *   the direct view. Launch-time checks at use always run on the direct
 *   tracker beneath the wrapper (`directTrackerOf`).
 *
 * Any read the hub does not answer, or answers without a copy inside the
 * bound, or holds only in part or out of date, is made by the direct view
 * instead, for the whole of that part, with one exception: a few open pull
 * requests the copy holds no copy of inside their bound, or holds only in
 * part or out of date (at most `STALE_ON_FORGE`), are read on their own on
 * the forge and the rest from the copy (`hub-forge.ts`). The repository's report names each part the
 * hub did not serve and why (`hubNotServed`), the hub's own cause included
 * where its answer gives one (`HubTick.unheld`); an answer that does not
 * read is logged as a warning, an expected gap as information. A failed
 * read leaves the other repositories' reads in flight and the receipt notes
 * the failure.
 */
import {
  READ_DEFERRED,
  READ_OVERSIZED,
} from "../../hub/core/host-read-size.ts";
import type { Held } from "./hub-forge-facts.ts";
import { forgeBranchFile } from "../../shared/clone-file.ts";
import { cloneReadSeconds } from "./clone-reads.ts";
import { OVERLAY_RELPATH } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { log } from "../../shared/log.ts";
import { ok } from "../../shared/outcome.ts";
import { originRepo, repoOfName } from "../../shared/outbound/github-scope.ts";
import { currentMs } from "../../shared/time.ts";
import { followupWindow } from "./followup-window.ts";
import { openTracker } from "../../skills/do-item/scripts/lib/tracker/index.ts";
import {
  type HubNotServed,
  type HubCopies,
  type HubReads,
  hubForgeReads,
  MERGE_READ_CONCURRENCY,
  readHubMerges,
  readHubPulls,
} from "./hub-forge.ts";
import { wrapGitHubTracker } from "./hub-github-tracker.ts";
import type { HubPullLookup } from "./hub-pull-reads.ts";
import { serveLinearQueues } from "./hub-tracker.ts";
import type { HubHeld, HubTick } from "./hub-tick.ts";
import { pool } from "./pool.ts";
import { trackerConfigOf } from "../../skills/do-item/scripts/lib/dispatch-section.ts";
import type { TickBound } from "./sources/bounded.ts";
import type { TickContext } from "./tick-context.ts";
import { releaseStationOn } from "./release-handoff.ts";
import { type ForgeRead, type ForgeReads, readForge } from "./tick-forge.ts";
import type { OpenedRepo } from "./tick-observe.ts";
import type { TickReads } from "./tick-reads.ts";
import {
  FRESHNESS_BOUND_MS,
  type Fact,
  type ForgeRequest,
  forgeFacts,
  type WorldView,
} from "./world-view.ts";

export { cloneReadSeconds } from "./clone-reads.ts";

/** A repository's held copy, with its own facts as the tick names them. */
interface HeldRepository {
  slug: string;
  defaultBranch: string;
  held: HubHeld;
}

/** The repository facts of a held `repo` target; null when one is missing or malformed. */
function repositoryFacts(held: HubHeld | null): HeldRepository | null {
  if (held === null) return null;
  const slug = held.facts.slug?.value;
  const defaultBranch = held.facts.defaultBranch?.value;
  if (
    typeof slug !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/.test(slug) ||
    typeof defaultBranch !== "string" ||
    defaultBranch === ""
  )
    return null;
  return { slug, defaultBranch, held };
}

const background = <T>(value: T): Fact<T> => ({
  value,
  freshness: "background",
});

/** One hub request and zero GraphQL points on the host for the repository's facts. */
async function readRepository(
  hub: Pick<HubTick, "read">,
  repository: string,
  now: number,
): Promise<HeldRepository | null> {
  const answer = await hub.read(
    [{ kind: "repo", repository }],
    now - FRESHNESS_BOUND_MS.background,
  );
  const slot = answer?.[0];
  return repositoryFacts(typeof slot === "object" ? slot : null);
}

/** The forge's login, or undefined when it does not read: the direct read reads it again and reports its failure on its record. */
async function loginOf(
  reads: TickReads,
  repo: string,
): Promise<string | null | undefined> {
  try {
    return await reads.login(repo);
  } catch (error) {
    swallow(
      error,
      "the forge's login did not read, so the forge part is read directly",
    );
    return undefined;
  }
}

/**
 * Note on `report` and in the log why the hub did not serve a repository's
 * forge part: an answer that does not read as a warning, a copy the hub may
 * lack or hold out of date as information.
 */
function notServed(
  repository: string,
  failure: { code: "not-held" | "malformed"; reason: string },
  report: ForgeRequest["report"],
): void {
  const message =
    "the hub's copy did not serve the forge part, so it is read on the forge";
  const { code, reason } = failure;
  report.hubNotServed ??= [];
  report.hubNotServed.push({ part: "forge", code, reason });
  if (code === "malformed") log.warn(message, { repository, reason });
  else log.info(message, { repository, reason });
}

/**
 * Why the hub, which serves `slug`, answered its repository without a copy
 * inside the bound, so its forge part is read on the forge; null for a
 * repository the hub does not serve or whose copy it holds.
 */
function repositoryUnheld(
  hub: HubReads,
  slug: string,
): { ok: false; failure: { code: "not-held"; reason: string } } | null {
  const why = hub.unheld?.(slug, "repo");
  return why === undefined
    ? null
    : {
        ok: false,
        failure: {
          code: "not-held",
          reason: `the hub holds no copy of the repository inside its bound: ${why}`,
        },
      };
}

/** Where `opened`'s follow-up window starts, when its forge part reads merges (`tick-observe.ts` asks for them under the same condition); null when it reads none. */
function followupStart(opened: OpenedRepo): string | null {
  return opened.section.followupCommand !== null || releaseStationOn(opened)
    ? opened.report.followupSince
    : null;
}

/** `read`, with the thread counts and changed files the copy served (`ForgeReads.threadsHeld`, `filesHeld`), where it served them. */
function withHeld(read: ForgeRead, served: ForgeReads): ForgeRead {
  const { threadsHeld, filesHeld } = served;
  return {
    ...read,
    ...(threadsHeld === undefined ? {} : { threadsHeld }),
    ...(filesHeld === undefined ? {} : { filesHeld }),
  };
}

type WrappedTracker = ReturnType<typeof wrapGitHubTracker>;

/**
 * The tracker wrapper one opened repository reads its queue through, or null
 * when it is not a board-less GitHub Issues repository the hub can serve.
 */
function wrappedOpenedTracker(
  one: OpenedRepo,
  context: TickContext,
  hub: HubReads,
  lookupRepository: (slug: string) => Promise<HeldRepository | null>,
  bound: TickBound | undefined,
): WrappedTracker | null {
  const people =
    one.stages?.has("pickup") === true
      ? (context.options?.machine?.serve ?? [])
      : [];
  if (
    one.values === undefined ||
    (people.length === 0 && (one.section?.identity ?? null) === null)
  )
    return null;
  let issueRepo: string | null = null;
  try {
    const config = trackerConfigOf(one.values, one.repo.slug);
    if (config.adapter !== "github" || config.github.project !== null)
      return null;
    issueRepo = config.github.repository;
    if (issueRepo === null) return null;
    one.tracker ??= openTracker(config, one.repo.path);
  } catch (error) {
    swallow(
      error,
      "hub GitHub Issues tracker setup; the repository read reports configuration failures",
    );
    return null;
  }
  const targetRepo = issueRepo;
  return wrapGitHubTracker({
    direct: one.tracker,
    hub,
    issueRepo: targetRepo,
    getRepository: async () =>
      (await lookupRepository(targetRepo))?.held ?? null,
    nowMs: context.nowMs,
    freshnessBoundMs: FRESHNESS_BOUND_MS.background,
    bound,
  });
}

/** What the hub's view reads beside the hub: the tick's own reads and bound, for the forge part. */
export interface HubViewReads {
  reads: TickReads;
  bound?: TickBound | undefined;
}

function takePullSlot(
  slug: string,
  pr: number,
  part: "plan-merge" | "pickup-condition",
  slot:
    | HubHeld
    | typeof READ_DEFERRED
    | typeof READ_OVERSIZED
    | null
    | undefined,
  unheld: string | undefined,
  onNotServed: (entry: HubNotServed) => void,
): HubHeld | null {
  const expected = `pull:${pr}`;
  if (slot === READ_DEFERRED) {
    const reason = "single-target pull read was unexpectedly deferred";
    log.warn(
      "the hub deferred a single-target pull read, so it is read on the forge",
      { repository: slug, pr, part },
    );
    onNotServed({ part: "pull", code: "malformed", reason, pull: pr });
    return null;
  }
  if (slot === READ_OVERSIZED) {
    const reason = "pull request copy exceeds the hub's size bound";
    log.info(
      "the hub copy of a pull request is oversized, so it is read on the forge",
      { repository: slug, pr, part },
    );
    onNotServed({ part: "pull", code: "not-held", reason, pull: pr });
    return null;
  }
  if (slot === null || slot === undefined) {
    const reason = unheld ?? "the hub did not hold the pull request";
    log.info(
      "the hub did not serve a pull request, so it is read on the forge",
      { repository: slug, pr, part, reason },
    );
    onNotServed({ part: "pull", code: "not-held", reason, pull: pr });
    return null;
  }
  if (slot.target !== expected) {
    const reason = `hub returned ${slot.target} for ${expected}`;
    log.warn(
      "the hub answered a pull read with another target, so it is read on the forge",
      { repository: slug, pr, part, target: slot.target },
    );
    onNotServed({ part: "pull", code: "malformed", reason, pull: pr });
    return null;
  }
  return slot;
}

/**
 * The hub's world view over `hub`, the direct view `direct` making every
 * read the hub does not answer; `slugOf` names the repository a checkout
 * is, from its remote. The repositories of `paths`, the tick's checkouts,
 * are asked concurrently at the first checkout's read. Each active request
 * gets its own deadline within the world read budget.
 * Without `own`, the tick's reads, the forge part is the direct view's.
 */
export function hubWorldView(
  direct: WorldView,
  hub: HubReads,
  paths: readonly string[],
  slugOf: (path: string) => string | null = (path) =>
    repoOfName(process.env.GH_REPO) ?? originRepo(path),
  own?: HubViewReads,
): WorldView {
  const repositories = new Map<string, Promise<HeldRepository | null>>();
  const pulls = new Map<
    string,
    ReturnType<typeof readHubPulls> | Promise<null>
  >();
  const mergeCopies = new Map<
    string,
    Promise<Held<Map<number, HubHeld>> | null>
  >();
  const singlePulls = new Map<
    string,
    Promise<{ pull: HubHeld | null; notServed: HubNotServed | null }>
  >();
  const mergePages = pool(MERGE_READ_CONCURRENCY);
  const trackerSessions = new Map<string, () => HubNotServed[]>();
  const lookup = (name: string) => {
    let read = repositories.get(name);
    if (read === undefined) {
      // Freshness begins when this repository is actually read, not when the
      // view was constructed before opening and locking the checkout.
      read = readRepository(hub, name, currentMs());
      repositories.set(name, read);
    }
    return read;
  };
  let started = false;
  const repository = (slug: string) => {
    if (!started) {
      started = true;
      const names = paths.flatMap((path) => slugOf(path)?.toLowerCase() ?? []);
      for (const name of names)
        void lookup(name).catch((error) =>
          swallow(error, "a checkout's prefetched hub repository read failed"),
        );
    }
    return lookup(slug.toLowerCase());
  };
  /** The read `key` names in `held`, started by `start` where none is. */
  function once<T>(
    held: Map<string, Promise<T>>,
    key: string,
    start: () => Promise<T>,
  ): Promise<T> {
    let read = held.get(key);
    if (read === undefined) {
      read = start();
      held.set(key, read);
    }
    return read;
  }
  const openCopies = (name: string) =>
    once(pulls, name, async () => {
      const repo = await repository(name);
      return repo === null
        ? null
        : readHubPulls(hub, name, repo.held, currentMs());
    });
  // The window is the tick's own, counted from `tickMs`: one counted from the
  // time of asking would leave an owed merge at its edge unasked and unlisted.
  // Checkouts of one repository share its open pulls, and its merges only
  // where their follow-up stages started together: each start names its own.
  const windowMerges = (name: string, since: string, tickMs: number) =>
    once(mergeCopies, `${name} ${since}`, async () => {
      const repo = await repository(name);
      return repo === null
        ? null
        : readHubMerges(
            hub,
            name,
            repo.held,
            followupWindow(repo.slug, since, tickMs),
            own?.bound,
            mergePages,
          );
    });
  // The open pulls and the window's merges: one round, asked together.
  async function pullCopies(
    slug: string,
    since: string | null,
    tickMs: number,
  ): Promise<HubCopies | null> {
    const name = slug.toLowerCase();
    const [open, merges] = await Promise.all([
      openCopies(name),
      since === null ? null : windowMerges(name, since, tickMs),
    ]);
    return open === null ? null : { pulls: open, merges };
  }
  async function prefetchedPull(
    name: string,
    pr: number,
    boundMs: number,
  ): Promise<HubHeld | null> {
    const fresh = (held: HubHeld | undefined) =>
      held !== undefined && (held.confirmedAt ?? 0) >= boundMs ? held : null;
    const open = await pulls.get(name);
    const fromOpen = fresh(
      open?.ok === true ? open.value.held.get(pr) : undefined,
    );
    if (fromOpen !== null) return fromOpen;
    for (const [key, pending] of mergeCopies) {
      if (!key.startsWith(`${name} `)) continue;
      const merges = await pending;
      const fromMerge = fresh(
        merges?.ok === true ? merges.value.get(pr) : undefined,
      );
      if (fromMerge !== null) return fromMerge;
    }
    return null;
  }
  // Reuse already-fetched open or merged copies before asking the hub for one
  // pull request (`plan-merge`, `pickup-condition`), memoized per PR per tick.
  function hubPullFor(
    slug: string,
    onNotServed: (entry: HubNotServed) => void,
  ): HubPullLookup {
    const name = slug.toLowerCase();
    const reported = new Set<number>();
    return async (pr, part) => {
      const result = await once(singlePulls, `${name}#${pr}`, async () => {
        const boundMs = currentMs() - FRESHNESS_BOUND_MS.background;
        const cached = await prefetchedPull(name, pr, boundMs);
        if (cached !== null) return { pull: cached, notServed: null };
        if ((await repository(name)) === null)
          return { pull: null, notServed: null };
        const answer = await hub.read(
          [{ kind: "pull", repository: name, pull: pr }],
          boundMs,
          undefined,
          part,
          own?.bound,
        );
        if (answer === null) return { pull: null, notServed: null };
        let notServed: HubNotServed | null = null;
        const pull = takePullSlot(
          slug,
          pr,
          part,
          answer[0],
          hub.unheld?.(name, `pull:${pr}`, part),
          (entry) => (notServed = entry),
        );
        return { pull, notServed };
      });
      if (result.notServed !== null && !reported.has(pr)) {
        reported.add(pr);
        onNotServed(result.notServed);
      }
      return result.pull;
    };
  }
  return {
    async target(path) {
      const slug = slugOf(path);
      const facts = slug === null ? null : await repository(slug);
      return facts === null
        ? direct.target(path)
        : ok(
            background({
              path,
              slug: facts.slug,
              defaultBranch: facts.defaultBranch,
            }),
          );
    },
    async configuration(path, repo) {
      // Only where the hub serves the repository: without it, the tick reads as without a hub.
      const served = await repository(repo.slug);
      const seconds = cloneReadSeconds(own?.bound);
      if (served === null) return direct.configuration(path, repo);
      const read =
        seconds === null
          ? null
          : await forgeBranchFile(
              path,
              repo.slug,
              repo.defaultBranch,
              OVERLAY_RELPATH,
              seconds,
            );
      if (read?.ok === true) return ok(background(read.value));
      log.debug(
        "the configuration file was not read in the clone, so it is read on the forge",
        {
          repository: repo.slug,
          reason:
            read === null
              ? "the tick's bound leaves no time for the clone's read beside the forge's"
              : read.failure.reason,
        },
      );
      return direct.configuration(path, repo);
    },
    async gatherQueues(opened, context) {
      for (const one of opened) {
        const wrapped = wrappedOpenedTracker(
          one,
          context,
          hub,
          repository,
          own?.bound,
        );
        if (wrapped === null) continue;
        one.tracker = wrapped.tracker;
        trackerSessions.set(one.repo.path, wrapped.notServed);
      }
      // Only an enrolled tick's own view serves its Linear queues from the copy.
      if (own !== undefined) {
        const linearNotes = await serveLinearQueues(
          hub,
          opened,
          context,
          undefined,
          own.bound,
        );
        for (const [path, notes] of linearNotes) {
          const prior = trackerSessions.get(path);
          trackerSessions.set(
            path,
            prior === undefined ? notes : () => [...prior(), ...notes()],
          );
        }
      }
      // Only repositories that made it through open and locking need their pulls.
      await Promise.all([
        direct.gatherQueues(opened, context),
        ...(own === undefined
          ? []
          : opened.map((one) =>
              pullCopies(one.repo.slug, followupStart(one), context.nowMs),
            )),
      ]);
    },
    async tracker(request) {
      const pullNotes: HubNotServed[] = [];
      try {
        return await direct.tracker({
          ...request,
          hubPull: hubPullFor(request.repo.slug, (entry) => {
            pullNotes.push(entry);
          }),
        });
      } finally {
        const notes = [
          ...(trackerSessions.get(request.repo.path)?.() ?? []),
          ...pullNotes,
        ];
        if (notes.length > 0) {
          request.report.hubNotServed ??= [];
          request.report.hubNotServed.push(...notes);
        }
      }
    },
    async forge(request) {
      if (own === undefined) return direct.forge(request);
      const [copies, login] = await Promise.all([
        pullCopies(
          request.repo.slug,
          request.section.followupCommand === null
            ? null
            : request.report.followupSince,
          request.nowMs,
        ),
        loginOf(own.reads, request.repo.slug),
      ]);
      const served =
        login === undefined || copies === null
          ? null
          : await hubForgeReads(copies, request, own.reads, login, currentMs());
      if (served === null || !served.ok) {
        const failure =
          served === null ? repositoryUnheld(hub, request.repo.slug) : served;
        if (failure !== null && !failure.ok)
          notServed(request.repo.slug, failure.failure, request.report);
        return direct.forge(request);
      }
      return forgeFacts(
        withHeld(
          await readForge(
            request.repo,
            request.report,
            request.section,
            request.labels,
            request.nowMs,
            request.shared,
            served.value,
            request.pickupArms,
          ),
          served.value,
        ),
      );
    },
  };
}

/**
 * The view an enrolled tick's direct view is served through: the hub's
 * over `hub`'s session, asking for the repositories of `paths` concurrently;
 * none without one.
 */
export function hubServed(
  hub: HubReads | undefined,
  paths: readonly string[] = [],
): ((direct: WorldView, own: HubViewReads) => WorldView) | undefined {
  return hub === undefined
    ? undefined
    : (direct, own) => hubWorldView(direct, hub, paths, undefined, own);
}
