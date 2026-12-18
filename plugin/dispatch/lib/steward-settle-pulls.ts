/** Whether an open pull request carries the item a release would hand back. */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  bodyLinker,
  hasPullAssociation,
} from "../../skills/do-item/scripts/lib/linked-pr.ts";
import type { CommentFact } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { ListedPr } from "./forge.ts";
import type { RepoObservation } from "./tick-observe.ts";
import { lowBudget } from "./tick-reads.ts";
import {
  type PrLinkText,
  workLinks,
} from "../../skills/followup/scripts/lib/work-links.ts";

type Checked<T> = Outcome<T, "refused" | "unreadable">;
const refuse = (why: string) => failed("refused", why);

export function releaseLinkFault(
  o: RepoObservation,
  key: string,
  linkTexts: PrLinkText[] | undefined,
): string | null {
  const { openReadable } = o.forge;
  const { keys, branchPattern } = o.join;
  if (!openReadable || linkTexts === undefined || keys === null)
    return "the open pull requests and their issue links did not read in full";
  const links = workLinks(linkTexts, {
    keys,
    branchPattern,
    repository: o.opened.repo.slug,
    issueRepository: o.tracked.issueRepository,
  });
  const prs = links.prsOf(key);
  if (prs === null)
    return `whether an open pull request carries ${key} is unknown`;
  const referenced = linkTexts.find((pr) =>
    bodyLinker(key, {
      repository: o.opened.repo.slug,
      keySource: keys.source,
      trackerRepository: o.tracked.issueRepository ?? undefined,
    })(pr.body),
  );
  const number = prs[0]?.number ?? referenced?.number;
  return number === undefined
    ? null
    : `open pull request #${number} carries ${key}`;
}
export interface ClaimEvidence {
  comments: CommentFact[];
  branches: ReadonlySet<string>;
}
/** A pull request the item's comments or the claim's branches tie to the item. */
export function claimPullFault(
  o: RepoObservation,
  key: string,
  linkTexts: PrLinkText[] | undefined,
  { comments, branches }: ClaimEvidence,
): string | null {
  const carrying = linkTexts?.find(
    (pr) =>
      branches.has(pr.headRefName) ||
      comments.some(
        (c) =>
          (c.trusted || c.self === true) &&
          hasPullAssociation(c.body, o.opened.repo.slug, pr.number),
      ),
  );
  return carrying === undefined
    ? null
    : `open pull request #${carrying.number} carries ${key}`;
}
/**
 * Every open pull request is read again with the forge's closing references:
 * linking one to the item need not change its branch, body or update time.
 */
export async function freshPullFault(
  o: RepoObservation,
  key: string,
  claim: ClaimEvidence,
  openPulls: () => Promise<Outcome<ListedPr[], "unreadable">>,
): Promise<Checked<null>> {
  if (o.forgeBudget !== undefined && lowBudget(o.forgeBudget))
    return failed(
      "unreadable",
      "the forge budget is too low to read the open pull requests again",
    );
  const listed = await openPulls();
  if (!listed.ok) return listed;
  const current = listed.value.map((pr) => ({
    number: pr.number,
    url: pr.url,
    headRefName: pr.headRefName,
    body: pr.body ?? "",
    closing: pr.closingIssuesReferences ?? null,
  }));
  const fault =
    releaseLinkFault(o, key, current) ?? claimPullFault(o, key, current, claim);
  return fault === null ? ok(null) : refuse(fault);
}
