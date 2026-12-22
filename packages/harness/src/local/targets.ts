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
  String.raw`(?<![\w./-])(${SEGMENT})/(${SEGMENT})#\d+`,
  "gu",
);
/** `owner/repo` as a whole argument or an option's value, with `@`, `#` or one of its pages and more behind it. */
const ALONE = new RegExp(
  String.raw`^(?:--?[\w-]+=)?(${SEGMENT})/(${SEGMENT})(?:/|[#@].*|/(?:pulls?|issues|tree|blob|commits?|compare|actions|releases|discussions|wiki)(?:[/#?].*)?)?$`,
  "u",
);

const isName = (segment: string): boolean =>
  new RegExp(`^${SEGMENT}$`, "u").test(segment) && !/^\.+$/.test(segment);

const bare = (name: string): string => name.replace(/\.git$/i, "");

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
  const [, owner = "", name = ""] = url.pathname.split("/");
  if (!isName(owner) || !isName(bare(name))) return undefined;
  const host = url.protocol === "ssh:" ? url.hostname : url.host;
  return {
    host: host.toLowerCase(),
    owner,
    name: bare(name),
  };
}

/**
 * What the arguments of a workflow hold beside addresses. Where they are
 * `paths`, a file or a branch (`src/app`, `origin/main`, `App.Web/Pages/a.cs`)
 * reads as `owner/repo` or as an address without a scheme, so a repository is
 * read only from `owner/repo#12` and from an address on an installed forge or
 * with a scheme.
 */
type Reading = "text" | "paths";

/** Every address in `text`, each as one with a scheme, and the text without them; without a scheme, only on a host that `isHost`. */
function addressesIn(
  text: string,
  isHost: (host: string) => boolean,
): { found: string[]; rest: string } {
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
  const withoutScheme = (written: string): string =>
    written.replace(WITHOUT_SCHEME, (address) => {
      if (!isHost(address.slice(0, address.indexOf("/")).toLowerCase()))
        return address;
      found.push(`https://${address}`);
      return " ";
    });
  return { rest: withoutScheme(scpHost(scpLike(withScheme(text)))), found };
}

/** `owner/repo` in what is left of an argument once its addresses are out. */
function shortNames(
  text: string,
  reading: Reading,
): { owner: string; name: string }[] {
  const alone = reading === "paths" ? null : ALONE.exec(text.trim());
  const found = [...(alone === null ? [] : [alone]), ...text.matchAll(NUMBERED)]
    .map(([, owner = "", name = ""]) => ({ owner, name: bare(name) }))
    .filter(({ owner, name }) => isName(owner) && isName(name));
  const seen = new Set<string>();
  return found.filter(({ owner, name }) => {
    const key = `${owner}/${name}`.toLowerCase();
    const fresh = !seen.has(key);
    seen.add(key);
    return fresh;
  });
}

/** The repositories `args` name; a short name is one on each of the checkout's forge hosts. */
export function argumentTargets(
  args: readonly string[],
  hosts: readonly string[],
  installed: readonly string[],
  reading: Reading = "text",
): Outcome<readonly Remote[]> {
  const targets: Remote[] = [];
  for (const argument of args) {
    const { found, rest } = addressesIn(
      argument,
      (host) => reading === "text" || installed.includes(host),
    );
    for (const address of found) {
      const remote = repositoryIn(address);
      if (remote === undefined || !installed.includes(remote.host))
        return refuse(
          "authority-unverified",
          "an address in the arguments names no repository on a forge this harness was installed for, so nothing can say whether it is managed",
        );
      targets.push(remote);
    }
    for (const short of shortNames(rest, reading))
      targets.push(...hosts.map((host) => ({ host, ...short })));
  }
  return ok(targets);
}
