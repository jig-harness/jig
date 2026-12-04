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
 *   tick opens are asked in one `read`.
 * - **The configuration on the default branch**: where the hub serves the
 *   repository, read in the checkout's own clone, after fetching that branch
 *   from its remote (`fetchedBranchFile`).
 *   The hub's GitHub App has no Contents permission, so the hub keeps no
 *   file; the clone's fetch is a Git read, not a call against the forge's API
 *   limits. A clone whose remote names another repository, or whose fetch
 *   fails, reads the file on the forge, as without a hub.
 * - **The forge's part**: the open pull requests with their drive ledgers,
 *   the merges with their follow-up markers, and what the pickup arms,
 *   adoption and work links read of them, from the copy (`hub-forge.ts`),
 *   taken apart by the same readers as the forge's (`tick-forge.ts`).
 *   The forge's login stays a host read: it names the host's own credential,
 *   which the hub never sees.
 * - **The tracker's queues** are read by the direct view: the copy does not
 *   hold what the tracker adapters' queue reads return (`plugin/hub/README.md`
 *   says what is missing).
 *
 * Any read the hub does not answer, or answers without a copy inside the
 * bound, or holds only in part, is made by the direct view instead, for the
 * whole of that part. A call that fails stops the hub for the rest of the
 * tick (`hub-tick.ts`), so every later read is direct too, and the tick's
 * receipt says since when and why (`TickReceipt.hub`): the tick plans from
 * the same facts either way.
 */
import { OVERLAY_RELPATH } from "../../shared/config-layers.ts";
import { ok } from "../../shared/outcome.ts";
import { originRepo, repoOfName } from "../../shared/outbound/github-scope.ts";
import { fetchedBranchFile } from "../../shared/repo-command.ts";
import { currentMs } from "../../shared/time.ts";
import { hubForgeReads } from "./hub-forge.ts";
import { HUB_READ_TARGETS, type HubHeld, type HubTick } from "./hub-tick.ts";
import { secondsLeft, type TickBound } from "./sources/bounded.ts";
import { readForge } from "./tick-forge.ts";
import type { TickReads } from "./tick-reads.ts";
import {
  FRESHNESS_BOUND_MS,
  type Fact,
  forgeFacts,
  type WorldView,
} from "./world-view.ts";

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

/**
 * The repository facts of each of `names` (lower-case repository names),
 * asked of `hub` in as few `read` calls as hold them all: one for up to
 * `HUB_READ_TARGETS` repositories.
 */
function readRepositories(
  hub: Pick<HubTick, "read">,
  names: readonly string[],
): Map<string, Promise<HeldRepository | null>> {
  const held = new Map<string, Promise<HeldRepository | null>>();
  for (let at = 0; at < names.length; at += HUB_READ_TARGETS) {
    const batch = names.slice(at, at + HUB_READ_TARGETS);
    const answer = hub.read(
      batch.map((repository) => ({ kind: "repo" as const, repository })),
      currentMs() - FRESHNESS_BOUND_MS.background,
    );
    for (const [index, name] of batch.entries())
      held.set(
        name,
        answer.then((targets) => repositoryFacts(targets?.[index] ?? null)),
      );
  }
  return held;
}

/** What the hub's view reads beside the hub: the tick's own reads and bound, for the forge part. */
export interface HubViewReads {
  reads: TickReads;
  bound?: TickBound | undefined;
}

/**
 * The hub's world view over `hub`, the direct view `direct` making every
 * read the hub does not answer; `slugOf` names the repository a checkout
 * is, from its remote. The repositories of `paths`, the tick's checkouts,
 * are asked together at the first checkout's read; another one alone.
 * Without `own`, the tick's reads, the forge part is the direct view's.
 */
export function hubWorldView(
  direct: WorldView,
  hub: Pick<HubTick, "read">,
  paths: readonly string[],
  slugOf: (path: string) => string | null = (path) =>
    repoOfName(process.env.GH_REPO) ?? originRepo(path),
  own?: HubViewReads,
): WorldView {
  let repositories: Map<string, Promise<HeldRepository | null>> | undefined;
  const repository = (slug: string) => {
    const name = slug.toLowerCase();
    repositories ??= readRepositories(hub, [
      ...new Set(paths.flatMap((path) => slugOf(path)?.toLowerCase() ?? [])),
    ]);
    let held = repositories.get(name);
    if (held === undefined) {
      held = readRepositories(hub, [name]).get(
        name,
      ) as Promise<HeldRepository | null>;
      repositories.set(name, held);
    }
    return held;
  };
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
      const read =
        served === null
          ? null
          : await fetchedBranchFile(
              path,
              repo.slug,
              repo.defaultBranch,
              OVERLAY_RELPATH,
              secondsLeft(own?.bound),
            );
      return read?.ok === true
        ? ok(background(read.value))
        : direct.configuration(path, repo);
    },
    gatherQueues: (opened, context) => direct.gatherQueues(opened, context),
    tracker: (request) => direct.tracker(request),
    async forge(request) {
      const facts =
        own === undefined ? null : await repository(request.repo.slug);
      const served =
        own === undefined || facts === null
          ? null
          : await hubForgeReads(hub, facts.held, request, own.reads);
      if (served === null) return direct.forge(request);
      return forgeFacts(
        await readForge(
          request.repo,
          request.report,
          request.section,
          request.labels,
          request.nowMs,
          request.shared,
          served,
          request.pickupArms,
        ),
      );
    },
  };
}

/**
 * The view an enrolled tick's direct view is served through: the hub's
 * over `hub`'s session, asking for the repositories of `paths` together;
 * none without one.
 */
export function hubServed(
  hub: Pick<HubTick, "read"> | undefined,
  paths: readonly string[] = [],
): ((direct: WorldView, own: HubViewReads) => WorldView) | undefined {
  return hub === undefined
    ? undefined
    : (direct, own) => hubWorldView(direct, hub, paths, undefined, own);
}
