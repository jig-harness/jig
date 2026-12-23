import { openRecoveredChatFixture } from "../../../adapters/chat/__tests__/recovered-chat-fixture.ts";
import { createMemoryActorDirectory } from "../../../adapters/chat/memory-chat-links.ts";
import {
  createSqliteChatLinkStore,
  createSqliteInteractionJournal,
} from "../../../adapters/chat/sqlite-chat-links.ts";
import { createScriptedClock } from "../../__tests__/scripted-clock.ts";
import type { LiveViewerGrant } from "../../viewer/ports.ts";
import {
  createWorkRequests,
  type ScopedWork,
} from "../../viewer/work-requests.ts";
import type {
  SlackBridgeConfig,
  SlackInteractionEnvelope,
} from "../bridge-types.ts";
import { createScriptedWorkStore } from "./scripted-work-store.ts";

export const CONFIG: SlackBridgeConfig = {
  instanceId: "hub-hardening-1",
  appId: "A0123456789",
  teamId: "T0123456789",
  enterpriseId: "E0123456789",
  bridgeIdentity: "jig-chat-bridge",
};

export async function setupHarness(
  wrapLog?: Parameters<typeof openRecoveredChatFixture>[1],
) {
  const fx = await openRecoveredChatFixture(CONFIG.instanceId, wrapLog);
  const clock = createScriptedClock({ wallMs: 1_700_000_000_000 });
  const works = new Map<string, ScopedWork>([
    [
      "work-1",
      {
        repoId: "sample/repo-a",
        evidenceRevision: 2,
        activeAttempt: 1,
        newestAttempt: 1,
        holds: [],
        held: false,
        humanStopped: false,
      },
    ],
    [
      "work-2",
      {
        repoId: "sample/repo-b",
        evidenceRevision: 2,
        activeAttempt: 1,
        newestAttempt: 1,
        holds: [],
        held: false,
        humanStopped: false,
      },
    ],
  ]);
  const diagnostics: Array<{ phase: string; code: string }> = [];
  const linkStore = createSqliteChatLinkStore(fx.storage, {
    onDiagnostic: (e) => diagnostics.push(e),
  });
  const journal = createSqliteInteractionJournal(fx.storage, {
    onDiagnostic: (e) => diagnostics.push(e),
  });
  const grant: LiveViewerGrant = {
    principalId: "principal-alice",
    principalKind: "human",
    grantRevision: 1,
    expiresAtMs: clock.wallMs() + 60_000,
    scopeDigest: `sha256:${"a".repeat(64)}`,
    repositories: ["sample/repo-a", "sample/repo-b"],
    capabilities: ["work.read", "work.operate"],
    fleetScope: "none",
  };
  const directory = createMemoryActorDirectory([grant]);
  const { store, entries } = createScriptedWorkStore(works, () =>
    clock.wallMs(),
  );
  const workRequests = createWorkRequests(store);
  return {
    fx,
    db: fx.db,
    clock,
    works,
    entries,
    diagnostics,
    linkStore,
    journal,
    directory,
    workRequests,
    close: () => fx.close(),
  };
}

export function baseEnvelope(
  overrides: Partial<SlackInteractionEnvelope> = {},
): SlackInteractionEnvelope {
  return {
    envelopeId: "env-h-1",
    interactionId: "trig-h-1",
    appId: CONFIG.appId,
    teamId: CONFIG.teamId,
    enterpriseId: CONFIG.enterpriseId,
    responseUrl: "https://hooks.slack.com/actions/T0123456789/1/secret",
    actor: { chatUserId: "U_ALICE", userTeamId: CONFIG.teamId },
    action: {
      kind: "work.retry",
      repoId: "sample/repo-a",
      workId: "work-1",
      expectedEvidenceRevision: 2,
      attempt: 1,
    },
    ...overrides,
  };
}
