// Scope: a real dispatcher host (hostAttempts, hostEffects, runners, seats and
// slots) on a real Hub, with a bare Git repository behind HTTP and pull request
// #7 on branch `topic`. Its harness only notes that it was launched.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { unshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { hostAttempts } from "../../packages/dispatcher/src/host/attempt.ts";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { hostEffects } from "../../packages/dispatcher/src/host/publication.ts";
import { openRunners } from "../../packages/dispatcher/src/host/runners.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import { openSlots } from "../../packages/dispatcher/src/host/slot.ts";
import { openDisk } from "./dispatcher-loop-fixture.ts";
import { openForge } from "./first-run-forge.ts";
import { openHost, request, scope } from "./hub-enrollment-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { ISSUE, pullOnHub, REPO, ROUND } from "./hub-rounds-fixture.ts";

export const TOKEN = "test-publisher-token";

function makeStubHarness(dir: string) {
  const launchedFile = join(dir, "launched.flag");
  const impl = join(dir, "stub-harness.ts");
  const script = join(dir, "stub-harness");
  const digest = `sha256:${"a".repeat(64)}`;
  writeFileSync(
    impl,
    `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv[2] === "limits") {
  process.stdout.write(JSON.stringify({ state: "unknown" }) + "\\n");
  process.exit(0);
}
if (process.argv[2] === "verify") process.exit(0);
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const frame = JSON.parse(line);
  if (frame.kind === "harness.handshake") {
    process.stdout.write(JSON.stringify({
      kind: "harness.handshake",
      v: 1,
      id: "a".repeat(32),
      replyTo: frame.id,
      payload: {
        harnessDigest: ${JSON.stringify(digest)},
        protocolVersion: 1,
        supportedWorkflows: ["pickup", "review.respond", "ci.repair", "conflict.resolve", "followup.execute"],
        ready: true,
      },
    }) + "\\n");
  } else {
    writeFileSync(${JSON.stringify(launchedFile)}, frame.kind);
    process.exit(99);
  }
}
`,
  );
  writeFileSync(
    script,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-install ${JSON.stringify(impl)} "$@"\n`,
    { mode: 0o755 },
  );
  return { script, launchedFile };
}

function makeStubGh(dir: string, server: string) {
  const script = join(dir, "stub-gh");
  writeFileSync(
    script,
    `#!/bin/sh
for last; do :; done
case "$2 $last" in
  graphql*) echo '{"data":{"nodes":[]}}'; exit 0 ;;
  *) exec /usr/bin/curl -sf -H "Authorization: Bearer ${TOKEN}" "${server}/api/v3/$last" ;;
esac
`,
    { mode: 0o755 },
  );
  chmodSync(script, 0o755);
  return script;
}

interface RoundHostOptions<Bases> {
  /** The beginning of the name of its temporary folder. */
  readonly folder: string;
  /** Commits on `main` after the branch began, before the pull request opens. */
  readonly makeBases: (forge: ReturnType<typeof openForge>) => Bases;
  /** The Hub takes the first result, and its answer is lost. */
  readonly dropFirstResult?: boolean | undefined;
  /** Runs after the launch was admitted, before the host looks once more. */
  readonly beforeHandOver?: () => void;
}

export async function openRoundHost<Bases>({
  folder,
  makeBases,
  dropFirstResult: dropsFirst = false,
  beforeHandOver,
}: RoundHostOptions<Bases>) {
  const workDir = mkdtempSync(join(tmpdir(), folder));
  const forgeRoot = join(workDir, "forge");
  mkdirSync(forgeRoot);
  const forge = openForge(forgeRoot, REPO, TOKEN);
  const tokenFile = join(workDir, "token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });

  const headSha = forge.fork("topic", "pr version\n");
  const bases = makeBases(forge);
  forge.pulls.push({
    number: 7,
    draft: false,
    title: "Conflict PR",
    body: "",
    head: "topic",
    base: "main",
  });

  const on = await pullOnHub(ISSUE);
  const enrolledHost = openHost(on.scratch, on.hub, "dispatcher");
  const enrolled = await enrolledHost.join({
    ...request,
    scope: { ...scope, repositories: [REPO] },
    totalSlots: 1,
  });
  const stateDir = join(on.scratch.directory, "dispatcher");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const harness = makeStubHarness(workDir);
  const gh = makeStubGh(workDir, forge.server);
  const config = parseHostConfig({
    instance: enrolledHost.state.current().instanceId,
    state: stateDir,
    harness: {
      program: harness.script,
      manifestDigest: `sha256:${"a".repeat(64)}`,
      packageDigest: `sha256:${"a".repeat(64)}`,
    },
    repositories: { [REPO]: forge.clone },
    execution: {
      model: "claude-sonnet-5-5",
      procedure: "do-item",
      minutes: 5,
    },
    git: unshimmedGit(),
    gh,
  });
  writeFileSync(
    config.publisherFile,
    JSON.stringify({
      repositories: [REPO],
      tokenFile,
      server: forge.server,
      committer: { name: "Jig", email: "jig@example.test" },
    }),
    { mode: 0o600 },
  );

  const clock = {
    now: () => on.scratch.clock.now(),
    sleep: (ms: number, signal?: AbortSignal) =>
      sleep(Math.min(ms, 20), signal),
  };

  let droppedResults = 0;
  let sharedEffects: ReturnType<typeof hostEffects> | undefined;
  function makeHost(dropFirstResult: boolean) {
    const rawHub = hostHub(enrolledHost.state, clock);
    const wrappedClient: typeof rawHub.client = dropFirstResult
      ? {
          ...rawHub.client,
          async signed(path, message, signer, check, signal) {
            const reply = await rawHub.client.signed(
              path,
              message,
              signer,
              check,
              signal,
            );
            if (path === "/v1/work/result" && droppedResults === 0) {
              droppedResults += 1;
              throw new HubRefusal(
                "hub-unreachable",
                "simulated lost HTTP answer",
              );
            }
            return reply;
          },
        }
      : rawHub.client;
    const hub = { ...rawHub, client: wrappedClient };
    const events: { event: string; details?: object }[] = [];
    const log = (event: string, details?: object): void => {
      events.push(details ? { event, details } : { event });
    };
    if (!sharedEffects) {
      sharedEffects = hostEffects(
        config,
        enrolled.hostId,
        hub,
        clock,
        log,
        clock.sleep,
      );
    }
    const effects = sharedEffects;
    const runners = openRunners({
      config,
      unitSignIn: { CLAUDE_CODE_OAUTH_TOKEN: "test-token" },
      forEvery: {},
      clock,
      log: () => undefined,
      changed: () => undefined,
    });
    const seats = openSeats(
      config,
      runners.isUsable,
      () => undefined,
      join(config.state, "turns.json"),
      runners.isUnread,
    );
    const slots = openSlots(
      join(config.state, "slots"),
      join(config.state, "slot.json"),
    );
    const shutdown = new AbortController();
    const attempts = hostAttempts(
      {
        config,
        hub,
        slots,
        disk: openDisk(),
        ...effects,
        ...(beforeHandOver
          ? {
              conflictRefusal: async (offer, grant, signal, afterAdmission) => {
                if (afterAdmission) beforeHandOver();
                return await effects.conflictRefusal?.(
                  offer,
                  grant,
                  signal,
                  afterAdmission,
                );
              },
            }
          : {}),
        clock,
        log,
      },
      seats,
      runners,
      shutdown.signal,
    );
    return { hub, effects, slots, attempts, shutdown, events };
  }

  let current = makeHost(dropsFirst);

  return {
    forge,
    headSha,
    bases,
    on,
    harness,
    enrolled,
    enrolledHost,
    get host() {
      return current;
    },
    get droppedResults() {
      return droppedResults;
    },
    restartHost(dropFirstResult = false) {
      current.shutdown.abort();
      current = makeHost(dropFirstResult);
      return current;
    },
    work: () => on.hub.hub.workItem(ROUND, [String(REPO_ID)]),
    async [Symbol.asyncDispose]() {
      current.shutdown.abort();
      forge.stop();
      await on[Symbol.asyncDispose]();
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}
