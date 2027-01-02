// Scope: whether the plugin in a checkout is the one its version names. One
// number names one content, so a plugin that says a released version must hold
// what that version's tag holds, apart from the files a channel leaves out.
// `main` says the development version, which names no release.
import { DEVELOPMENT_VERSION } from "../../packages/protocol/src/build-identity.ts";
import { ChannelError, git, isShipped, shippedEntries } from "./artifact.ts";

/** What keeps `version` from naming the plugin in `root`, whose files are `paths`; null when nothing does. */
export function declaredVersionProblem(
  root: string,
  version: string,
  paths: readonly string[],
): string | null {
  if (version === DEVELOPMENT_VERSION) return null;
  const tag = `v${version}`;
  let released: ReadonlyMap<string, string>;
  try {
    released = new Map(
      shippedEntries(root, `refs/tags/${tag}^{commit}`).map(({ path, sha }) => [
        path,
        sha,
      ]),
    );
  } catch (error) {
    if (!(error instanceof ChannelError)) throw error;
    return `says version ${version}, and this clone has no tag ${tag} to compare it with`;
  }
  const shas = git(
    root,
    ["hash-object", "--stdin-paths"],
    paths.map((path) => `${path}\n`).join(""),
  )
    .trim()
    .split("\n");
  const here = new Map(paths.map((path, at) => [path, shas[at]]));
  const differing = [...new Set([...released.keys(), ...here.keys()])]
    .filter((path) => isShipped(path) && released.get(path) !== here.get(path))
    .sort();
  return differing.length === 0
    ? null
    : `says version ${version} and is not the plugin tagged ${tag}: ${differing.length} file(s) differ, ${differing.slice(0, 3).join(", ")} among them`;
}
