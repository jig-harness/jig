// Scope: a whole Hub with a company's identity provider and the trusted front
// before it, and two people who sign in there: an administrator, whose group
// gives every repository and machine and whose own grant merges, and a reader,
// whose group gives one repository.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { createFront } from "../../packages/front/src/front.ts";
import type { GroupGrant } from "../../packages/hub/src/core/viewer/group-access.ts";
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";
import { publicationPreviewBytes } from "../../packages/protocol/src/publication-preview.ts";
import {
  FRONT_SECRET,
  ORIGIN,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { DESKTOP, keep } from "./hub-merge-fixture.ts";
import { READERS } from "./hub-oidc-fixture.ts";
import {
  newBrowser,
  type Reach,
  type SignInProvider,
  signInProvider,
} from "./hub-oidc-sign-in-fixture.ts";
import { claimItem, enrollHost } from "./hub-viewer-inbox-fixture.ts";
import { DIGEST, ROUTES, wayOf } from "./hub-viewer-questions.ts";
import { bearer, frame, issue, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  HIDDEN,
  ISSUE,
  openWork,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";

/** Everything of every repository, except merging and running machines. */
export const adminsOf = (
  repositories: "all" | readonly string[],
): GroupGrant => ({
  group: "admins",
  repositories,
  capabilities: ["work.read", "work.operate", "health.read", "fleet.read"],
  fleetScope: "all",
});

/** The front, listening on a socket of its own. */
export async function openFront(
  directory: string,
  hub: TestHub,
  hubAuthSocketPath: string,
) {
  const unix = join(directory, "front.sock");
  const server = createFront({
    hubUrl: hub.listeners.feed.origin,
    hubAuthSocketPath,
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((resolve) => server.listen(unix, resolve));
  return {
    /** What a device of this person of the private network reaches. */
    as:
      (tailnet: string): Reach =>
      (path, init) =>
        fetch(`http://localhost${path}`, {
          ...init,
          unix,
          headers: {
            ...(init.headers as Record<string, string>),
            "X-Forwarded-Host": new URL(ORIGIN).host,
            "Tailscale-User-Login": tailnet,
            "X-Forwarded-For": "192.0.2.7",
          },
        }),
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
}

type Front = Awaited<ReturnType<typeof openFront>>;

/** Extra facts that a client may ask for. None is a reason to tell more. */
const ASKS_FOR_MORE = {
  ...DESKTOP,
  "X-Jig-Shown-Occurrence": "1",
  "X-Jig-Work-Ran-On": "1",
};

/** A person of the company, with the groups the provider names for them. */
export function company(hub: TestHub, front: Front, provider: SignInProvider) {
  return function person(sub: string, groups: readonly string[]) {
    const browser = newBrowser(hub, front.as(`${sub}@example.com`));
    let csrf = "";
    const signed = () => ({
      ...ASKS_FOR_MORE,
      Origin: ORIGIN,
      "X-Jig-Csrf": csrf,
    });
    const signIn = async () => {
      Object.assign(provider.person, { sub, groups });
      const answer = await browser.signIn(provider);
      if (answer.status === 303) {
        const me = await browser.get("/auth/me");
        assert.equal(me.status, 200, me.body);
        csrf = JSON.parse(me.body).csrfToken;
      }
      return answer;
    };
    const post = (path: string, message?: object) =>
      browser.post(path, message, signed());
    return {
      browser,
      signIn,
      post,
      name: () => {
        provider.person.sub = sub;
        return provider.name();
      },
      get: (path: string) => browser.get(path, signed()),
      /** One operation, where the Hub mounts it for a signed-in browser. */
      ask: async (kind: string, payload: object = {}) => {
        const at = ROUTES.find(
          (one) => wayOf(one) === "auth browser" && one.route.name === kind,
        );
        assert(at, `${kind} is not mounted for a signed-in browser`);
        const { status, body } = await post(at.path, frame(kind, payload));
        return { status, payload: JSON.parse(body).payload };
      },
      /** A token made from this session, and the headers that present it. */
      async token(tokenClass: string, capabilities: readonly string[]) {
        const { status, body } = await post(
          "/feed/tokens/issue",
          issue(tokenClass, { tokenClass, capabilities }),
        );
        assert.equal(status, 200, body);
        return {
          id: String(JSON.parse(body).payload.tokenId),
          headers: {
            ...ASKS_FOR_MORE,
            ...bearer(JSON.parse(body).payload.token),
          },
        };
      },
    };
  };
}

export type Person = ReturnType<ReturnType<typeof company>>;

/** One repository's work, and every machine. */
const WATCHERS: GroupGrant = {
  ...READERS,
  group: "watchers",
  capabilities: ["work.read", "health.read", "fleet.read"],
  fleetScope: "all",
};

/** What only the hidden repository, or a view of machines, tells. */
export const CANARY = {
  issue: "A secret",
  pull: "Canary of the hidden pull request",
  file: "canary/hidden.ts",
};
export const HOST_LABEL = "Workshop";
export const HIDDEN_PULL = `pull:${FORGE}:${SECRETS.repositoryId}:9`;
export const RIGHTS = {
  ada: ["work.read", "work.operate", "health.read", "fleet.read"],
  ben: ["work.read"],
} as const;

/** The Hub of a company with one machine that worked for both repositories.
 * Ada is an administrator and Ben reads `WIDGETS`; both have signed in. */
export async function openCompany(
  scratch: Scratch,
  more: Pick<NonNullable<Parameters<typeof openWork>[1]>, "push"> = {},
) {
  const provider = await signInProvider([adminsOf("all"), READERS, WATCHERS]);
  const authSocket = join(scratch.directory, "auth.sock");
  const verified: string[] = [];
  const hub = await openWork(scratch, {
    ...more,
    oidc: provider.oidc,
    authSocket,
    dashboardApprovalHosts: verified,
    merge: { readiness: () => ({ identityReady: true }) },
    prioritiesOverview: () => ({
      individual: null,
      records: [],
      weekStartMs: 1,
      lanes: [],
      holds: [],
      urgent: 0,
      highBugs: 0,
      unallocated: 0,
      problems: [],
    }),
    workDiff: async () => ({
      files: [{ path: CANARY.file, binary: false, hunk: "+canary" }],
      truncated: false,
    }),
  });
  const front = await openFront(scratch.directory, hub, authSocket);
  const person = company(hub, front, provider);
  const ada = person("ada", ["admins"]);
  const ben = person("ben", ["readers"]);
  // Merging takes a grant of one person that names their GitHub login.
  await hub.admin.allowViewer({
    ...terms,
    viewer: ada.name(),
    capabilities: ["work.read", "work.merge"],
    repositories: [WIDGETS.repoId, SECRETS.repoId],
    forgeLogin: "ada-github",
    fleetScope: "none",
  });
  const runner = await enrollHost(hub, scratch, [
    WIDGETS.repoId,
    SECRETS.repoId,
  ]);
  verified.push(runner.hostId);
  await hub.admin.renameHost(runner.hostId, HOST_LABEL);
  const now = scratch.clock.now();
  for (const [n, workId, { repositoryId }] of [
    ["1", ISSUE, WIDGETS],
    ["2", HIDDEN, SECRETS],
  ] as const) {
    const leaseId = n.repeat(32);
    const { attempt } = await claimItem(
      hub,
      scratch,
      runner,
      workId,
      `offer-${n}`,
      leaseId,
      1,
      `topic-${n}`,
      repositoryId,
    );
    const preview = {
      commit: n.repeat(40),
      title: "The result",
      body: "What changed",
      files: [CANARY.file],
      protectedFiles: [],
      diff: "+line",
    };
    await runner.report({
      idempotencyKey: `proposal-${n}`,
      workId,
      attempt,
      leaseId,
      resultKind: "proposal",
      outcome: "proposed",
      evidenceRevision: 1,
      completedAtMs: now,
      patchDigest: DIGEST,
      approvalId: "0123456789abcdef01234567",
      publicationPreview: {
        ...preview,
        digest: digestOf(publicationPreviewBytes(preview)),
      },
    });
  }
  await keep(hub, now, {
    repository: SECRETS,
    prNumber: 9,
    title: CANARY.pull,
    paths: ["src/hidden.ts"],
  });
  await keep(hub, now, { paths: ["src/widget.ts"], closes: [] });
  for (const one of [ada, ben]) assert.equal((await one.signIn()).status, 303);
  return {
    hub,
    provider,
    person,
    ada,
    ben,
    runner,
    async [Symbol.asyncDispose]() {
      front[Symbol.dispose]();
      await hub[Symbol.asyncDispose]();
    },
  };
}
