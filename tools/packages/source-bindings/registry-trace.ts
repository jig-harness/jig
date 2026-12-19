// Scope: the steps that show, on a disposable GitHub repository, what the
// registry adapter relies on: rules nobody may bypass, a first activation
// that one of two contenders wins, a conditional update that being a
// fast-forward does not satisfy, and the refusal of every move that would
// rewrite or delete the branch, an administrator's included. Each request
// goes through the adapter's governed transport, and the trace keeps it.
import {
  type Fields,
  fieldsOf,
} from "../../../packages/hub/src/adapters/source-bindings/answer-fields.ts";
import { registryError } from "../../../packages/hub/src/adapters/source-bindings/github-calls.ts";
import { GitHubRefStore } from "../../../packages/hub/src/adapters/source-bindings/github-ref-store.ts";
import {
  type ConfiguredRegistry,
  instantMs,
} from "../../../packages/hub/src/adapters/source-bindings/registry-configuration.ts";
import type { VerifiedBinding } from "../../../packages/hub/src/core/source-bindings/binding.ts";
import {
  type BranchProtection,
  RegistryOperationError,
} from "../../../packages/hub/src/core/source-bindings/git-ref-store.ts";
import {
  isRefusal,
  messageOf,
} from "../../../packages/hub/src/core/source-bindings/refusals.ts";
import { createSourceBindings } from "../../../packages/hub/src/core/source-bindings/service.ts";
import type { RepositorySubject } from "../../../packages/hub/src/core/source-bindings/subjects.ts";
import type { githubFetchTransport } from "../../../plugin/shared/outbound/github-fetch.ts";
import { type Fetch, type TracedRequest, tracing } from "./trace-requests.ts";

type Transport = ReturnType<typeof githubFetchTransport>;

export interface TraceTarget {
  owner: string;
  repository: string;
  branch: string;
}

/** What a step saw, and whether GitHub behaved as the step expects. */
interface Shown {
  held: boolean;
  found: Fields;
}

interface TracedStep extends Shown {
  step: string;
  expected: string;
  requests: TracedRequest[];
}

export interface RegistryTrace {
  recordedAt: string;
  repository: string;
  branch: string;
  /** Every step ran and behaved as expected. */
  held: boolean;
  steps: TracedStep[];
}

/** What every step works with. */
interface Run {
  target: TraceTarget;
  registry: ConfiguredRegistry;
  connection: { api: Transport; nowMs: () => number };
  /** Names this run's subjects and files, which no other run used. */
  id: string;
  /** Sends one request of the recorder's own to the repository. */
  send: (
    method: string,
    route: string,
    body?: Fields,
  ) => ReturnType<Transport["rest"]>;
}

interface Step {
  name: string;
  expected: string;
  run: (run: Run) => Promise<Shown>;
}

const CALL_TIMEOUT_MS = 10_000;
const RULES = ["deletion", "non_fast_forward"];
/** The failure classes that say GitHub decided against a request. */
const REFUSALS = ["invalid", "unauthorized"];
const RULESET_FIELDS = [
  "name",
  "target",
  "enforcement",
  "bypass_actors",
  "conditions",
  "rules",
];
/** The built-in admin role, allowed past every rule of a ruleset. */
const ADMINS_MAY_BYPASS = {
  actor_id: 5,
  actor_type: "RepositoryRole",
  bypass_mode: "always",
};

const isProtected = (protection: BranchProtection) =>
  protection.deletionBlocked && protection.nonFastForwardBlocked;
const isUnprotected = (protection: BranchProtection) =>
  !protection.deletionBlocked && !protection.nonFastForwardBlocked;

const storeOf = (run: Run) =>
  new GitHubRefStore({ ...run.connection, registry: run.registry });
const serviceOf = (run: Run, store = storeOf(run)) =>
  createSourceBindings({
    store,
    location: run.registry.location,
    nowMs: run.connection.nowMs,
  });
const subjectOf = ({ registry, id }: Run, name: string): RepositorySubject => ({
  kind: "repository",
  forgeId: registry.location.forgeId,
  ownerId: registry.location.ownerId,
  repoId: `${id}-${name}`,
});

/** The JSON GitHub answers a route of the repository with. */
async function read(run: Run, route: string): Promise<unknown> {
  const called = await run.send("GET", route);
  if (!called.ok) throw registryError(called.failure, `reading ${route}`);
  return JSON.parse(called.value.body);
}

/** Sends a request that must succeed. */
async function sent(
  run: Run,
  what: string,
  ...request: Parameters<Run["send"]>
): Promise<void> {
  const called = await run.send(...request);
  if (!called.ok) throw registryError(called.failure, what);
}

/** Whether GitHub refused a request; an error when it did not answer it. */
async function refusedBy(
  run: Run,
  method: string,
  route: string,
  body?: Fields,
): Promise<boolean> {
  const called = await run.send(method, route, body);
  if (called.ok) return false;
  if (REFUSALS.includes(called.failure.code)) return true;
  throw registryError(called.failure, `sending ${method} ${route}`);
}

async function protect(run: Run): Promise<Shown> {
  const { branch } = run.target;
  const store = storeOf(run);
  const before = await store.protection(branch);
  if (!isProtected(before))
    await sent(run, "creating the ruleset", "POST", "rulesets", {
      name: "Append-only registry branch",
      target: "branch",
      enforcement: "active",
      bypass_actors: [],
      conditions: {
        ref_name: { include: [`refs/heads/${branch}`], exclude: [] },
      },
      rules: RULES.map((type) => ({ type })),
    });
  const after = await store.protection(branch);
  let head = await store.readRef(branch);
  if (head === null) {
    const root = await store.writeCommit({
      parent: null,
      files: { "README.md": "Source bindings.\n" },
      message: "Start the registry",
      timeMs: run.connection.nowMs(),
    });
    await store.updateRef(branch, root, null);
    head = await store.readRef(branch);
  }
  return {
    held: isProtected(after) && head !== null,
    found: { before, after, head },
  };
}

async function activateFirst(run: Run): Promise<Shown> {
  const subject = subjectOf(run, "first");
  const before = await serviceOf(run).verify(subject);
  const activated = await serviceOf(run).activate(subject, {
    instanceId: "trace-a",
    unresolvedSends: 0,
  });
  const after = await serviceOf(run).verify(subject);
  const absent =
    !isRefusal(before) &&
    before.mode === "unmanaged" &&
    before.proof === "verified-absence";
  const managed =
    !isRefusal(after) &&
    after.mode === "managed" &&
    after.pinnedInstanceId === "trace-a";
  return {
    held: absent && !isRefusal(activated) && managed,
    found: { before, activated, after },
  };
}

/** A store whose update waits until the other contender has one to send too. */
class Contender extends GitHubRefStore {
  readonly #met: () => Promise<void>;

  constructor(run: Run, met: () => Promise<void>) {
    super({ ...run.connection, registry: run.registry });
    this.#met = met;
  }

  override async updateRef(
    branch: string,
    newOid: string,
    expectedOldOid: string | null,
  ): Promise<"updated" | "conflict"> {
    await this.#met();
    return super.updateRef(branch, newOid, expectedOldOid);
  }
}

async function contend(run: Run): Promise<Shown> {
  const subject = subjectOf(run, "contended");
  const contenders = ["trace-a", "trace-b"];
  const { promise, resolve } = Promise.withResolvers<void>();
  let waiting = contenders.length;
  const met = () => {
    waiting -= 1;
    if (waiting === 0) resolve();
    return promise;
  };
  const results = await Promise.all(
    contenders.map((instanceId) =>
      serviceOf(run, new Contender(run, met))
        .activate(subject, { instanceId, unresolvedSends: 0 })
        // One that ends without an update must not leave the other waiting.
        .finally(resolve),
    ),
  );
  const winners = results.filter(
    (result): result is VerifiedBinding => !isRefusal(result),
  );
  const [loser] = results.filter(isRefusal);
  const [winner] = winners;
  return {
    held:
      winners.length === 1 &&
      winner?.mode === "managed" &&
      loser?.status === 409 &&
      loser.observed?.mode === "managed" &&
      loser.observed.pinnedInstanceId === winner.pinnedInstanceId,
    found: { results },
  };
}

async function updateFromStale(run: Run): Promise<Shown> {
  const { branch } = run.target;
  const store = storeOf(run);
  const write = (parent: string | null, text: string) =>
    store.writeCommit({
      parent,
      files: { [`trace/${run.id}.txt`]: text },
      message: `Trace ${run.id}: ${text}`,
      timeMs: run.connection.nowMs(),
    });
  const head = await store.readRef(branch);
  const next = await write(head, "next\n");
  const last = await write(next, "last\n");
  const update = await store.updateRef(branch, next, head);
  const stale = await store.updateRef(branch, last, head);
  const after = await store.readRef(branch);
  return {
    held: update === "updated" && stale === "conflict" && after === next,
    found: { head, next, last, update, stale, after },
  };
}

async function rewriteAsAdmin(run: Run): Promise<Shown> {
  const { branch } = run.target;
  const route = `git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
  const store = storeOf(run);
  const repository = fieldsOf(await read(run, ""));
  const admin = fieldsOf(repository?.permissions)?.admin === true;
  const head = (await store.readRef(branch)) ?? "";
  const [older = head] = (await store.readCommit(head)).parents;
  const force = { sha: older, force: true };
  const forceRefused = await refusedBy(run, "PATCH", route, force);
  const afterForce = await store.readRef(branch);
  const deletionRefused = await refusedBy(run, "DELETE", route);
  const afterDeletion = await store.readRef(branch);
  return {
    held:
      admin &&
      older !== head &&
      forceRefused &&
      deletionRefused &&
      afterForce === head &&
      afterDeletion === head,
    found: {
      admin,
      head,
      older,
      forceRefused,
      afterForce,
      deletionRefused,
      afterDeletion,
    },
  };
}

/** The one ruleset of the repository's own that both rules on the branch come from. */
async function rulesetOf(run: Run): Promise<number> {
  const route = `rules/branches/${encodeURIComponent(run.target.branch)}?per_page=100`;
  const listed = await read(run, route);
  const rules = (Array.isArray(listed) ? listed : [])
    .map((rule) => fieldsOf(rule) ?? {})
    .filter(({ type }) => RULES.includes(String(type)));
  const ids = new Set(rules.map(({ ruleset_id }) => ruleset_id));
  const [id] = ids;
  if (
    ids.size !== 1 ||
    typeof id !== "number" ||
    rules.some((rule) => rule.ruleset_source_type !== "Repository")
  )
    throw new RegistryOperationError(
      "the branch's rules must come from one ruleset of the repository's own",
    );
  return id;
}

async function letAdminsBypass(run: Run): Promise<Shown> {
  const { branch } = run.target;
  const store = storeOf(run);
  const route = `rulesets/${await rulesetOf(run)}`;
  const before = fieldsOf(await read(run, route)) ?? {};
  const definition = Object.fromEntries(
    RULESET_FIELDS.map((name) => [name, before[name]]),
  );
  let during: BranchProtection | null = null;
  let edited: Fields | null = null;
  try {
    await sent(run, "letting administrators bypass", "PUT", route, {
      ...definition,
      bypass_actors: [ADMINS_MAY_BYPASS],
    });
    edited = fieldsOf(await read(run, route));
    during = await store.protection(branch);
  } finally {
    // Whatever else failed, that the ruleset was left open is what to act on.
    await sent(
      run,
      `restoring ${route}, which still lets administrators bypass it: set it back by hand`,
      "PUT",
      route,
      definition,
    );
  }
  const after = await store.protection(branch);
  return {
    held:
      during !== null &&
      isUnprotected(during) &&
      instantMs(edited?.updated_at) !== instantMs(before.updated_at) &&
      isProtected(after),
    found: {
      updatedAt: before.updated_at,
      during,
      editedAt: edited?.updated_at,
      after,
    },
  };
}

export const STEPS: readonly Step[] = [
  {
    name: "Protect the branch",
    expected:
      "a ruleset that blocks deletion and non-fast-forward updates, with nobody allowed to bypass it, is created when none applies, and the adapter reports the branch as protected",
    run: protect,
  },
  {
    name: "Activate a subject for the first time",
    expected:
      "the subject is verified absent, then managed by the instance that activated it",
    run: activateFirst,
  },
  {
    name: "Activate one subject from two contenders that both verified it absent",
    expected: "one wins, and the other is refused and shown the winner",
    run: contend,
  },
  {
    name: "Update the branch from a commit it no longer holds",
    expected:
      "the update is refused although each move is a fast-forward, and the branch stays",
    run: updateFromStale,
  },
  {
    name: "Force the branch back, and delete it, as an administrator",
    expected: "both are refused, and the branch stays",
    run: rewriteAsAdmin,
  },
  {
    name: "Let administrators bypass the ruleset, then take it back",
    expected:
      "the ruleset's updated_at changes and the adapter reports no protection, until the ruleset is restored",
    run: letAdminsBypass,
  },
];

/** Runs a step; one that throws did not hold. */
async function shown(run: () => Promise<Shown>): Promise<Shown> {
  try {
    return await run();
  } catch (error) {
    return { held: false, found: { error: messageOf(error) } };
  }
}

/** Runs every step in order, up to the first that does not behave as expected. */
export async function recordRegistryTrace(options: {
  target: TraceTarget;
  registry: ConfiguredRegistry;
  fetch: Fetch;
  /** The governed transport over a `fetch`. */
  transport: (fetch: Fetch) => Transport;
  nowMs: () => number;
  /** Told each step as it ends. */
  told: (step: TracedStep) => void;
}): Promise<RegistryTrace> {
  const { target, registry, nowMs } = options;
  const requests: TracedRequest[] = [];
  const api = options.transport(tracing(options.fetch, requests));
  const slug = `repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}`;
  const run: Run = {
    target,
    registry,
    connection: { api, nowMs },
    id: crypto.randomUUID(),
    send: (method, route, body) =>
      api.rest({
        method,
        path: route === "" ? slug : `${slug}/${route}`,
        signal: new AbortController().signal,
        deadlineAt: nowMs() + CALL_TIMEOUT_MS,
        ...(body === undefined ? {} : { body }),
      }),
  };
  const recordedAt = Temporal.Instant.fromEpochMilliseconds(nowMs());
  const steps: TracedStep[] = [];
  for (const { name, expected, run: perform } of STEPS) {
    const result = await shown(() => perform(run));
    const step = { step: name, expected, ...result };
    steps.push({ ...step, requests: requests.splice(0) });
    options.told(steps.at(-1) as TracedStep);
    if (!result.held) break;
  }
  return {
    recordedAt: recordedAt.toString({ smallestUnit: "second" }),
    repository: target.repository,
    branch: target.branch,
    held: steps.length === STEPS.length && steps.every(({ held }) => held),
    steps,
  };
}
