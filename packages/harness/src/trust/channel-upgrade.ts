// Scope: `jig upgrade` without a folder: which release comes next on this
// machine, and its files in a folder beside the running set. Everything is
// read and checked before the switch begins (switch/change.ts).
import { dirname } from "node:path";
import type { InstallPlace } from "../install.ts";
import type { InstallationRecord } from "../record.ts";
import { declined, ok, type Outcome } from "../refusal.ts";
import type { Changed } from "../switch/change.ts";
import { setProblem } from "../switch/stage.ts";
import { notNewer } from "./believe.ts";
import { wantedList } from "./check.ts";
import { clearDownloads, withDownloaded } from "./fetch-release.ts";
import { remember } from "./remember.ts";
import { type Channel, type Known, readKnown } from "./seen.ts";

/** What `jig upgrade` is asked for. */
export interface ChannelRequest {
  readonly sequence?: number | undefined;
  /** The channel to follow from now on. */
  readonly channel?: Channel | undefined;
}

/** What came of it: a switch, or the same release as before, with the reason. */
export type Upgraded =
  | { readonly did: "switched"; readonly changed: Changed }
  | {
      readonly did: "stayed";
      readonly why: string;
      readonly changed: Changed;
    };

function followed(
  place: InstallPlace,
  before: InstallationRecord,
): Outcome<Known> {
  const known = readKnown(place.home, place.caller, before);
  if (!known.ok) return known;
  return known.value === undefined
    ? declined(
        "this installation follows no channel of Jig's, since it was made with a key of its own. Give a release folder: jig upgrade --release <folder>",
      )
    : ok(known.value);
}

/** Why the release in force stays, or undefined. A release that a way back left comes again only by its number. */
function staysFor(
  before: InstallationRecord,
  { sequence, digest }: { readonly sequence: number; readonly digest: string },
  channel: Channel,
  isAskedFor: boolean,
): string | undefined {
  if (digest === before.manifest.digest)
    return `release ${sequence} is installed${isAskedFor ? "" : ` and is the newest on the channel ${channel}`}`;
  return before.left === sequence && !isAskedFor
    ? `release ${sequence} is the newest on the channel ${channel}, and jig rollback left it. To install it again, name it: jig upgrade ${sequence}`
    : undefined;
}

/** The installed release stays. What is beside it is repaired, from a new download when its own files are damaged. */
async function stay(
  why: string,
  isInForce: boolean,
  before: InstallationRecord,
  { home, caller, running }: InstallPlace,
  steps: {
    readonly install: (folder: string) => Promise<Outcome<Changed>>;
    readonly downloaded: () => Promise<Outcome<Changed>>;
    readonly follow: () => Promise<Outcome<unknown>> | undefined;
  },
): Promise<Outcome<Upgraded>> {
  await clearDownloads(home);
  const isWhole =
    setProblem(before, before.trustedKey, {
      caller,
      platform: running.platform,
    }) === undefined;
  const again = await (isWhole || !isInForce
    ? steps.install(dirname(before.manifest.path))
    : steps.downloaded());
  if (!again.ok)
    return isInForce
      ? again
      : { ...again, reason: `${why}. Until then: ${again.reason}` };
  const moved = await steps.follow();
  return moved?.ok === false
    ? moved
    : ok({ did: "stayed", why, changed: again.value });
}

/** Downloads the release that `request` asks for and has `install` switch to it. The one in force goes through `install` as well, which repairs what is beside it and takes what was asked for it. */
export async function upgradeFromChannel(
  request: ChannelRequest,
  before: InstallationRecord,
  place: InstallPlace,
  install: (folder: string) => Promise<Outcome<Changed>>,
): Promise<Outcome<Upgraded>> {
  const known = followed(place, before);
  if (!known.ok) return known;
  const { home, caller, running } = place;
  const at = { home, caller, record: before };
  const channel = request.channel ?? known.value.seen.channel;
  const list = await wantedList({ channel, sequence: request.sequence }, at);
  if (!list.ok) return list;
  const { release, manifest, bytes } = list.value;
  const why = staysFor(
    before,
    release,
    channel,
    request.sequence !== undefined,
  );
  // From now on only when nothing was turned down: a refusal changes nothing.
  const follow = () =>
    channel === known.value.seen.channel
      ? undefined
      : remember(at, (each) =>
          ok({ ...each, seen: { ...each.seen, channel } }),
        );
  const downloaded = () =>
    withDownloaded(
      { home, platform: running.platform, installed: before.harness },
      { bytes, manifest },
      install,
    );
  if (why !== undefined) {
    const isInForce = release.digest === before.manifest.digest;
    return stay(why, isInForce, before, place, { install, downloaded, follow });
  }
  if (release.sequence <= before.sequence) {
    // Read again: a key change may have come with this list.
    const learnt = followed(place, before);
    return learnt.ok
      ? notNewer(release.sequence, before, learnt.value)
      : learnt;
  }
  const changed = await downloaded();
  if (!changed.ok) return changed;
  const moved = await follow();
  if (moved?.ok === false)
    process.stderr.write(
      `jig: this machine still follows the channel ${known.value.seen.channel}: ${moved.reason}\n`,
    );
  return ok({ did: "switched", changed: changed.value });
}
