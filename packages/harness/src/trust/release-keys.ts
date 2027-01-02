// Scope: the two public keys that Jig's releases are trusted by on a machine's
// first day. `release-keys.json` is the one place where they stand: the
// install command is generated from it, and the website reads it. Until the
// owner puts them there, its values are no keys, so `jig` refuses to trust a
// release by them and `scripts/check-release-keys.ts` fails a publication.
import written from "../../release-keys.json";
import { declined, ok, type Outcome } from "../refusal.ts";
import { type KeyPair, trustFrom } from "./keys.ts";

/** The pair in `keys`, when both are keys and they are two. */
export function pairIn(keys: {
  readonly main: string;
  readonly spare: string;
}): Outcome<KeyPair> {
  const pair = { mainKey: keys.main, spareKey: keys.spare };
  const trust = trustFrom(pair, []);
  return trust.ok
    ? ok(pair)
    : declined(
        `this jig does not know the keys of Jig's releases, as nothing was published when it was built (${trust.reason}). Name the keys with --trust-key and --spare-key`,
      );
}

export const releaseKeys = (): Outcome<KeyPair> => pairIn(written);
