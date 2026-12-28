// Scope: the first run of two GitHub owners through the installed programs: one
// Hub, one host and one runner serve a repository of each, both of the same
// name and with an issue of the same number. Every request to one owner's
// repository or registry carries that owner's token, also after a kill.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { unmanagedRecordText } from "../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import { isRefusal } from "../../packages/hub/src/core/source-bindings/refusals.ts";
import { createSourceBindings } from "../../packages/hub/src/core/source-bindings/service.ts";
import { hasUserManager } from "./dispatcher-host-fixture.ts";
import { openFirstRun, REPO } from "./first-run-fixture.ts";
import { type Forge, openForge } from "./first-run-forge.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { agentLog, planAgent, USAGE_LINE } from "./harness/session.ts";
import { FORGE_HOST, type Suite, startSuite } from "./harness/suite.ts";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";
import { TOKENS } from "./hub-sources-fixture.ts";
import {
  attested,
  githubRegistry,
  LOCATION,
  seed,
} from "./source-bindings/github-registry.ts";

const SLOW = 240_000;
/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;
const ISSUE = 12;

/** The second owner. The first is the one of every other first run. */
const OTHER = {
  repo: "other-owner/sample",
  ownerId: "9999",
  repositoryId: "1003",
} as const;
const OTHER_REGISTRY = {
  ...LOCATION,
  owner: "other-owner",
  ownerId: OTHER.ownerId,
  trackerInstanceIds: [],
};
/** Each owner's token for the Hub's reads and for the publisher. */
const READS = { first: "example-read-token-1", other: "example-read-token-2" };
const WRITES = {
  first: "example-publisher-token",
  other: "example-write-token-2",
};

const TOKENS_OF_OWNERS = [...Object.values(READS), ...Object.values(WRITES)];

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
const isSkipped =
  !postgres || !hasUserManager || skipsIsolation("the first run of two owners");

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

/** A request that reached a server, and the token it carried. */
interface Sent {
  readonly to: string;
  readonly token: string;
}

const bearerOf = (request: Request) => {
  const [scheme, value = ""] = (
    request.headers.get("authorization") ?? ""
  ).split(" ");
  return scheme === "Basic"
    ? Buffer.from(value, "base64").toString().replace("x-access-token:", "")
    : value;
};

/** One server address in front of the repositories of both owners. */
function openServer(sent: Sent[]) {
  const forges = new Map<string, Forge>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const [, owner = ""] =
        /^(?:\/api\/v3\/repos)?\/([^/]+)\/sample/.exec(pathname) ?? [];
      const forge = forges.get(owner);
      sent.push({ to: owner, token: bearerOf(request) });
      if (!forge) return Response.json({}, { status: 404 });
      const body = await request.bytes();
      return await fetch(`${forge.server}${pathname}${search}`, {
        method: request.method,
        headers: request.headers,
        decompress: false,
        ...(body.length ? { body } : {}),
      });
    },
  });
  return { forges, address: `http://127.0.0.1:${server.port}`, server };
}

/** What the agent leaves of either repository's issue. */
function plan(forge: Forge, text: string) {
  planAgent(suite, {
    files: {
      "a.patch": forge.patchOf(text),
      "pr.json": JSON.stringify({
        title: text.trim(),
        body: "Why.",
        draft: true,
      }),
      "jig-result.json": JSON.stringify({
        schema: "jig-worker-result/v1",
        summary: "Said more.",
        artifacts: [
          { artifactId: "patch", kind: "patch", relativePath: "a.patch" },
          { artifactId: "pr", kind: "pr-draft", relativePath: "pr.json" },
        ],
        proposedBranch: "main",
      }),
    },
    stdout: USAGE_LINE,
  });
}

/** The second owner's registry, which binds its repository to this Hub. */
async function otherRegistry(instanceId: string) {
  const registry = githubRegistry({ location: OTHER_REGISTRY });
  seed(registry.repository, [
    {
      "README.md": "Source bindings.\n",
      [`repos/${OTHER.repositoryId}.json`]: unmanagedRecordText(),
    },
  ]);
  const bound = await createSourceBindings({
    store: registry.store({ as: "admin" }),
    location: OTHER_REGISTRY,
    nowMs: registry.clock.nowMs,
  }).activate(
    {
      kind: "repository",
      forgeId: OTHER_REGISTRY.forgeId,
      ownerId: OTHER.ownerId,
      repoId: OTHER.repositoryId,
    },
    { instanceId, unresolvedSends: 0 },
  );
  if (isRefusal(bound)) throw new Error(bound.reason);
  return registry;
}

/** Answer each owner's token for that owner's repository and registry alone. */
function answerOwners(
  {
    apis,
    forge,
  }: Pick<Awaited<ReturnType<typeof openFirstRun>>, "apis" | "forge">,
  registry: Awaited<ReturnType<typeof otherRegistry>>,
  otherForge: Forge,
  sent: Sent[],
) {
  apis.state.app = async (request) => {
    const token = bearerOf(request);
    const isOther = token === READS.other;
    if (!isOther && token !== READS.first) return undefined;
    const url = new URL(request.url);
    const body = await request.text();
    const asksSource = /"query Jig(?!Registry)/.test(body);
    for (const [, owner = ""] of `${url.pathname} ${body}`.matchAll(
      /(?:\/repos\/|"owner":")([^/"]+)/g,
    ))
      sent.push({ to: owner, token });
    if (isOther && !asksSource)
      return await registry.fake.fetch(`https:/${url.pathname}${url.search}`, {
        method: request.method,
        headers: { authorization: "Bearer reader" },
        ...(body ? { body } : {}),
      });
    const answer = await fetch(request.url, {
      method: request.method,
      headers: {
        authorization: `Bearer ${asksSource ? TOKENS.github : TOKENS.registry}`,
      },
      ...(body ? { body } : {}),
    });
    if (!isOther) return answer;
    // The same answers, as the second owner's repository gives them.
    return new Response(
      (await answer.text())
        .replaceAll('"databaseId":1001', `"databaseId":${OTHER.repositoryId}`)
        .replaceAll('"databaseId":9001', `"databaseId":${OTHER.ownerId}`)
        .replaceAll("example-owner", "other-owner")
        .replaceAll(forge.baseSha, otherForge.baseSha),
      {
        status: answer.status,
        headers: { "Content-Type": "application/json" },
      },
    );
  };
}

test.skipIf(isSkipped)(
  "take an issue of each owner to a draft with that owner's tokens alone",
  async () => {
    await withProgram(async (program: Program) => {
      const { cwd, config, clock } = program;
      const secret = (name: string, text: string) => {
        const file = join(cwd, name);
        writeFileSync(file, `${text}\n`, { mode: 0o600 });
        return file;
      };
      const published: Sent[] = [];
      const reads: Sent[] = [];
      const front = openServer(published);
      const publisherFiles = {
        first: secret("first-owner-writes", WRITES.first),
        other: secret("other-owner-writes", WRITES.other),
      };
      await using world = await openFirstRun(suite, program, {
        repositories: [REPO, OTHER.repo],
        tokenFile: undefined,
        tokenFiles: {
          "example-owner": publisherFiles.first,
          "other-owner": publisherFiles.other,
        },
        server: front.address,
      });
      const { forge } = world;
      const otherRoot = join(cwd, "other-forge");
      mkdirSync(otherRoot);
      const otherForge = openForge(otherRoot, OTHER.repo, WRITES.other);
      otherForge.originIs(`https://${FORGE_HOST}/${OTHER.repo}.git`);
      front.forges.set("example-owner", forge);
      front.forges.set("other-owner", otherForge);
      try {
        // The host works for both, with one runner.
        const hostFile = join(cwd, "host.json");
        const host = JSON.parse(readFileSync(hostFile, "utf8"));
        host.repositories[OTHER.repo] = otherForge.clone;
        writeFileSync(hostFile, JSON.stringify(host));
        const shown = (repo: string) => ({
          number: ISSUE,
          state: "open",
          title: "Sample issue",
          body: "Say more.",
          repository_url: `https://api.${FORGE_HOST}/repos/${repo}`,
          labels: [],
        });
        const other = join(cwd, "other-issue.json");
        writeFileSync(other, JSON.stringify(shown(OTHER.repo)));
        const gh = join(cwd, "gh");
        renameSync(gh, `${gh}-first`);
        writeFileSync(
          gh,
          `#!/bin/sh\ncase "$*" in *repos/${OTHER.repo}/*) exec /bin/cat '${other}' ;; esac\nexec '${gh}-first' "$@"\n`,
        );
        chmodSync(gh, 0o755);

        const registry = await otherRegistry(config.instanceId);
        answerOwners(world, registry, otherForge, reads);
        const { registryTokenFile: _, linear: __, ...rest } = world.sources;
        const { tokenFile: ___, ...github } = rest.github;
        const { provenance: ____, ...location } = OTHER_REGISTRY;
        const hubFiles = {
          first: secret("first-owner-reads", READS.first),
          other: secret("other-owner-reads", READS.other),
        };
        const sources = {
          registries: [
            ...rest.registries,
            {
              ...location,
              repositoryId: String(registry.repository.id),
              rulesetAttestations: attested(registry),
            },
          ],
          github: {
            ...github,
            owners: [
              { ownerId: LOCATION.ownerId, tokenFile: hubFiles.first },
              { ownerId: OTHER.ownerId, tokenFile: hubFiles.other },
            ],
            repositories: [
              ...github.repositories,
              {
                owner: "other-owner",
                ownerId: OTHER.ownerId,
                name: "sample",
                repositoryId: OTHER.repositoryId,
              },
            ],
          },
        };
        await using anchor = await provisionAnchor(postgres ?? "");
        writeFileSync(config.recoveryUrlFile, anchor.writer);
        writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
        program.run("provision", { sources });
        clock.set(-HOLD_MS);
        const logs = await program.serve(
          async (listeners) => {
            world.hubIsAt(listeners);
            clock.set(0);
            const programs = program.enrollment(listeners.host, REPO);
            await programs.join({
              role: "dispatcher",
              label: "runner",
              scope: { repositories: [REPO, OTHER.repo], queues: ["default"] },
            });
            world.startUnit();
            await world.event("following");
            world.openIssue(ISSUE);
            const otherWork = `issue:github.com:${OTHER.repositoryId}:${ISSUE}`;

            // The second owner's work needs no file of the first owner.
            const away = (file: string) => renameSync(file, `${file}.away`);
            const back = (file: string) => renameSync(`${file}.away`, file);
            away(hubFiles.first);
            away(publisherFiles.first);
            plan(otherForge, "The other sample, and more.\n");
            // The dispatcher dies when the draft is open and nobody knows.
            otherForge.afterPull = () => {
              process.kill(world.mainPid(), "SIGKILL");
            };
            await programs.administer(["dispatch", `${OTHER.repo}#${ISSUE}`]);
            const proposal = await world.waiting(otherWork, "approval");
            // Nothing the attempt was given or left holds a token.
            for (const file of new Bun.Glob("**").scanSync(join(cwd, "state")))
              if (file !== "forge-token")
                expect(
                  TOKENS_OF_OWNERS.filter((token) =>
                    readFileSync(join(cwd, "state", file)).includes(token),
                  ),
                ).toEqual([]);
            // Its agent wrote down its whole environment.
            const [begun] = agentLog(suite);
            expect(begun).toMatchObject({ event: "started", env: {} });
            const environment = JSON.stringify(begun);
            for (const token of TOKENS_OF_OWNERS)
              expect(environment.includes(token)).toBe(false);
            world.approve(proposal);
            // It starts again only once each owner's token is there.
            back(publisherFiles.first);
            await world.event("recovered", otherWork);
            await world.event("released", otherWork);
            otherForge.afterPull = () => undefined;
            expect(world.attempts(otherWork)).toEqual(["completed"]);
            expect(otherForge.pulls).toMatchObject([
              { draft: true, title: "The other sample, and more." },
            ]);
            expect(forge.pulls).toEqual([]);
            expect(forge.branches()).toEqual([]);

            // And the first owner's needs none of the second.
            back(hubFiles.first);
            away(hubFiles.other);
            away(publisherFiles.other);
            plan(forge, "The sample, and more.\n");
            await programs.administer(["dispatch", `${REPO}#${ISSUE}`]);
            world.approve(await world.waiting(ISSUE, "approval"));
            await world.event("released", ISSUE);
            expect(world.attempts(ISSUE)).toEqual(["completed"]);
            expect(forge.pulls).toMatchObject([
              { draft: true, title: "The sample, and more." },
            ]);
            expect([forge.pushes, otherForge.pushes]).toEqual([1, 1]);
            expect(otherForge.pulls).toHaveLength(1);
          },
          { ...world.apis.start, overrides: { sources } },
        );

        const pairs = (sent: readonly Sent[]) =>
          [...new Set(sent.map(({ to, token }) => `${to} ${token}`))].sort();
        expect(pairs(published)).toEqual([
          `example-owner ${WRITES.first}`,
          `other-owner ${WRITES.other}`,
        ]);
        expect(pairs(reads)).toEqual([
          `example-owner ${READS.first}`,
          `other-owner ${READS.other}`,
        ]);
        // No token is in a log, the Hub's database or what a worker reads.
        const stored = readFileSync(config.databasePath, "latin1");
        const seen = [
          JSON.stringify(logs),
          world.output(),
          stored,
          world.ghEnvironment(),
          JSON.stringify([agentLog(suite), suite.model.asked]),
        ].join("\n");
        for (const token of TOKENS_OF_OWNERS)
          expect(seen.includes(token)).toBe(false);
      } finally {
        await otherForge.stop();
        await front.server.stop(true);
      }
    });
  },
  SLOW,
);
