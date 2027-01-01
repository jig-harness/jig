// Scope: one installed Hub, one enrolled host with the installed dispatcher in
// its own systemd unit, the installed harness with a stand-in agent, and one
// repository on a loopback forge: everything an owner sets up for a first run,
// through the files and commands of the README.
import { strict as assert } from "node:assert";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Runner } from "../../packages/dispatcher/src/host/config.ts";
import {
  attemptsDir,
  readAttempt,
} from "../../packages/harness/src/attempts.ts";
import { VERDICT } from "../../packages/harness/src/isolation.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { openForge } from "./first-run-forge.ts";
import { planAgent, USAGE_LINE } from "./harness/session.ts";
import {
  FORGE_HOST,
  homeEnv,
  installInto,
  type InstalledWith,
  SIGN_IN,
  type Suite,
} from "./harness/suite.ts";
import type { WorkShowReply } from "../../packages/protocol/src/contract/entry.ts";
import type { Program } from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import { list } from "./hub-read-fixture.ts";
import {
  ISSUE_PARTITION,
  issueDelivery,
  openSources,
  pullDelivery,
  readHub,
  SOONER_PRELOAD,
  sourcesConfig,
} from "./hub-sources-fixture.ts";

import {
  afterApproval,
  type Item,
  openHostUnit,
  soonerDiskRetry,
  workIdOf,
} from "./first-run-host.ts";

export const REPO = "example-owner/sample";
const FORGE_TOKEN = "example-publisher-token";
const OWNER = "front:owner@example.com";
const RENEW_MS = 60_000;

/** A request of the dispatcher to the Hub whose body holds `has`. The
 * dispatcher dies before it is sent, or once its answer is there. The path
 * `ANSWER` is the line in which the harness hands over the agent's result: the
 * dispatcher dies as soon as it did all it does at once with that line. */
export interface Cut {
  readonly path: string;
  readonly has?: string;
  readonly after?: true;
}

const ANSWER = "harness answer";
const RESULT = "/v1/work/result";
const RECONCILE = "/v1/effect/reconcile";

/** Every step between the end of an agent and the end of its attempt that
 * publishes `effects`, by a word of each and the proof of its end. The journal
 * gives an effect three tries, so one run cuts either how each is reserved or
 * how it is consumed. One run begins with the agent's answer, so that a later
 * process sees the agent's end, and the other with the end that the first
 * process saw. */
export const cutsOf = (
  effects: readonly (readonly [effect: string, proof: string])[],
  admission: "reserve" | "consume",
): readonly Cut[] =>
  [
    { path: RECONCILE, has: '"kind":"launch-exited"' },
    { path: RESULT, has: '"resultKind":"proposal"' },
    ...effects.flatMap(([effect, proof]) => [
      {
        path: `/v1/effect/${admission}`,
        // Only the reservation names its effect.
        ...(admission === "reserve" ? { has: effect } : {}),
      },
      { path: RECONCILE, has: proof },
    ]),
    { path: RESULT, has: '"resultKind":"terminal"' },
    { path: "/v1/lease/release" },
  ]
    .flatMap((cut): Cut[] => [cut, { ...cut, after: true }])
    .toSpliced(0, 0, ...(admission === "reserve" ? [{ path: ANSWER }] : []));

/** What the next agent leaves of an issue, at once or when it is told to. */
export function planChange(
  suite: Suite,
  { forge }: Pick<FirstRun, "forge">,
  text: string,
  stays = false,
  base = "main",
) {
  planAgent(suite, {
    files: {
      "a.patch": forge.patchOf(text, base),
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
    ...(stays ? { stays: "until signalled" } : {}),
  });
}

/** Writes the database's two logins where the Hub reads them and provisions it. */
export function provisionHub(
  { config, run }: Program,
  { writer, operator }: { writer: string; operator: string },
  sources: object,
) {
  writeFileSync(config.recoveryUrlFile, writer);
  writeFileSync(config.recoveryOperatorUrlFile, operator);
  run("provision", { sources });
}

/** Writes below the host's state directory that the dispatcher is refused, as
 * by a full disk. A program that it starts, such as git, is not refused. */
export interface RefusedWrites {
  /** What the system says of them. */
  readonly code: "ENOSPC" | "EROFS" | "EIO";
  /** Which files and directories, as a pattern of their path below the state
   * directory. Without one, all, and the journal of effects too. */
  readonly only?: string;
}

/** The part of the dispatcher's preload that refuses writes while `file` holds
 * a `RefusedWrites`. One that lies in `<file>.armed` begins with the line in
 * which the harness hands over the agent's result. */
const refusingWrites = (file: string, state: string) => `
const refusedAt = ${JSON.stringify(file)};
const refusedBelow = ${JSON.stringify(`${state}/`)};
const armRefusal = () => {
  if (existsSync(refusedAt + ".armed")) renameSync(refusedAt + ".armed", refusedAt);
};
{
  const fs = require("node:fs");
  const { Database } = require("bun:sqlite");
  const own = { appendFileSync, existsSync, readFileSync };
  const read = JSON.parse;
  const refuse = (what, path) => {
    if (!own.existsSync(refusedAt) || !String(path).startsWith(refusedBelow)) return;
    const { code, only } = read(own.readFileSync(refusedAt, "utf8"));
    const name = String(path).slice(refusedBelow.length);
    if (only !== undefined && !new RegExp(only).test(name)) return;
    // A full disk still renames, and takes other bytes in a file's own blocks.
    if ((what === "rename" || what === "overwrite") && code === "ENOSPC") return;
    own.appendFileSync(refusedAt + ".log", what + " " + name + "\\n");
    const said = what === "sqlite"
      ? { ENOSPC: "SQLITE_FULL", EROFS: "SQLITE_READONLY", EIO: "SQLITE_IOERR_WRITE" }[code]
      : code;
    throw Object.assign(new Error(said + ": refused by the test, " + what), { code: said });
  };
  const { openSync, mkdirSync, renameSync: rename } = fs;
  fs.openSync = (path, flags, ...rest) => {
    if (/[wa+]/.test(String(flags ?? "r")))
      refuse(flags === "r+" ? "overwrite" : "open", path);
    return openSync(path, flags, ...rest);
  };
  fs.mkdirSync = (path, ...rest) => {
    if (!own.existsSync(path)) refuse("mkdir", path);
    return mkdirSync(path, ...rest);
  };
  fs.renameSync = (from, to) => {
    refuse("rename", to);
    return rename(from, to);
  };
  require("node:module").syncBuiltinESMExports();
  const { query } = Database.prototype;
  const guarded = new WeakSet();
  Database.prototype.query = function (sql) {
    const statement = query.call(this, sql);
    if (/^\\s*(INSERT|UPDATE|DELETE)/i.test(sql) && !guarded.has(statement)) {
      guarded.add(statement);
      const run = statement.run;
      const { filename } = this;
      statement.run = (...values) => {
        refuse("sqlite", filename);
        return run.apply(statement, values);
      };
    }
    return statement;
  };
}
`;

/** `publisher` is what its owner sets beside the least. */
export async function openFirstRun(
  suite: Suite,
  program: Program,
  publisher: object = {},
  extra?: InstalledWith & { runner: Runner },
  /** How many agents the host runs at once. */
  slots = 1,
  /** Shorten only `diskWaits().until` retry pauses in full-disk walks. */
  diskRetriesSooner = false,
) {
  const { cwd, config, enrollment } = program;
  const at = (...parts: string[]) => join(cwd, ...parts);
  const apis = await openSources(config.instanceId);
  apis.start.preload = SOONER_PRELOAD;
  const forgeRoot = at("forge");
  mkdirSync(forgeRoot);
  const forge = openForge(forgeRoot, REPO, FORGE_TOKEN);
  forge.originIs(`https://${FORGE_HOST}/${REPO}.git`);
  apis.state.base = forge.baseSha;
  const issues = new Map<number, Record<string, unknown>>();
  const home = await installInto(
    suite,
    `first-run-${crypto.randomUUID()}`,
    suite.release,
    extra,
  );
  expectSpawnExit(home.ran, 0, "jig install");
  const { harness, manifest } = home.record();

  const state = at("state");
  mkdirSync(state, { mode: 0o700 });
  const secret = (name: string, text: string) => {
    const file = join(state, name);
    writeFileSync(file, text, { mode: 0o600 });
    return file;
  };
  const settings = {
    repositories: [REPO],
    tokenFile: secret("forge-token", `${FORGE_TOKEN}\n`),
    committer: { name: "Jig", email: "jig@example.test" },
    server: forge.server,
    ...publisher,
  };
  secret("publisher.json", JSON.stringify(settings));
  secret(
    "agent.env",
    `CLAUDE_CODE_OAUTH_TOKEN=${SIGN_IN}\nANTHROPIC_BASE_URL=${suite.model.url}\n`,
  );

  // The owner's own `gh`, which the agent never sees, reads the issue.
  const gh = at("gh");
  const env = at("gh.env");
  const slowGh = at("gh-slow");
  writeFileSync(
    gh,
    `#!/bin/sh
/usr/bin/env >> '${env}'
[ ! -e '${slowGh}' ] || /bin/sleep "$(/bin/cat '${slowGh}')"
for last; do :; done
case "$2 $last" in
  graphql*) exec /bin/cat '${cwd}/threads.json' ;;
  *"/logs") exec /bin/cat '${cwd}/job.log' ;;
  *"/pulls/"*|*"/comments?"*|*"/issues?"*)
    exec /usr/bin/curl -sf -H 'Authorization: Bearer ${FORGE_TOKEN}' "${forge.server}/api/v3/$last" ;;
esac
exec /bin/cat "${cwd}/issue-\${last##*/}.json"
`,
  );
  chmodSync(gh, 0o755);

  // The unsigned runner is skipped before a signed-in runner does the work.
  const runners: Runner[] = ["unsigned", "claude"].map((name) => ({
    name,
    kind: "claude",
    model: "claude-sonnet-5-5",
    procedure: "do-item",
    minutes: 5,
    slots,
    ...(name === "unsigned" ? { signIn: at("no-sign-in.env") } : {}),
  }));
  if (extra) runners.splice(1, 0, extra.runner);
  const hostFile = at("host.json");
  writeFileSync(
    hostFile,
    JSON.stringify({
      instance: config.instanceId,
      state,
      harness: {
        program: harness.path,
        manifestDigest: manifest.digest,
        packageDigest: harness.digest,
      },
      repositories: { [REPO]: forge.clone },
      runners,
      limit: slots,
      git: suite.git,
      gh,
    }),
  );

  // A minute between two renewals is three seconds here, and an approval ends
  // the pause of the publication that waits for it. No other time differs.
  const clock = at("renews-sooner.js");
  const killBeforeReport = at("kill-before-pull-report");
  const killPushAt = at("kill-push-at");
  const cutsFile = at("cuts.json");
  const restartGate = at("restart-gate");
  const exitReport = at("exit-report");
  const refusedWrites = at("refused-writes.json");
  const heldReads = at("held-hub-reads");
  writeFileSync(
    clock,
    `delete process.env.BUN_OPTIONS;
require(${JSON.stringify(at("clock.js"))});
const { appendFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } = require("node:fs");
const restartGate = ${JSON.stringify(restartGate)};
const restartBy = performance.now() + 20_000;
while (existsSync(restartGate) && performance.now() < restartBy) await Bun.sleep(20);
const parse = JSON.parse;
${refusingWrites(refusedWrites, state)}
const cutsAt = ${JSON.stringify(cutsFile)};
JSON.parse = (text, ...rest) => {
  const value = parse(text, ...rest);
  if (/^[a-z]+[.][a-z.]*proposed$/.test(value?.kind)) armRefusal();
  if (/^[a-z]+[.][a-z.]*proposed$/.test(value?.kind) && existsSync(cutsAt)) {
    const [cut, ...later] = parse(readFileSync(cutsAt, "utf8"));
    if (cut?.path === ${JSON.stringify(ANSWER)})
      setImmediate(() => {
        writeFileSync(cutsAt + ".tmp", JSON.stringify(later));
        renameSync(cutsAt + ".tmp", cutsAt);
        process.kill(process.pid, "SIGKILL");
      });
  }
  return value;
};
const fetch = globalThis.fetch;
globalThis.fetch = Object.assign((url, options) => {
  const heldReads = ${JSON.stringify(heldReads)};
  if (String(url).endsWith("/v1/read") && existsSync(heldReads)) {
    return (async () => {
      appendFileSync(heldReads, ".");
      while (existsSync(heldReads) && !options?.signal?.aborted) await Bun.sleep(20);
      return fetch(url, options);
    })();
  }
  const exitReport = ${JSON.stringify(exitReport)};
  if (String(url).endsWith("/v1/effect/reconcile") &&
      String(options?.body).includes('"kind":"launch-started"') &&
      existsSync(exitReport)) {
    return (async () => {
      writeFileSync(exitReport + ".waiting", "");
      while (existsSync(exitReport) && !options?.signal?.aborted) await Bun.sleep(20);
      return fetch(url, options);
    })();
  }
  const marker = ${JSON.stringify(killPushAt)};
  if (existsSync(marker)) {
    const step = readFileSync(marker, "utf8");
    const path = String(url);
    const body = String(options?.body);
    const before = step === "work/result"
      ? path.endsWith("/v1/work/result") && body.includes('"resultKind":"terminal"')
      : path.endsWith("/v1/effect/" + step) && (step === "consume" || body.includes("git-push-applied"));
    if (before) {
      unlinkSync(marker);
      process.kill(process.pid, "SIGKILL");
    }
  }
  if (String(url).endsWith("/v1/effect/reconcile") &&
      String(options?.body).includes("forge-write-applied") &&
      existsSync(${JSON.stringify(killBeforeReport)})) {
    unlinkSync(${JSON.stringify(killBeforeReport)});
    process.kill(process.pid, "SIGKILL");
  }
  const cuts = ${JSON.stringify(cutsFile)};
  const [cut, ...later] = existsSync(cuts) ? JSON.parse(readFileSync(cuts, "utf8")) : [];
  if (cut && String(url).endsWith(cut.path) && String(options?.body).includes(cut.has ?? "")) {
    writeFileSync(cuts + ".tmp", JSON.stringify(later));
    renameSync(cuts + ".tmp", cuts);
    if (!cut.after) process.kill(process.pid, "SIGKILL");
    return fetch(url, options).then(async (answer) => {
      await answer.arrayBuffer();
      process.kill(process.pid, "SIGKILL");
    });
  }
  return fetch(url, options);
}, fetch);
const wait = globalThis.setTimeout;
const pause = ${afterApproval(cwd)};
globalThis.setTimeout = Object.assign(
  (run, ms, ...rest) => pause(run, ms === ${RENEW_MS} ? 3_000 : ms, ...rest),
  wait,
);${diskRetriesSooner ? `\nglobalThis.setTimeout = ${soonerDiskRetry()};` : ""}
`,
  );
  const unit = openHostUnit({
    cwd,
    state,
    hostFile,
    preload: clock,
    output: at("dispatcher.jsonl"),
    errors: at("dispatcher.err"),
    env: homeEnv(suite, home.home),
    // Model the user manager's default cwd using the disposable home.
    ...(extra ? { workingDirectory: home.home } : {}),
  });
  const { mainPid } = unit;

  let token = "";
  let feedUrl = "";
  const programs = () => enrollment(hubUrl, REPO);
  let hubUrl = "";
  let webhooks = "";

  /** Tell the Hub as Relay does, under the owner's own grant. */
  async function control(
    route: "hold" | "release" | "stop" | "retry",
    item: Item,
  ) {
    const workId = workIdOf(item);
    const revision = readHub(config.databasePath, (db) =>
      db
        .query("SELECT evidence_rev FROM work_order WHERE work_id=?")
        .values(workId),
    ).flat()[0];
    const shown = await ask("/feed/work/show", "work.show", { workId });
    assert.equal(shown.status, 200, JSON.stringify(shown.answer));
    const { attempt, holds = [] } = (shown.answer as WorkShowReply).payload.row;
    if (route === "release") assert.equal(holds.length, 1);
    const { status, answer } = await ask(
      `/feed/requests/${route}`,
      `work.${route}`,
      {
        workId,
        idempotencyKey: crypto.randomUUID(),
        ...(route === "stop"
          ? { scope: "attempt", reason: "Not now" }
          : { expectedEvidenceRevision: Number(revision) }),
        ...(route === "hold" ? { reason: "Not now" } : {}),
        ...(route === "release" ? { holdId: holds[0]?.holdId } : {}),
        ...(route === "stop" || route === "retry" ? { attempt } : {}),
      },
    );
    assert.equal(status, 200, JSON.stringify(answer));
  }

  async function ask(path: string, kind: string, payload: object) {
    const response = await fetch(`${feedUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Jig-Shown-Occurrence": "1",
      },
      body: JSON.stringify({ kind, v: 1, id: crypto.randomUUID(), payload }),
    });
    const text = await response.text();
    return { status: response.status, answer: JSON.parse(text) as unknown };
  }

  async function deliver(delivery: ReturnType<typeof issueDelivery>) {
    const answer = await sendRequest(new URL(webhooks), {
      path: "/webhooks/github",
      ...delivery,
      headers: delivery.headers.map(([name, value]) => [
        name,
        name === "X-GitHub-Delivery" ? crypto.randomUUID() : value,
      ]),
    });
    assert.equal(answer.status, 202);
  }

  return {
    ...unit,
    /** Where the stand-ins of the owner's programs find what they print. */
    cwd,
    /** The frozen evidence of the attempt that runs now. */
    snapshots: () =>
      [...new Bun.Glob("**/snapshots/*.json").scanSync(state)].map((file) =>
        readFileSync(join(state, file), "utf8"),
      ),
    apis,
    forge,
    /** What the harness itself says of its launches: the record of each attempt
     * under way, and what every isolation check so far found. */
    launches: () => {
      const dir = attemptsDir(home.recordFile);
      return {
        underWay: readdirSync(dir).flatMap((name) => {
          const read = readAttempt(join(dir, name));
          assert(read.ok, "the launch record can be read");
          return read.value ?? [];
        }),
        verdicts: readFileSync(at("dispatcher.err"), "utf8")
          .split("\n")
          .filter((line) => VERDICT.test(line)),
      };
    },
    control,
    sources: sourcesConfig(cwd, apis.registry),
    publisherToken: settings.tokenFile,
    /** What git and gh were started with. */
    ghEnvironment: () => readFileSync(env, "utf8"),
    hubIsAt(listeners: { host: string; feed: string; webhooks: string }) {
      hubUrl = listeners.host;
      feedUrl = listeners.feed;
      webhooks = listeners.webhooks;
    },
    /** GitHub tells the Hub that something about a pull request changed. */
    async tellOfPull(number: number) {
      const delivery = pullDelivery({
        number,
        action: "synchronize",
        pull_request: {
          id: 70_000 + number,
          number,
          head: { sha: forge.baseSha },
          base: { sha: forge.baseSha, ref: "main" },
          updated_at: Temporal.Now.instant().toString(),
        },
      });
      await deliver(delivery);
    },
    /** A person sets the labels of an issue, and the Hub comes to know it. */
    async label(issue: number, ...labels: string[]) {
      const updatedAt = Temporal.Now.instant().toString();
      const named = list(labels.map((name) => ({ name })));
      issues.set(issue, { number: issue, updatedAt, labels: named });
      apis.open([...issues.values()]);
      await deliver(issueDelivery(updatedAt, issue));
      await eventually(`the labels of ${issue}`, () => {
        const known = readHub(config.databasePath, (db) =>
          db
            .query<{ label: string }, [string, string]>(
              "SELECT value_text AS label FROM item_facet WHERE p=? AND item=? AND facet='issue-label'",
            )
            .all(ISSUE_PARTITION, JSON.stringify(["1001", String(issue)])),
        );
        return known.map(({ label }) => label).join() === labels.join();
      });
    },
    /** What Relay shows of one piece of work, once the Hub knows it. */
    async work(item: Item) {
      const payload = { workId: workIdOf(item) };
      const shown = await ask("/feed/work/show", "work.show", payload);
      return shown.status === 200 ? shown.answer : undefined;
    },
    /** Enroll the host, and give its owner a token for the controls. */
    async enroll() {
      await programs().join({
        role: "dispatcher",
        label: "runner",
        scope: { repositories: [REPO], queues: ["default"] },
        slots,
      });
      writeFileSync(
        at("owner.json"),
        JSON.stringify({
          capabilities: ["work.read", "work.operate", "fleet.read"],
          repositories: [REPO],
          fleetScope: "all",
        }),
      );
      await programs().administer(["allow", OWNER, "--scope", "owner.json"]);
      const given = await programs().administer([
        "token",
        OWNER,
        "--class",
        "human-cli",
      ]);
      token = given.token;
    },
    /** Write an issue at its source, where the Hub and the host read it. */
    openIssue(issue: number) {
      issues.set(issue, { number: issue });
      apis.open([...issues.values()]);
      writeFileSync(
        at(`issue-${issue}.json`),
        JSON.stringify({
          number: issue,
          state: "open",
          title: "Sample issue",
          body: "Say more.",
          repository_url: `https://api.${FORGE_HOST}/repos/${REPO}`,
          labels: [],
        }),
      );
    },
    dispatch: (issue: number, code?: number) =>
      programs().administer(["dispatch", `${REPO}#${issue}`], code),
    /** Hand the Hub a pull request that none of its attempts opened. */
    takeOver: (pull: number | string, code?: number, issue?: string) =>
      programs().administer(
        [
          "take-over",
          typeof pull === "string" ? pull : `${REPO}#${pull}`,
          ...(issue === undefined ? [] : ["--issue", issue]),
        ],
        code,
      ),
    /** The owner looked at the destination: the one open effect is not there. */
    async decideAbsent() {
      const { administer } = programs();
      const [effect, ...others] = await administer(["resolve-effect"]);
      assert(effect && others.length === 0, "one effect waits");
      await administer([
        "resolve-effect",
        effect.reservationId,
        "--not-applied",
        "--checked",
        "The branch is not there",
        "--sender",
        "The push ended",
        "--destination",
        "The forge refused the request",
      ]);
    },
    /** The runners the host passes over, as the Hub last heard. */
    passedOver: () =>
      readHub(config.databasePath, (db) =>
        db
          .query(
            `SELECT json_extract(w.value,'$.provider') FROM observation AS o,
              json_each(o.details,'$.payload.accountWalls') AS w
              WHERE o.source='host-status' AND o.observed_ms=
                (SELECT MAX(observed_ms) FROM observation WHERE source='host-status')`,
          )
          .values(),
      ).flat(),
    /** What the host said last of its room. */
    limits: () => {
      const [details] = readHub(config.databasePath, (db) =>
        db
          .query(
            "SELECT details FROM observation WHERE source='host-status' ORDER BY observed_ms DESC,revision DESC LIMIT 1",
          )
          .values(),
      ).flat();
      return details === undefined
        ? undefined
        : (JSON.parse(String(details)).payload as {
            readonly limitedBy?: string;
            readonly usableSlots?: number;
            readonly unplacedWork?: readonly object[];
          });
    },
    /** Every attempt of an issue, by how it ended. */
    attempts: (issue: Item) =>
      readHub(config.databasePath, (db) =>
        db
          .query(
            "SELECT terminal FROM attempt WHERE work_id=? ORDER BY attempt_no",
          )
          .values(workIdOf(issue)),
      ).flat(),
    leaseExpiry: (issue: Item) =>
      Number(
        readHub(config.databasePath, (db) =>
          db
            .query(
              "SELECT expires_ms FROM attempt WHERE work_id=? ORDER BY attempt_no DESC LIMIT 1",
            )
            .values(workIdOf(issue)),
        ).flat()[0],
      ),
    /** Every effect of an issue, by kind and state. */
    effects: (issue: Item) =>
      readHub(config.databasePath, (db) =>
        db
          .query(
            "SELECT attempt_no,effect_kind,status FROM effect WHERE work_id=? ORDER BY rowid",
          )
          .values(workIdOf(issue)),
      ).map((row) => row.join(" ")),
    async duringRestart(action: () => void | Promise<void>) {
      writeFileSync(restartGate, "");
      try {
        process.kill(mainPid(), "SIGKILL");
        await action();
      } finally {
        rmSync(restartGate, { force: true });
      }
    },
    /** Kill it at one request once `begin` is done, and start the next one after
     * `action`. */
    async duringCut(cut: Cut, begin: () => void, action: () => void) {
      writeFileSync(restartGate, "");
      try {
        writeFileSync(cutsFile, JSON.stringify([cut]));
        begin();
        await eventually(
          "the dispatcher is killed",
          () => readFileSync(cutsFile, "utf8") === "[]",
        );
        action();
      } finally {
        rmSync(restartGate, { force: true });
      }
    },
    killBeforePullReport: () => writeFileSync(killBeforeReport, ""),
    holdExitReport: () => writeFileSync(exitReport, ""),
    releaseExitReport: () => rmSync(exitReport, { force: true }),
    exitReportWaiting: () => existsSync(`${exitReport}.waiting`),
    /** Each call of the host's gh takes `seconds` longer until released. */
    slowGh(seconds = 0.4) {
      writeFileSync(slowGh, String(seconds));
      return {
        [Symbol.dispose]: () => rmSync(slowGh, { force: true }),
      };
    },
    /** Change the issue file that the host's gh reads, without telling the Hub. */
    editIssue(issue: number, edit: object) {
      const file = at(`issue-${issue}.json`);
      writeFileSync(
        file,
        JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...edit }),
      );
    },
    /** Hold world reads until their real request deadlines or until released. */
    holdHubReads() {
      writeFileSync(heldReads, "");
      return {
        attempts: () => readFileSync(heldReads, "utf8").length,
        [Symbol.dispose]: () => rmSync(heldReads, { force: true }),
      };
    },
    /** Refuse the dispatcher's writes from now on, or from the next result that
     * a harness hands over, until the answer is called. */
    refuseWrites(refused: RefusedWrites, from: "now" | "answer" = "now") {
      const armed = `${refusedWrites}.armed`;
      writeFileSync(`${refusedWrites}.next`, JSON.stringify(refused));
      renameSync(
        `${refusedWrites}.next`,
        from === "now" ? refusedWrites : armed,
      );
      return () => {
        rmSync(armed, { force: true });
        rmSync(refusedWrites, { force: true });
      };
    },
    /** Every write that was refused so far. */
    refusedWrites: () =>
      existsSync(`${refusedWrites}.log`)
        ? readFileSync(`${refusedWrites}.log`, "utf8").trim().split("\n")
        : [],
    killRoundPushBefore: (step: "consume" | "reconcile" | "work/result") =>
      writeFileSync(killPushAt, step),
    /** Kill the dispatcher at each of these, one after the other. */
    killAt: (cuts: readonly Cut[]) =>
      writeFileSync(cutsFile, JSON.stringify(cuts)),
    /** The cuts that the dispatcher has not come to. */
    cutsLeft: (): readonly Cut[] => JSON.parse(readFileSync(cutsFile, "utf8")),
    /** Wait for each scheduled cut to run, giving each restart its own deadline. */
    async throughCuts(total: number) {
      for (let left = total; left > 0; left -= 1) {
        await eventually(
          `cut ${total - left + 1} of ${total}`,
          () => JSON.parse(readFileSync(cutsFile, "utf8")).length < left,
        );
      }
    },
    expireLease: () => program.clock.set(310_000),
    locks: (issue: Item) =>
      readHub(config.databasePath, (db) =>
        db
          .query("SELECT resource_kind FROM exclusive_target WHERE work_id=?")
          .values(workIdOf(issue)),
      ),
    async [Symbol.asyncDispose]() {
      unit[Symbol.dispose]();
      await forge.stop();
      await apis[Symbol.asyncDispose]();
    },
  };
}

export type FirstRun = Awaited<ReturnType<typeof openFirstRun>>;
