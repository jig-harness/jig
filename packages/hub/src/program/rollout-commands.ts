// Scope: the administrator's rollout commands as the administration socket runs
// them. Each names its caller, and the storage decides and records it. None of
// them installs a package: the operator's own scripts do that.
import { randomBytes } from "node:crypto";
import type { RolloutOptions } from "../rollout/host-handlers.ts";
import { emptyStatus, statusOf } from "../rollout/status.ts";
import type { Decision } from "../storage/connection.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import {
  type Input,
  integer,
  InvalidCommand,
  RefusedCommand,
  text,
} from "./administration-input.ts";
import type { ProvisionConfig } from "./config.ts";

const HOUR = 3_600_000;

/** What the configuration says about rolling upgrades, if it takes part. */
export const rolloutOptions = (
  { rollout: trust, compatiblePackageDigests: named }: ProvisionConfig,
  hubDigest: string,
): RolloutOptions | undefined =>
  trust && {
    trust,
    hubDigest,
    compatible: new Set(named.map((digest) => `sha256:${digest}`)),
  };

const LOGGED = 50;

type Hub = Pick<
  RecoveredHubStorage,
  | "abortHandover"
  | "addRolloutFiles"
  | "finishRollout"
  | "pauseRollout"
  | "prepareHandover"
  | "quarantine"
  | "releaseSwitch"
  | "reserveHosts"
  | "resumeRollout"
  | "rolloutAudit"
  | "rolloutSnapshot"
  | "startRollout"
>;

interface Acting {
  readonly hub: Hub;
  readonly input: Input;
  readonly actor: string;
  readonly rollout: RolloutOptions;
}

function names(input: Input, field: string): readonly string[] {
  const value = input[field];
  if (
    !Array.isArray(value) ||
    value.length > 200 ||
    !value.every(
      (name) => typeof name === "string" && name && name.length <= 256,
    )
  )
    throw new InvalidCommand(`invalid ${field}`);
  return value;
}

/** What a decision answers, without the storage's own marks. */
function decided(result: Decision) {
  if (result.ok) {
    const { ok: _ok, changed: _changed, ...value } = result;
    return value;
  }
  if ("reason" in result && typeof result.reason === "string")
    throw new RefusedCommand(result.code, result.reason);
  throw new RefusedCommand(
    result.code,
    result.code === "busy"
      ? "the Hub is busy, so try again"
      : "the Hub cannot decide now",
  );
}

const forHours = (input: Input) => integer(input, "hours", 24 * 30) * HOUR;

const actions: Readonly<
  Record<string, (acting: Acting) => Decision | Promise<Decision>>
> = {
  add: ({ hub, input, actor, rollout }) => {
    if (!Array.isArray(input.files) || input.files.length > 64)
      throw new InvalidCommand("name between 1 and 64 files");
    return hub.addRolloutFiles({ ...rollout, files: input.files, actor });
  },
  start: ({ hub, input, actor, rollout }) =>
    hub.startRollout({
      actor,
      trust: rollout.trust,
      transitionId: text(input, "transitionId"),
      approvedForMs: forHours(input),
      maxUnavailable: integer(input, "maxUnavailable", 200),
    }),
  reserve: ({ hub, input, actor, rollout }) =>
    hub.reserveHosts({
      actor,
      trust: rollout.trust,
      reservationId: randomBytes(16).toString("hex"),
      toStep: text(input, "step"),
      hostIds: names(input, "hosts"),
      announcedPause: input.announcedPause === true,
    }),
  "prepare-hub": ({ hub, input, actor, rollout }) =>
    hub.prepareHandover({
      actor,
      trust: rollout.trust,
      handoverId: randomBytes(16).toString("hex"),
      toStep: text(input, "step"),
    }),
  "abort-hub": ({ hub, actor }) => hub.abortHandover({ actor }),
  pause: ({ hub, input, actor }) =>
    hub.pauseRollout({ actor, because: text(input, "because") }),
  resume: ({ hub, input, actor }) =>
    hub.resumeRollout({
      actor,
      because: text(input, "because"),
      approvedForMs: forHours(input),
    }),
  "release-host": ({ hub, input, actor }) =>
    hub.releaseSwitch({ actor, hostId: text(input, "hostId") }),
  finish: ({ hub, input, actor, rollout }) =>
    hub.finishRollout({
      actor,
      leave: names(input, "leave"),
      compatible: rollout.compatible,
    }),
};

/** What moves packages waits until the Hub is out of its quarantine. */
const MOVES = new Set(["start", "reserve", "prepare-hub"]);

export type RolloutCommands = (input: Input) => Promise<unknown>;

export function createRolloutCommands(
  hub: Hub,
  rollout: RolloutOptions | undefined,
  hubDigest: string,
): RolloutCommands {
  return async (input) => {
    const action = text(input, "action");
    if (action === "status") {
      const snapshot = hub.rolloutSnapshot();
      return snapshot
        ? statusOf(snapshot)
        : emptyStatus(hubDigest, rollout !== undefined);
    }
    if (action === "log") return hub.rolloutAudit(LOGGED);
    const run = Object.hasOwn(actions, action) ? actions[action] : undefined;
    if (!run) throw new InvalidCommand("unknown rollout command");
    if (!rollout)
      throw new RefusedCommand(
        "not-configured",
        // The rules of a rollout under way are stored, so they still hold.
        hub.rolloutSnapshot()?.transition
          ? "a rollout is under way, so put `rollout` back in the configuration and end it with finish"
          : "no release key is configured, so this Hub takes part in no rollout",
      );
    if (MOVES.has(action) && hub.quarantine().active)
      throw new RefusedCommand(
        "quarantine-active",
        "the Hub is still in its recovery quarantine",
      );
    return decided(
      await run({ hub, input, rollout, actor: text(input, "actor") }),
    );
  };
}
