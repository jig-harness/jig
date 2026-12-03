/** Whether an open pull request carries the item a release would hand back. */
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  bodyLinker,
  hasPullAssociation,
} from "../../skills/do-item/scripts/lib/linked-pr.ts";
import type { CommentFact } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { ghJson } from "./forge.ts";
import type { RepoObservation } from "./tick-observe.ts";
import { lowBudget } from "./tick-reads.ts";
import { type PrLinkText, workLinks } from "./work-links.ts";

type Checked<T> = Outcome<T, "refused" | "unreadable">;
type ForgeAnswer = Awaited<ReturnType<typeof ghJson>>;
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
function listedPull(pr: unknown): PrLinkText | null {
  if (
    !isRecord(pr) ||
    typeof pr.number !== "number" ||
    !isRecord(pr.head) ||
    typeof pr.head.ref !== "string"
  )
    return null;
  return {
    number: pr.number,
    url: typeof pr.html_url === "string" ? pr.html_url : "",
    headRefName: pr.head.ref,
    body: typeof pr.body === "string" ? pr.body : "",
    closing: [],
  };
}
/** The observation's listing ages while the tick checks; any pull request opened since is among the latest updated. */
export async function freshPullFault(
  o: RepoObservation,
  key: string,
  claim: ClaimEvidence,
  forge: (path: string, what: string) => Promise<ForgeAnswer>,
): Promise<Checked<null>> {
  if (o.forgeBudget !== undefined && lowBudget(o.forgeBudget))
    return failed(
      "unreadable",
      "the forge budget is too low to read the open pull requests again",
    );
  const listed = await forge(
    "pulls?state=open&sort=updated&direction=desc&per_page=100",
    "the open pull requests before the release",
  );
  if (!listed.ok) return listed;
  const pulls = Array.isArray(listed.value)
    ? listed.value.map(listedPull)
    : [null];
  const current = pulls.filter((pr) => pr !== null);
  if (current.length !== pulls.length)
    return failed("unreadable", "the open pull requests did not read");
  const fault =
    releaseLinkFault(o, key, current) ?? claimPullFault(o, key, current, claim);
  return fault === null ? ok(null) : refuse(fault);
}
