/** The release tags a follow-up arm's words name. */
import { releaseTag } from "../../../../plugin/shared/records/release-tags.ts";

/** Characters that end a word in an arm's text: a release tag holds none. */
const WORD_END = /[\s,;:()[\]{}<>"'`]+/;

/** A word without the full stops and ellipses a sentence ends it with. */
function trimTrailingDots(word: string): string {
  let end = word.length;
  while (end > 0 && (word[end - 1] === "." || word[end - 1] === "…")) end--;
  return word.slice(0, end);
}

/** The release tags an arm's words name, as a release tag is spelled (`releaseTag`), in order of first mention. */
export function armTags(arm: string | undefined): string[] {
  if (arm === undefined) return [];
  const words = arm
    .split(WORD_END)
    .map(trimTrailingDots)
    .filter((w) => releaseTag(w));
  return [...new Set(words)];
}
