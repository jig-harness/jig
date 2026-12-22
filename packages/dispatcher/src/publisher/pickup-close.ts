// Scope: GitHub's automatic closing links in a pickup pull request.
import { issueOfBranch } from "@jig/protocol/attempt-branch";
import { owedStep } from "../../../../plugin/shared/operator-steps.ts";
import type { gitRepository } from "./git.ts";
import { closingRules } from "./operator-steps.ts";
import type { Prepared } from "./publications.ts";
import type { PublicationClaim } from "./proposal.ts";
import { type PublisherSettings, tokenUse } from "./settings.ts";
import { githubTracker } from "./tracker.ts";

const CLOSING_LINK =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(\s*:\s*|\s+)((?:https?:\/\/[^\s/]+\/[\w.-]+\/[\w.-]+\/issues\/\d+)|(?:[\w.-]+\/[\w.-]+)?#\d+)/gi;

export interface IssueRef {
  /** `owner/name` in lower case. */
  readonly repo: string;
  readonly number: number;
}

/** The issues that a text closes once it lands on the default branch of `repo`
 * at the forge `origin`. */
export const closingRefs = (
  text: string,
  repo: string,
  origin: string,
): IssueRef[] =>
  [...text.matchAll(CLOSING_LINK)].flatMap(([, , named = ""]) => {
    const path = named.toLowerCase().startsWith(`${origin}/`.toLowerCase())
      ? named.slice(origin.length + 1).replace("/issues/", "#")
      : named;
    if (path.includes("://")) return [];
    const [place, number] = path.split("#");
    return [{ repo: (place || repo).toLowerCase(), number: Number(number) }];
  });

/** Replace GitHub closing keywords for the issue this pickup is delivering. */
async function pickupBody(
  body: string,
  branch: string,
  { repo }: PublicationClaim,
  signal: AbortSignal,
  services: {
    api: string;
    origin: string;
    token: () => string;
    configuration: ReturnType<typeof gitRepository>["baseConfiguration"];
  },
): Promise<string> {
  const number = issueOfBranch(branch);
  if (!number) return body;
  const keys = new Set([
    `#${number}`,
    `${repo}#${number}`.toLowerCase(),
    `${services.origin}/${repo}/issues/${number}`.toLowerCase(),
  ]);
  const refs = body.replace(CLOSING_LINK, (link, _space, target: string) =>
    keys.has(target.toLowerCase()) ? `Refs ${target}` : link,
  );
  if (refs === body) return body;
  const { text } = await services.configuration();
  const rules = closingRules(text, false);
  // A configured check runs after merge, against the managed base.
  if ("unreadable" in rules || rules.ask) return refs;
  const issue = await githubTracker(services.api, repo, services.token).issue(
    number,
    undefined,
    signal,
  );
  return owedStep(issue, rules.manualOpsLabel) ? refs : body;
}

export const guardPickupBody =
  (
    settings: PublisherSettings,
    onBase: <T>(
      repo: string,
      branch: string,
      sha: string,
      read: (git: ReturnType<typeof gitRepository>) => Promise<T>,
    ) => Promise<T>,
  ) =>
  (
    { claim, signal }: { claim: PublicationClaim; signal: AbortSignal },
    {
      body,
      branch,
      baseBranch,
      baseSha,
    }: Pick<Prepared, "body" | "branch" | "baseBranch" | "baseSha">,
  ) =>
    pickupBody(body, branch, claim, signal, {
      api: settings.forge.api,
      origin: settings.forge.git,
      token: tokenUse.for(settings, claim.repo),
      configuration: () =>
        onBase(claim.repo, baseBranch, baseSha, (git) =>
          git.baseConfiguration(),
        ),
    });
