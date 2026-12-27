/**
 * Addresses: the name of one station of the execution line on one piece of
 * work, `station@repository#key` (`drive@jig-harness/jig#456`). An address
 * is derived from the records the station leaves, never declared
 * ([ADR-0014](../../docs/adr/ADR-0014-addresses-are-derived-and-requests-are-records.md)),
 * so nothing registers one and an address nobody holds is still valid.
 *
 * - **The station** is one of a closed list in code (`STATIONS`).
 * - **The repository** is `owner/name` as the forge writes it. On input the
 *   short name is accepted where the machine's dispatch file lists exactly
 *   one repository of that name, and it may be left out (`drive#456`) inside
 *   a checkout, which then names it.
 * - **The key** is the piece of work: a pull request's number for `drive`
 *   and `followup`, the tracker's item key for `pickup`. Some shells give `#`
 *   a meaning of their own, so the key is also taken as a second argument
 *   (`drive@jig 456`). A station whose work is the repository itself
 *   (`steward`) takes no key: its address is `steward@owner/name`.
 *   A host account is addressed as `account@host#name`.
 *
 * Parsing is pure and returns an `Outcome`: a malformed address, an unknown
 * station, a repository that names none or two, and a key not in its
 * tracker's or forge's form are each a failure with a reason that a usage
 * error prints; the reason for a malformed address or an unknown station
 * lists the valid stations. A tracker key's form belongs to the tracker
 * adapter, which this module does not import, so a caller passes the
 * check (`TrackerKeyForm`).
 */
import { isGithubRepositorySlug } from "./forge-logins.ts";
import { failed, ok, type Outcome } from "./outcome.ts";

/** What a station's key names: a tracker item, a pull request by its number, or nothing past the repository (`none`). */
export type StationKey = "item" | "pull-request" | "account" | "none";

/** The name of an account in the machine file and in a host account address. */
export const ACCOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** One station: what its key names, and what holding it means. */
export interface StationSpec {
  readonly key: StationKey;
  readonly meaning: string;
}

/**
 * The stations of the line that leave records keyed by a piece of work, in
 * the order a usage error lists them. The Jig Protocol's Addresses chapter
 * is generated from this table (`plugin/protocol/addresses.md`).
 */
export const STATIONS = {
  pickup: {
    key: "item",
    meaning:
      "The pick-up of a tracker item: held by the session that claimed the item to start its work",
  },
  drive: {
    key: "pull-request",
    meaning:
      "The drive of a pull request: the driver that runs its review rounds, whether a dispatched re-arm or takeover or one armed by hand",
  },
  followup: {
    key: "pull-request",
    meaning:
      "The follow-up of a merged pull request: the pass, a dispatcher's tick or a person's run, that settles what the merge still owes",
  },
  steward: {
    key: "none",
    meaning:
      "The steward of a repository: held by the judgment pass its owner host's dispatcher started for it, one at a time",
  },
  account: {
    key: "account",
    meaning:
      "A provider account on the local dispatcher host, addressed as account@host#name. The dispatcher reads credential requests on its next tick",
  },
} as const satisfies Record<string, StationSpec>;
export type Station = keyof typeof STATIONS;

const STATION_NAMES = Object.keys(STATIONS) as Station[];

/** An address resolved: its repository in full and its key in canonical form. */
export interface Address {
  station: Station;
  /** `owner/name`. */
  repo: string;
  /** A pull request's number in decimal, the tracker's canonical item key, or empty for a station that takes no key. */
  key: string;
}

/** An address as written: the repository as given, `null` where it was left out. */
export interface WrittenAddress {
  station: Station;
  repo: string | null;
  key: string;
}

/** A repository this machine knows: one its dispatch file lists. */
export interface KnownRepository {
  /** `owner/name`, or `null` where its checkout names no forge repository. */
  slug: string | null;
  path: string;
}

/** What a written repository resolves against. */
export interface RepositoryChoices {
  /** The repositories the machine's dispatch file lists. */
  known: readonly KnownRepository[];
  /** The repository of the checkout the command runs in; `null` outside one, or where it names no forge repository. */
  checkout: string | null;
}

/** A tracker's item key form: the key in canonical form, or `null` when it names no item of that tracker. */
export type TrackerKeyForm = (input: string) => string | null;

const SHORT_REPO = /^[A-Za-z0-9._-]+$/;
/** A key as written, before its station's form is checked: no whitespace, no separator. */
const RAW_KEY = /^[A-Za-z0-9#_.-]+$/;
const PR_NUMBER = /^#?([1-9][0-9]*)$/;

/** The valid stations, for a usage error. */
function stationList(): string {
  return STATION_NAMES.join(", ");
}

function isStation(value: string): value is Station {
  return Object.hasOwn(STATIONS, value);
}

const malformed = (input: string, why: string) =>
  failed(
    "malformed",
    `${JSON.stringify(input)} is not an address: ${why}. An address is station@owner/name#key (drive@jig-harness/jig#456); the stations are ${stationList()}`,
  );

/**
 * Split `input` into its parts. `second` is the key given as a second
 * argument, which an address that already names a key refuses.
 */
export function parseAddress(
  input: string,
  second?: string,
): Outcome<WrittenAddress, "malformed" | "unknown-station"> {
  const text = input.trim();
  const hash = text.indexOf("#");
  const head = hash < 0 ? text : text.slice(0, hash);
  const inline = hash < 0 ? null : text.slice(hash + 1);
  const at = head.indexOf("@");
  const station = at < 0 ? head : head.slice(0, at);
  const repo = at < 0 ? null : head.slice(at + 1);
  if (station === "") return malformed(input, "it names no station");
  if (!isStation(station))
    return failed(
      "unknown-station",
      `${JSON.stringify(station)} is not a station; the stations are ${stationList()}`,
    );
  if (station === "account" && repo !== "host")
    return malformed(
      input,
      "an account address has the form account@host#name",
    );
  if (repo !== null && !isGithubRepositorySlug(repo) && !SHORT_REPO.test(repo))
    return malformed(
      input,
      `${JSON.stringify(repo)} is not a repository (owner/name, or its name)`,
    );
  const key = writtenKey(input, station, inline, second);
  if (key.ok && station === "account" && !ACCOUNT_NAME.test(key.value))
    return malformed(
      input,
      `${JSON.stringify(key.value)} is not an account name`,
    );
  return key.ok ? ok({ station, repo, key: key.value }) : key;
}

/** The empty key of a station that names its repository alone; malformed when one was written. */
function noKey(
  input: string,
  station: Station,
  inline: string | null,
  second: string | undefined,
): Outcome<string, "malformed"> {
  return inline === null && second === undefined
    ? ok("")
    : malformed(
        input,
        `a ${station} address names its repository and no key (${station}@owner/name)`,
      );
}

/** The key an address names, inline (`inline`) or as a second argument (`second`); empty for a station that takes none. */
function writtenKey(
  input: string,
  station: Station,
  inline: string | null,
  second: string | undefined,
): Outcome<string, "malformed"> {
  if (inline !== null && second !== undefined)
    return malformed(input, "it names its key twice");
  if (STATIONS[station].key === "none")
    return noKey(input, station, inline, second);
  const key = (inline ?? second ?? "").trim();
  if (key === "") return malformed(input, "it names no key");
  if (!RAW_KEY.test(key))
    return malformed(input, `${JSON.stringify(key)} is not a key`);
  return ok(key);
}

/**
 * The repository a written one names, in full: an `owner/name` as it is; a
 * short name when the dispatch file lists exactly one repository of that
 * name; none, the checkout's.
 */
export function resolveRepository(
  written: string | null,
  choices: RepositoryChoices,
): Outcome<
  string,
  "unknown-repository" | "ambiguous-repository" | "no-repository"
> {
  if (written === null)
    return choices.checkout === null
      ? failed(
          "no-repository",
          "the address names no repository and this directory is in no checkout of one; write it as station@owner/name#key",
        )
      : ok(choices.checkout);
  if (isGithubRepositorySlug(written)) return ok(written);
  const named = [
    ...new Set(
      choices.known
        .map((r) => r.slug)
        .filter(
          (slug): slug is string =>
            slug !== null &&
            slug.split("/")[1]?.toLowerCase() === written.toLowerCase(),
        ),
    ),
  ];
  if (named.length === 1) return ok(named[0] as string);
  if (named.length > 1)
    return failed(
      "ambiguous-repository",
      `${written} names ${named.length} repositories the dispatch file lists (${named.join(", ")}); write the one you mean as owner/name`,
    );
  return failed(
    "unknown-repository",
    `the dispatch file lists no repository named ${written}; write it as owner/name`,
  );
}

/**
 * A key in its station's form: a pull request's number for `drive` and
 * `followup` (`456` or `#456`), the tracker's form for `pickup`, which
 * `tracker` checks (`null` when the tracker's form is not known here), and
 * empty for a station that takes none.
 */
export function checkKey(
  station: Station,
  key: string,
  tracker: TrackerKeyForm | null,
): Outcome<string, "malformed-key"> {
  if (STATIONS[station].key === "none") return ok("");
  if (station === "account")
    return ACCOUNT_NAME.test(key)
      ? ok(key)
      : failed(
          "malformed-key",
          `${JSON.stringify(key)} is not an account name`,
        );
  if (STATIONS[station].key === "pull-request") {
    const m = PR_NUMBER.exec(key);
    return m !== null && Number.isSafeInteger(Number(m[1]))
      ? ok(m[1] as string)
      : failed(
          "malformed-key",
          `${JSON.stringify(key)} is not a pull request's number, which a ${station} address's key is`,
        );
  }
  if (tracker === null)
    return failed(
      "malformed-key",
      `the tracker of this repository is not known here, so the item key ${JSON.stringify(key)} cannot be checked against its form; run the command in a checkout of the repository, or one the dispatch file lists`,
    );
  const canonical = tracker(key);
  return canonical === null
    ? failed(
        "malformed-key",
        `${JSON.stringify(key)} is not an item key of this repository's tracker`,
      )
    : ok(canonical);
}

/** An address as every answer prints it: the repository in full, a pull request's key after `#`, an item key as the tracker writes it. */
export function formatAddress(address: Address): string {
  if (STATIONS[address.station].key === "none")
    return `${address.station}@${address.repo}`;
  const key = address.key.startsWith("#") ? address.key.slice(1) : address.key;
  return `${address.station}@${address.repo}#${key}`;
}
