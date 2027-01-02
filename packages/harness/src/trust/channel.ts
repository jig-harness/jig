// Scope: what a channel, a published release and a folder carried by hand say:
// the key changes, the withdrawals and a signed list. Addresses and sizes are
// decided here; what is believed is decided by the keys (keys.ts). Every
// download goes through the one bounded transport (clients/http.ts).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readRegularSync } from "../bounded.ts";
import { fetchBytes, streamDownload } from "../clients/http.ts";
import type { ReleasedFile } from "../manifest.ts";
import { declined, ok, type Outcome, refuse } from "../refusal.ts";
import type { Channel, Published } from "./seen.ts";
import { linesOf } from "./signed-line.ts";

const REPOSITORY = "jig-harness/jig";
const CHANNEL_HOST = "raw.githubusercontent.com";
/** Where a release is published, and where GitHub sends whoever asks for one of its files. A list that names another host is refused, whoever signed it. */
const FILE_HOSTS = [
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
];

export const KEY_CHANGES_FILE = "key-changes.jsonl";
export const WITHDRAWALS_FILE = "withdrawals.jsonl";
const LINES_MAX = 4 * 1024 * 1024;
const TEXT_MS = 60_000;
/** A program has about 100 megabytes: this allows a line of 100 kilobytes a second. */
const FILE_MS = 20 * 60_000;

/** The folder of a channel's branch that holds the list, the key changes and the withdrawals. */
const channelAddress = (channel: Channel, file: string): string =>
  `https://${CHANNEL_HOST}/${REPOSITORY}/${channel}/release/${file}`;

const releaseAddress = (sequence: number): string =>
  `https://github.com/${REPOSITORY}/releases/download/release-${sequence}/manifest.json`;

const text = (
  url: string,
  what: string,
  hosts: readonly string[],
): Promise<Outcome<Buffer>> => fetchBytes(url, false, TEXT_MS, what, hosts);

/** Both files of signed lines, as the channel shows them now. */
export async function publishedOn(
  channel: Channel,
): Promise<Outcome<Published>> {
  const at = async (file: string, what: string) => {
    const read = await text(channelAddress(channel, file), what, [
      CHANNEL_HOST,
    ]);
    return read.ok ? linesOf(read.value, what) : read;
  };
  // The withdrawals first: a key change that comes in between is then seen.
  const withdrawals = await at(
    WITHDRAWALS_FILE,
    `the withdrawals of the channel ${channel}`,
  );
  if (!withdrawals.ok) return withdrawals;
  const keyChanges = await at(
    KEY_CHANGES_FILE,
    `the key changes of the channel ${channel}`,
  );
  return keyChanges.ok
    ? ok({ keyChanges: keyChanges.value, withdrawals: withdrawals.value })
    : keyChanges;
}

export const newestList = (channel: Channel): Promise<Outcome<Buffer>> =>
  text(
    channelAddress(channel, "manifest.json"),
    `the newest release list of the channel ${channel}`,
    [CHANNEL_HOST],
  );

export const numberedList = (sequence: number): Promise<Outcome<Buffer>> =>
  text(releaseAddress(sequence), `the list of release ${sequence}`, FILE_HOSTS);

/** The signed lines beside a release that somebody carried here. Neither file has to be there. */
export function publishedIn(folder: string): Outcome<Published> {
  const at = (file: string): Outcome<readonly string[]> => {
    const path = join(folder, file);
    if (!existsSync(path)) return ok([]);
    const read = readRegularSync(
      path,
      `the release's ${file}`,
      LINES_MAX,
      true,
    );
    return read.ok
      ? linesOf(read.bytes, `the release's ${file}`)
      : declined(read.problem);
  };
  const keyChanges = at(KEY_CHANGES_FILE);
  if (!keyChanges.ok) return keyChanges;
  const withdrawals = at(WITHDRAWALS_FILE);
  return withdrawals.ok
    ? ok({ keyChanges: keyChanges.value, withdrawals: withdrawals.value })
    : withdrawals;
}

/** Downloads one file of a release to `path`. Its size is held to the list here; whoever unpacks it holds it to its digest. */
export async function downloadFile(
  file: ReleasedFile,
  path: string,
): Promise<Outcome<void>> {
  const { name, url, size } = file;
  if (url === undefined)
    return refuse(
      "dependency-unavailable",
      `the release does not say where ${name} is published, so it installs only from a folder: jig upgrade --release <folder>`,
    );
  const got = await streamDownload(
    url,
    path,
    false,
    FILE_MS,
    `${name} (${size} bytes in the signed list)`,
    FILE_HOSTS,
    size,
  );
  if (!got.ok) return got;
  return got.value === size
    ? ok(undefined)
    : declined(
        `${name} has ${got.value} bytes, and the signed list says ${size}`,
      );
}
