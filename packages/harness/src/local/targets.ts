// Scope: the repositories a local run's own arguments name, which must be
// proven like the checkout's: an address on a forge with any path behind it,
// `owner/repo#12` anywhere, and `owner/repo` as an argument of its own. An
// address that names no repository on an installed forge refuses the run. Free
// text, `#12` and `ABC-12` name none. A target described only in words, or
// found by the agent itself, cannot be seen here.
import type { Remote } from "./remotes.ts";
import { ok, type Outcome, refuse } from "../refusal.ts";

const SEGMENT = "[A-Za-z0-9._-]+";
/** An address with a scheme, up to the first character that ends one in text. */
const WITH_SCHEME =
  /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]*/giu;
/** `git@host:owner/repo`, with or without the user, and `host.example/owner/repo` without a scheme. */
const SCP_LIKE = /(?<![^\s<>"'`(=])[^\s<>"'`()=/:@]+@[^\s/:]+:[^\s<>"'`]+/gu;
const SCP_HOST =
  /(?<![^\s<>"'`(=])[a-z0-9-]+(?:\.[a-z0-9-]+)+:(?!\d+\/)[^\s/:]+\/[^\s<>"'`]+/giu;
const WITHOUT_SCHEME =
  /(?<![^\s<>"'`(=])[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?\/[^\s/]+\/[^\s<>"'`]+/giu;
/** `owner/repo#12`, not as the end of a longer path. */
const NUMBERED = new RegExp(
  String.raw`(?<![\w./-])(${SEGMENT})/(${SEGMENT})#(\d{1,9})(?!\w)`,
  "gu",
);
/** `owner/repo/pull/12`, `owner/repo/pulls/12` or `owner/repo/issues/12`, not as the end of a longer path. */
const PAGED = new RegExp(
  String.raw`(?<![\w./-])(${SEGMENT})/(${SEGMENT})/(pull|pulls|issues)/(\d{1,9})(?!\w)`,
  "gu",
);
/** A number on its own, written `12`, `#12` or after a word such as `PR`; not part of a date, a version or a name. */
const BARE_NUMBER = /(?<![\w./:@#-])#?(\d{1,9})(?![\w@/-]|\.\w)/gu;
/** The most numbers one run's arguments may name; each is a read. */
const MOST_NUMBERS = 10;
/** `owner/repo` as a whole argument or an option's value, with `@`, `#` or one of its pages and more behind it. */
const ALONE = new RegExp(
  String.raw`^(?:--?[\w-]+=)?(${SEGMENT})/(${SEGMENT})(?:/|[#@].*|/(?:pulls?|issues|tree|blob|commits?|compare|actions|releases|discussions|wiki)(?:[/#?].*)?)?$`,
  "u",
);

const isName = (segment: string): boolean =>
  new RegExp(`^${SEGMENT}$`, "u").test(segment) && !/^\.+$/.test(segment);

const bare = (name: string): string => name.replace(/\.git$/i, "");

/** The number of the pull request a path's page and number name, or 0. */
const pullOf = (page: string | undefined, number: string): number =>
  page === "pull" && /^\d{1,9}$/.test(number) ? Number(number) : 0;

/** The number an issue or pulls page names: it may be a pull request, which GitHub shows at either address. */
const maybeOf = (page: string | undefined, number: string): number =>
  (page === "pulls" || page === "issues") && /^\d{1,9}$/.test(number)
    ? Number(number)
    : 0;

/** The repository at the start of an address's path; what follows it may be any page of the repository. */
function repositoryIn(address: string): Remote | undefined {
  // Punctuation after an address in a sentence is the sentence's.
  let end = address.length;
  while (end > 0 && ").,;:!?]}".includes(address.charAt(end - 1))) end--;
  const written = address.slice(0, end);
  if (!URL.canParse(written)) return undefined;
  const url = new URL(written);
  if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol))
    return undefined;
  const [, owner = "", name = "", page, number = ""] = url.pathname.split("/");
  if (!isName(owner) || !isName(bare(name))) return undefined;
  const host = url.protocol === "ssh:" ? url.hostname : url.host;
  const pull = pullOf(page, number);
  const maybePull = maybeOf(page, number);
  return {
    host: host.toLowerCase(),
    owner,
    name: bare(name),
    ...(pull > 0 ? { pull } : {}),
    ...(maybePull > 0 ? { maybePull } : {}),
  };
}

/** Every address in `text`, each as one with a scheme, and the text without them. */
function addressesIn(text: string): { found: string[]; rest: string } {
  const found: string[] = [];
  const take =
    (form: RegExp, whole: (written: string) => string) =>
    (written: string): string =>
      written.replace(form, (address) => {
        found.push(whole(address));
        return " ";
      });
  const withScheme = (written: string): string =>
    written.replace(WITH_SCHEME, (candidate) => {
      const start = candidate.search(/[a-z]/i);
      found.push(candidate.slice(start));
      return `${candidate.slice(0, start)} `;
    });
  const scpLike = take(
    SCP_LIKE,
    (address) => `ssh://${address.replace(/:\/?/, "/")}`,
  );
  const scpHost = take(
    SCP_HOST,
    (address) => `ssh://${address.replace(/:\/?/, "/")}`,
  );
  const withoutScheme = take(WITHOUT_SCHEME, (address) => `https://${address}`);
  return { rest: withoutScheme(scpHost(scpLike(withScheme(text)))), found };
}

/** A repository in what is left of an argument once its addresses are out, with the number it was named with. */
interface Short {
  readonly owner: string;
  readonly name: string;
  readonly pull?: number;
  readonly maybePull?: number;
}

/** `owner/repo` in what is left of an argument once its addresses are out. */
function shortNames(text: string): Short[] {
  const alone = ALONE.exec(text.trim());
  const found: Short[] = [
    ...(alone === null
      ? []
      : [{ owner: alone[1] ?? "", name: alone[2] ?? "" }]),
    ...[...text.matchAll(NUMBERED)].map(
      ([, owner = "", name = "", n = ""]) => ({
        owner,
        name,
        maybePull: Number(n),
      }),
    ),
    ...[...text.matchAll(PAGED)].map(
      ([, owner = "", name = "", page = "", n = ""]) => ({
        owner,
        name,
        ...(page === "pull" ? { pull: Number(n) } : { maybePull: Number(n) }),
      }),
    ),
  ]
    .map((one) => ({ ...one, name: bare(one.name) }))
    .filter(({ owner, name }) => isName(owner) && isName(name));
  const seen = new Set<string>();
  return found.filter((one) => {
    const key =
      `${one.owner}/${one.name}#${one.pull ?? ""}/${one.maybePull ?? ""}`.toLowerCase();
    const fresh = !seen.has(key);
    seen.add(key);
    return fresh;
  });
}

/** The numbers the arguments name on their own (`3`, `#3`, `PR 3`), each of which may be a pull request of the checkout's repository. */
export function bareNumbers(
  args: readonly string[],
): Outcome<readonly number[]> {
  const numbers = new Set<number>();
  for (const argument of args) {
    const { rest } = addressesIn(argument);
    const left = rest.replace(NUMBERED, " ").replace(PAGED, " ");
    for (const [, n = ""] of left.matchAll(BARE_NUMBER)) numbers.add(Number(n));
  }
  return numbers.size > MOST_NUMBERS
    ? refuse(
        "authority-unverified",
        `the arguments name more than ${MOST_NUMBERS} numbers, any of which may be a pull request whose head must be proven; name fewer`,
      )
    : ok([...numbers]);
}

/** The repositories `args` name; a short name is one on each of the checkout's forge hosts. */
export function argumentTargets(
  args: readonly string[],
  hosts: readonly string[],
  installed: readonly string[],
): Outcome<readonly Remote[]> {
  const targets: Remote[] = [];
  for (const argument of args) {
    const { found, rest } = addressesIn(argument);
    for (const address of found) {
      const remote = repositoryIn(address);
      if (remote === undefined || !installed.includes(remote.host))
        return refuse(
          "authority-unverified",
          "an address in the arguments names no repository on a forge this harness was installed for, so nothing can say whether it is managed",
        );
      targets.push(remote);
    }
    for (const short of shortNames(rest))
      targets.push(...hosts.map((host) => ({ host, ...short })));
  }
  return ok(targets);
}
