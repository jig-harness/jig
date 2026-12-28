/** Legacy related-issue markers and the separate comments that supersede them. */
const LEGACY_MARKER =
  /<!-- jig:related ([A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[1-9]\d*) -->/g;
const SUPERSESSION_MARKER =
  /<!-- jig:related-superseded ([^\s<>]+ [A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[1-9]\d*) -->/g;

/** The qualified issue keys in a legacy comment. */
export function legacyTargets(body: string): string[] {
  return [...body.matchAll(LEGACY_MARKER)].map((match) => match[1] as string);
}

/** The original comment ID and qualified target of each superseded marker. */
export function supersessionKeys(body: string): string[] {
  return [...body.matchAll(SUPERSESSION_MARKER)].map(
    (match) => match[1] as string,
  );
}

export function remainingLegacyTargets(
  comment: { id: string; body: string },
  superseded: ReadonlySet<string>,
): string[] {
  return legacyTargets(comment.body).filter(
    (target) => !superseded.has(`${comment.id} ${target}`),
  );
}
