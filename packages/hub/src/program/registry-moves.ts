// Scope: moving an owner's bindings from this Hub's store into the registry
// that the configuration names, and back (OP-ID-11). The running Hub decides
// which of the two answers, in one decision of its store. It never writes to a
// registry: the command line does that, with a token the Hub does not see.
import {
  followOn,
  type SourceHistory,
} from "../core/source-bindings/extension.ts";
import type { ModeRecord } from "../core/source-bindings/mode-record.ts";
import { isRefusal } from "../core/source-bindings/refusals.ts";
import type { SourceBindings } from "../core/source-bindings/service.ts";
import {
  type SourceSubject,
  subjectKey,
} from "../core/source-bindings/subjects.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { RefusedCommand } from "./administration-input.ts";
import {
  inNamedRegistry,
  namedRegistryId,
  type SourcesConfig,
} from "./sources-config.ts";

/** The registry that the configuration names for a source, for reading. */
export type RegistryOf = (
  subject: SourceSubject,
) => Pick<SourceBindings, "history"> | undefined;

/** What the command line has to bring into the registry. */
export interface CarryOver {
  readonly owner: string;
  /** The registry that this Hub reads, and no other, may be written. */
  readonly registry: string | undefined;
  readonly histories: readonly SourceHistory[];
  /** How many versions the registry lacked when the Hub looked. */
  readonly missing: number;
}

interface NamedSource {
  readonly subject: SourceSubject;
  readonly owner: string;
}

interface RegistryMoveOptions<Source extends NamedSource> {
  readonly config: SourcesConfig;
  readonly storage: Pick<
    RecoveredHubStorage,
    "storedHistories" | "moveToRegistry" | "moveFromRegistry"
  >;
  readonly instanceId: string;
  readonly registryOf: RegistryOf;
  readonly sources: readonly Source[];
  /** Report the decision as the other commands do. */
  readonly decided: (
    named: Source,
    decision: ReturnType<RecoveredHubStorage["bindSource"]>,
  ) => Promise<void>;
}

const LOOSEN = `Nothing outside this Hub then keeps a second Hub, or one restored from an old backup, away from these sources. To go on, run the command again with --without-outside-check`;

export function createRegistryMoves<Source extends NamedSource>({
  config,
  storage,
  instanceId,
  registryOf,
  sources,
  decided,
}: RegistryMoveOptions<Source>) {
  /** A source of the owner whose registry is named, so that it can be read. */
  function heldByRegistry(owner: string): readonly [Source, ...Source[]] {
    const [first, ...others] = sources.filter(
      (named) =>
        named.owner.toLowerCase() === owner.toLowerCase() &&
        inNamedRegistry(config, named.subject),
    );
    if (!first)
      throw new RefusedCommand(
        "registry-not-named",
        `the configuration names no registry for ${owner}. Name it in registries and restart the Hub first`,
      );
    return [first, ...others];
  }

  async function versionsOf(
    subject: SourceSubject,
  ): Promise<readonly ModeRecord[]> {
    const versions = await registryOf(subject)?.history(subject);
    if (versions && !isRefusal(versions)) return versions;
    throw new RefusedCommand(
      "registry-unread",
      `the registry could not be verified (${versions?.reason ?? "it is not named"}). Nothing was changed`,
    );
  }

  const disagrees = (what: string) =>
    new RefusedCommand("registry-disagrees", `${what}. Nothing was changed`);

  return {
    /** The registry answers for the owner from here on. The versions it lacks
     * are written after that, so a second run of the command completes one
     * that ended in between, and nothing is served until they are there. */
    async toRegistry(owner: string, actor: string): Promise<CarryOver> {
      const [named] = heldByRegistry(owner);
      const before = storage.storedHistories(named.subject);
      if (before.length === 0)
        throw new RefusedCommand(
          "not-found",
          `this Hub keeps no bindings of ${owner}`,
        );
      const held = new Map<string, readonly ModeRecord[]>();
      for (const { subject, records } of before) {
        const versions = await versionsOf(subject);
        if (!followOn(versions, records))
          throw disagrees(
            `the registry holds another history of ${subjectKey(subject)}`,
          );
        held.set(subjectKey(subject), versions);
      }
      await decided(named, storage.moveToRegistry(named.subject, actor));
      // The store takes no change from here on, so these are the last versions.
      const histories = storage.storedHistories(named.subject);
      const lacking = histories.map(
        ({ subject, records }) =>
          (followOn(held.get(subjectKey(subject)) ?? [], records) ?? records)
            .length,
      );
      return {
        owner: named.owner,
        registry: namedRegistryId(config, named.subject),
        histories,
        missing: lacking.reduce((sum, count) => sum + count, 0),
      };
    },

    /** The store answers for the owner again, once the configuration no longer
     * names the registry. */
    async fromRegistry(owner: string, actor: string, isAccepted: boolean) {
      const held = heldByRegistry(owner);
      const [named] = held;
      if (!isAccepted)
        throw new RefusedCommand("confirmation-required", LOOSEN);
      const subjects = new Map(
        [
          ...held.map(({ subject }) => subject),
          ...storage
            .storedHistories(named.subject)
            .map(({ subject }) => subject),
        ].map((subject) => [subjectKey(subject), subject]),
      );
      const histories: SourceHistory[] = [];
      for (const [key, subject] of subjects) {
        const records = await versionsOf(subject);
        const latest = records.at(-1);
        if (
          latest?.mode === "managed" &&
          latest.pinnedInstanceId !== instanceId
        )
          throw disagrees(`the registry binds ${key} to another Hub`);
        histories.push({ subject, records });
      }
      if (
        histories.every(({ records }) => records.length === 0) &&
        storage.storedHistories(named.subject).length === 0
      )
        throw new RefusedCommand(
          "not-found",
          `neither the registry nor this Hub holds a binding of ${owner}`,
        );
      await decided(named, storage.moveFromRegistry(histories, actor));
      return {
        owner: named.owner,
        next: `Remove the registry of ${named.owner} from registries and restart the Hub. Until then the registry still decides`,
      };
    },
  };
}
