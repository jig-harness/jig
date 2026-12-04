/**
 * The world view an enrolled host's tick reads through: the hub's copy
 * (`plugin/hub/core/world-host-read.ts`), asked over the host protocol's
 * `read` with each fact's freshness bound (`FRESHNESS_BOUND_MS`), so the
 * hub answers from its copy when a read confirmed it within the bound and
 * reads through to the forge for this host when none did.
 *
 * It serves which repository a checkout is: its name and default branch,
 * a `background` fact. The repository a checkout is comes from its
 * `origin` remote, a local read; a checkout whose repository is outside
 * the scope `hello` answered is read directly.
 *
 * The configuration file on the default branch is read by the direct
 * view: the hub's GitHub App has no Contents permission, so the hub keeps
 * no file. The forge's pull requests and the tracker's queues are read by
 * the direct view too: the hub keeps what they need (the conversation's
 * comments, recent merges, a repository's open issues), but this view does
 * not yet build the tick's forge and tracker reads from them.
 *
 * The repositories of every checkout the tick opens are asked in one
 * `read`. Any read the hub does not answer, or answers without a copy
 * inside the bound, is made by the direct view instead. A call that fails
 * stops the hub for the rest of the tick (`hub-tick.ts`), so every later
 * read is direct too, and the tick's receipt says since when and why
 * (`TickReceipt.hub`): the tick plans from the same facts either way.
 */
import { ok } from "../../shared/outcome.ts";
import { originRepo, repoOfName } from "../../shared/outbound/github-scope.ts";
import { currentMs } from "../../shared/time.ts";
import { HUB_READ_TARGETS, type HubHeld, type HubTick } from "./hub-tick.ts";
import { FRESHNESS_BOUND_MS, type Fact, type WorldView } from "./world-view.ts";

/** A repository's own facts as the hub holds them. */
interface RepositoryFacts {
  slug: string;
  defaultBranch: string;
}

/** The repository facts of a held `repo` target; null when one is missing or malformed. */
function repositoryFacts(held: HubHeld | null): RepositoryFacts | null {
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
  return { slug, defaultBranch };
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
): Map<string, Promise<RepositoryFacts | null>> {
  const held = new Map<string, Promise<RepositoryFacts | null>>();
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

/**
 * The hub's world view over `hub`, the direct view `direct` making every
 * read the hub does not answer; `slugOf` names the repository a checkout
 * is, from its remote. The repositories of `paths`, the tick's checkouts,
 * are asked together at the first checkout's read; another one alone.
 */
export function hubWorldView(
  direct: WorldView,
  hub: Pick<HubTick, "read">,
  paths: readonly string[],
  slugOf: (path: string) => string | null = (path) =>
    repoOfName(process.env.GH_REPO) ?? originRepo(path),
): WorldView {
  let repositories: Map<string, Promise<RepositoryFacts | null>> | undefined;
  const repository = (slug: string) => {
    const name = slug.toLowerCase();
    repositories ??= readRepositories(hub, [
      ...new Set(paths.flatMap((path) => slugOf(path)?.toLowerCase() ?? [])),
    ]);
    let held = repositories.get(name);
    if (held === undefined) {
      held = readRepositories(hub, [name]).get(
        name,
      ) as Promise<RepositoryFacts | null>;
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
    configuration: (path, repo) => direct.configuration(path, repo),
    gatherQueues: (opened, context) => direct.gatherQueues(opened, context),
    tracker: (request) => direct.tracker(request),
    forge: (request) => direct.forge(request),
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
): ((direct: WorldView) => WorldView) | undefined {
  return hub === undefined
    ? undefined
    : (direct) => hubWorldView(direct, hub, paths);
}
