// Scope: the operator's `give-back` and `take-back` commands (OP-ID-11): hand a
// repository to another dispatcher and take it again. The Hub first stops
// offering its items, then waits for or stops what runs, and only then ends the
// binding, so it never says "given back" while it may still act there.
import {
  type GiveBackState,
  giveBackStopId,
  type LeftOpen,
  type OpenSourceWork,
  type RecoveredHubStorage,
} from "../storage/index.ts";
import { RefusedCommand } from "./administration-input.ts";
import type {
  NamedSource,
  SourceBindingOptions,
} from "./source-binding-commands.ts";
import { GITHUB_FORGE } from "./sources-config.ts";

type Repository = Parameters<RecoveredHubStorage["leftOpen"]>[0];
type NamedRepository = NamedSource & { readonly subject: Repository };

interface SourceNow {
  readonly source: string;
  readonly state: string;
  readonly authorityGeneration: number | undefined;
}

export interface GiveBack extends SourceNow {
  /** Whether the command did anything. */
  readonly changed: boolean;
  /** What still runs, while the state is `giving-back`. */
  readonly waitsFor?: readonly OpenSourceWork[];
  /** Which give-back that is. Whoever asks again names it, so that the answer
   * is about this one and no other begins. */
  readonly handoff?: number;
  /** What the other dispatcher finds, once the state is `given-back`. */
  readonly leftOpen?: {
    readonly [Kind in keyof LeftOpen]: readonly {
      readonly url: string;
      readonly title: string | null;
    }[];
  };
}

/** What an operator does who binds a source that is or was given back. */
export const takeBackHint = (source: string, state: GiveBackState) =>
  state === "giving-back"
    ? `${source} is being given back to another dispatcher. To call that off, run: main.js take-back <configuration> ${source}`
    : `${source} was given back to another dispatcher. Stop that one there, then run: main.js take-back <configuration> ${source} --other-stopped`;

export const waitingLine = ({ source, waitsFor = [] }: GiveBack) =>
  `${source} gets no new work. Waiting for ${
    waitsFor.map(({ kind, workId }) => `${kind} ${workId}`).join(", ") ||
    "the last work to settle"
  }`;

const calledOff = (source: string) =>
  new RefusedCommand(
    "called-off",
    `the give-back of ${source} that this command waited for was called off with take-back. The command began no other one`,
  );

export function createGiveBack({
  config,
  storage,
  instanceId,
  nowMs,
  sourceOf,
  stored,
  now,
  decided,
  bind,
}: Pick<SourceBindingOptions, "config" | "storage" | "instanceId" | "nowMs"> & {
  /** A configured source whose binding is in the store, or a refusal. */
  readonly sourceOf: (name: string) => NamedSource;
  readonly stored: (
    named: NamedSource,
  ) => ReturnType<RecoveredHubStorage["storedSource"]>;
  readonly now: (named: NamedSource) => SourceNow;
  readonly decided: (
    named: NamedSource,
    decision: ReturnType<RecoveredHubStorage["removeSource"]>,
  ) => Promise<void>;
  readonly bind: (named: NamedSource, actor: string) => Promise<void>;
}) {
  function repositoryOf(name: string): NamedRepository {
    const { subject, ...named } = sourceOf(name);
    if (subject.kind !== "repository" || subject.forgeId !== GITHUB_FORGE)
      throw new RefusedCommand(
        "not-a-repository",
        "name a repository as <owner>/<repository>. The binding of a team ends with bind-source <configuration> remove",
      );
    return { ...named, subject };
  }

  const openWork = ({ subject }: NamedRepository) =>
    storage.openSourceWork(subject, nowMs(), storage.fence.recoveryEpoch);

  /** Links to what stays open, as the Hub last read it. */
  function leftOpen({ source, subject }: NamedRepository) {
    const found = storage.leftOpen(subject, config.github?.pickupLabel);
    const links = (path: string, items: LeftOpen["issues"]) =>
      items.map(({ number, title }) => ({
        url: `https://${GITHUB_FORGE}/${source}/${path}/${number}`,
        title,
      }));
    return {
      pullRequests: links("pull", found.pullRequests),
      issues: links("issues", found.issues),
    };
  }

  const givenBack = (named: NamedRepository, changed: boolean): GiveBack => ({
    ...now(named),
    changed,
    leftOpen: leftOpen(named),
  });

  /** `take-back` can run between any two decisions of a give-back. */
  function requireInForce(named: NamedRepository, handoff: number | undefined) {
    if (handoff === undefined || stored(named)?.handoff !== handoff)
      throw calledOff(named.source);
    return handoff;
  }

  /** Stop every attempt that still runs. Nothing can start any more, so each
   * later call finds the same ones or fewer. */
  async function stopAttempts(
    named: NamedRepository,
    actor: string,
    handoff: number,
  ) {
    const { subject } = named;
    for (const { kind, workId } of openWork(named)) {
      if (kind !== "attempt") continue;
      requireInForce(named, handoff);
      const stopped = await storage.recordWorkControl({
        requestId: giveBackStopId(subject, handoff, workId),
        target: workId,
        action: "stop",
        actor,
        revision: 1,
      });
      // Another operator who ran the command stopped it already.
      if (!stopped.ok && stopped.code !== "revision-conflict")
        await decided(named, Promise.resolve(stopped));
    }
  }

  return {
    /** Begin or go on with a give-back. With `watched`, only go on with that
     * one. */
    async giveBack(
      name: string,
      actor: string,
      stop: boolean,
      watched?: number,
    ): Promise<GiveBack> {
      const named = repositoryOf(name);
      const { subject } = named;
      if (watched !== undefined) requireInForce(named, watched);
      const before = stored(named)?.giveBack;
      if (before === "given-back") return givenBack(named, false);
      if (!before)
        await decided(named, storage.markGiveBack({ subject, actor }, true));
      const handoff = requireInForce(named, stored(named)?.handoff);
      if (stop) await stopAttempts(named, actor, handoff);
      requireInForce(named, handoff);
      const waitsFor = openWork(named);
      if (waitsFor.length)
        return {
          ...now(named),
          changed: before === undefined,
          waitsFor,
          handoff,
        };
      const ended = await storage.removeSource({
        subject,
        instanceId,
        actor,
        handoff,
      });
      if (!ended.ok && ended.code === "stale-revision")
        throw calledOff(named.source);
      await decided(named, Promise.resolve(ended));
      return givenBack(named, true);
    },

    async takeBack(name: string, actor: string, otherStopped: boolean) {
      const named = repositoryOf(name);
      const { subject } = named;
      const { giveBack, record } = stored(named) ?? {};
      if (!record)
        throw new RefusedCommand(
          "not-bound",
          `${named.source} was never bound here. Run: main.js bind-source <configuration> bind ${named.source}`,
        );
      if (record.mode === "managed" && !giveBack) {
        // An earlier call may have ended before it lifted them.
        await decided(named, storage.releaseGiveBackStops(subject));
        return { ...now(named), changed: false };
      }
      // Until it was given back, no other dispatcher was told to start.
      const isEarly = giveBack === "giving-back";
      if (!isEarly && !otherStopped)
        throw new RefusedCommand(
          "other-dispatcher",
          `another dispatcher may work on ${named.source}, and this Hub cannot see whether it does. Stop it there and let its work end, then add --other-stopped`,
        );
      // Once it is called off, a give-back that still runs records no stop.
      if (isEarly)
        await decided(named, storage.markGiveBack({ subject, actor }, false));
      await decided(named, storage.releaseGiveBackStops(subject));
      // The binding comes last: until then nothing is offered.
      if (!isEarly) await bind(named, actor);
      return { ...now(named), changed: true };
    },
  };
}
