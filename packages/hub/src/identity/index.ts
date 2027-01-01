// Scope: who may talk to one recovered Hub instance: the proofs its listeners
// ask of hosts and viewers, the handlers of the identity and effect requests,
// and the administration that only the server's own account reaches.
import { effectAdministration } from "../effects/administration.ts";
import { mergePublisherHandler } from "../effects/merge-publisher-handlers.ts";
import {
  availablePublisher,
  proofOf,
} from "../storage/merge-publisher-proof.ts";
import { effectHandlers } from "../effects/handlers.ts";
import { jiraClaimHandlers } from "../effects/jira-claim.ts";
import { administration } from "./administration.ts";
import type { HubHandler } from "../server/types.ts";
import { controlHandlers, type RepositoryOfWork } from "../work/controls.ts";
import {
  rolloutHostHandlers,
  type RolloutOptions,
} from "../rollout/host-handlers.ts";
import { hostStatusHandlers } from "../work/host-status.ts";
import { gcCandidateHandlers } from "../work/gc-candidates.ts";
import { mergeHandlers, type MergeOptions } from "../work/merge-handlers.ts";
import { resultHandlers } from "../work/results.ts";
import { hostAuth } from "./authentication.ts";
import { companySignIn } from "./company-sign-in.ts";
import { type HubIdentityOptions, identityContext } from "./context.ts";
import { hostHandlers } from "./hosts.ts";
import { joinHandlers } from "./joins.ts";
import { teamAdministration, teamChanges } from "./team-administration.ts";
import { decisionHandlers } from "./decision-handlers.ts";
import { teamHandlers } from "./team-handlers.ts";
import { ownTopicsHandler } from "./own-topics.ts";
import { taskPageHandlers } from "./task-page-handlers.ts";
import { topicPageHandlers } from "./topic-page-handlers.ts";
import { topicHandlers } from "./topic-handlers.ts";
import { viewerAdministration } from "./viewer-administration.ts";
import { viewerHandlers } from "./viewer-handlers.ts";
import { signInHandlers } from "./sign-in.ts";
import { groupTally, signInReport } from "./sign-in-report.ts";
import { viewerSessions } from "./viewer-sessions.ts";
import type { PullReader } from "../viewer/linked-pulls.ts";
import { leaseHandlers, type OfferedTarget } from "../work/leases.ts";
import { ownerLeaseHandlers } from "../work/owner-leases.ts";
import { worldHandlers } from "../work/world.ts";

export interface HubHandlerOptions extends HubIdentityOptions {
  /** Without it no viewer can see a work item, so none can stop one. */
  readonly repositoryOf?: RepositoryOfWork;
  readonly merge?: MergeOptions;
  /** What an offer asks for. Without it this Hub grants no claim. */
  readonly offeredTarget?: (offerId: string) => OfferedTarget | undefined;
  /** Without it this Hub takes part in no rolling upgrade. */
  readonly rollout?: RolloutOptions | undefined;
  /** Reads and names a pull request in the way of a retry. */
  readonly pullReader?: PullReader | undefined;
}

export async function createHubIdentity({
  repositoryOf = () => undefined,
  offeredTarget = () => undefined,
  merge,
  rollout,
  pullReader,
  ...options
}: HubHandlerOptions) {
  const context = identityContext(options);
  const viewers = await viewerSessions(context);
  const { feed, auth } = viewerHandlers(context, viewers);
  const changeTeam = teamChanges(context, viewers);
  const tally = groupTally();
  const signIn = companySignIn(context, viewers, tally.count);
  const controls: Readonly<Record<string, HubHandler>> = controlHandlers(
    context,
    viewers,
    repositoryOf,
    merge?.looked,
    pullReader,
  );
  const mergeOptions: MergeOptions = {
    repositories: merge?.repositories ?? [],
    readiness: ({ repoId }, nowMs, epoch, db) => ({
      identityReady: availablePublisher(repoId, nowMs, epoch, db),
    }),
    isolatedHost: (host, nowMs, epoch, db) =>
      proofOf(db, host, nowMs, epoch) !== undefined,
    ...merge,
  };
  const merges: Readonly<Record<string, HubHandler>> = mergeHandlers(
    context,
    viewers,
    mergeOptions,
  );
  const ownTopics: Readonly<Record<string, HubHandler>> = ownTopicsHandler(
    context,
    viewers,
  );
  const decisions: Readonly<Record<string, HubHandler>> = decisionHandlers(
    context,
    viewers,
    mergeOptions.repositories,
  );
  const topicPages: Readonly<Record<string, HubHandler>> = topicPageHandlers(
    context,
    viewers,
  );
  const taskPages: Readonly<Record<string, HubHandler>> = taskPageHandlers(
    context,
    viewers,
    mergeOptions.repositories,
  );
  return {
    auth: { ...hostAuth(context), ...viewers.auth },
    handlers: {
      host: {
        ...joinHandlers(context),
        ...hostHandlers(context),
        ...rolloutHostHandlers(context, rollout),
        ...leaseHandlers({ ...context, offeredTarget }),
        ...ownerLeaseHandlers(context),
        ...effectHandlers(context),
        ...jiraClaimHandlers(context),
        "merge.send": mergePublisherHandler(context, mergeOptions),
        ...resultHandlers(context),
        ...hostStatusHandlers(context),
        ...gcCandidateHandlers(context),
        ...worldHandlers(context),
      },
      auth: {
        ...auth,
        ...controls,
        ...merges,
        ...ownTopics,
        ...decisions,
        ...topicPages,
        ...taskPages,
        ...signInHandlers(context, viewers, signIn),
      },
      feed: {
        ...feed,
        ...controls,
        ...merges,
        ...decisions,
        ...teamHandlers(context, viewers, changeTeam),
        ...topicHandlers(context, viewers, mergeOptions.repositories),
        ...ownTopics,
        ...topicPages,
        ...taskPages,
      },
    },
    administration: {
      ...administration(context),
      ...viewerAdministration(context, viewers),
      ...teamAdministration(context, changeTeam),
      ...effectAdministration(context),
      ...signInReport(context, tally),
    },
    viewers,
    /** What follows once a company's ID token is checked. */
    signIn,
    /** What a joining host pins before its first request. */
    keyFingerprint: context.hubKeyFingerprint,
  };
}

export type Administration = Awaited<
  ReturnType<typeof createHubIdentity>
>["administration"];
