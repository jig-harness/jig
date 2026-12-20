// Scope: one installed Hub for the recovery scenarios, as separate processes: the
// program itself with its listeners, its own commands, the dispatcher of one
// enrolled host, and a viewer with a token. Only the sources are stand-ins, and
// the recovery log where no PostgreSQL server is at hand. Every process reads
// one clock, which stands still between two steps of a test.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openEnrollmentState } from "../../../packages/dispatcher/src/enrollment/state.ts";
import { measureProgram } from "../../../packages/protocol/src/package-digest.ts";
import { signedBy } from "../hub-enrollment-fixture.ts";
import { type Program, withProgram } from "../hub-program-install.ts";
import { HubFixtureError } from "../hub-server-data.ts";
import { openSources, sourcesConfig } from "../hub-sources-fixture.ts";
import { post } from "../hub-viewer-fixture.ts";
import { ALICE, frame } from "../hub-viewer-requests.ts";
import { INSTANCE, openStore, type StoreKind } from "./recovery-store.ts";

export const REPO = "example-owner/sample";
/** A new or restored Hub admits nothing for at least this long. */
export const HOLD_MS = 360_000;
const root = join(import.meta.dirname, "../../..");

/** Put the SQLite recovery log where the program opens its PostgreSQL one. */
async function useLocalLog({ cwd, config }: Program) {
  const built = await Bun.build({
    entrypoints: [join(root, "packages/hub/src/main.ts")],
    outdir: join(cwd, "hub"),
    root,
    target: "bun",
    format: "esm",
    naming: "[name].js",
    plugins: [
      {
        name: "local-recovery-log",
        setup(build) {
          build.onResolve(
            { filter: /recovery-log\/postgres\.ts$/ },
            ({ importer }) =>
              importer.endsWith("local-postgres.ts")
                ? undefined
                : { path: join(import.meta.dirname, "local-postgres.ts") },
          );
        },
      },
    ],
  });
  if (!built.success) throw new HubFixtureError(built.logs.join("\n"));
  config.expectedPackageDigest = measureProgram(join(cwd, "hub"));
}

type Listeners = Parameters<Parameters<Program["serve"]>[0]>[0];
export type Reply = Awaited<ReturnType<ReturnType<typeof signedBy>>>;

/** The enrolled host as its own requests on the wire, signed by its key. */
function hostOn({ cwd, clock }: Program) {
  const current = () =>
    openEnrollmentState(join(cwd, "state"), INSTANCE).current();
  return {
    current,
    /** Send one signed request, to this Hub or to another that has its key. */
    async ask(
      path: string,
      kind: string,
      payload: object,
      { hubUrl = current().hubUrl, enrollment = current() } = {},
    ): Promise<Reply & { payload: Record<string, unknown> }> {
      const message = { kind, v: 1, id: crypto.randomUUID(), payload };
      const reply = await signedBy(
        enrollment,
        { ...enrollment, hubUrl },
        clock,
        path,
        message,
        {
          "x-jig-recovery-epoch": String(enrollment.recoveryEpoch),
          "x-jig-authority-generation": String(enrollment.authorityGeneration),
        },
      )();
      return reply as Reply & { payload: Record<string, unknown> };
    },
  };
}

/** One JSON reply of a listener to a viewer's bearer token. */
async function viewerAsks(
  feed: string,
  token: string,
  path: string,
  kind: string,
  payload: object,
) {
  const reply = await post(new URL(feed), path, frame(kind, payload), token);
  const body = (await reply.json()) as { payload: Record<string, unknown> };
  return { status: reply.status, payload: body.payload };
}

async function open(program: Program, kind: StoreKind) {
  const { cwd, config, clock, serve, enrollment } = program;
  if (kind === "SQLite") await useLocalLog(program);
  const apis = await openSources(config.instanceId);
  const sources = sourcesConfig(cwd, apis.registry);
  const store = await openStore(kind, cwd, config);
  const overrides = { sources };
  const start = { ...apis.start, overrides };
  const startedAtMs =
    Math.floor(Temporal.Now.instant().epochMilliseconds / 1_000) * 1_000;
  clock.freeze(startedAtMs);
  let listeners: Listeners | undefined;
  const address = () => listeners ?? assert.fail("the Hub does not serve");

  return {
    ...program,
    apis,
    store,
    startedAtMs,
    host: hostOn(program),
    /** Start the Hub, and stop it cleanly or kill it after the walk. */
    serve: (walk: () => Promise<void>, crash = false) =>
      serve(
        async (opened) => {
          listeners = opened;
          try {
            await walk();
          } finally {
            listeners = undefined;
          }
        },
        { ...start, crash },
      ),
    /** Start another Hub on another copy of the database and other ports, and
     * kill it after the walk. It reads no source, so it decides nothing on its
     * own. The ports of this Hub stay reserved for it. */
    async serveCopy(
      databasePath: string,
      walk: (hostUrl: string) => Promise<void>,
    ) {
      const own = { ...config.listeners };
      const free = { hostname: "127.0.0.1", port: 0 };
      const other = { webhooks: free, host: free, feed: free, auth: free };
      await serve(
        async ({ host }) => {
          Object.assign(config.listeners, own);
          await walk(host);
        },
        {
          ...start,
          overrides: { databasePath, listeners: other },
          crash: true,
        },
      );
    },
    /** Run one command of the Hub to its end. */
    command: (
      action: "provision" | "start" | "backup" | "restore",
      refusal?: string,
      args?: string[],
    ) => program.run(action, overrides, refusal, args),
    /** The restore command, which verifies the sources over the network. */
    async restore() {
      const { exitCode, stdout, stderr } = await program.runBeside(
        "restore",
        start,
      );
      assert.equal(exitCode, 0, stderr);
      return JSON.parse(stdout).restored as Record<string, unknown>;
    },
    programs: () => enrollment(address().host, REPO),
    viewer: {
      /** Allow the viewer these capabilities and no others. */
      allow(capabilities: readonly string[]) {
        writeFileSync(
          join(cwd, "viewer.json"),
          JSON.stringify({ capabilities, repositories: [REPO] }),
        );
        return enrollment(address().host, REPO).administer([
          "allow",
          ALICE,
          "--scope",
          "viewer.json",
        ]);
      },
      ask: (token: string, path: string, kind: string, payload: object) =>
        viewerAsks(address().feed, token, path, kind, payload),
    },
    /** The signed answer to whoever asks a Hub for its epoch. */
    async epoch(hostUrl: string = address().host) {
      const reply = await post(
        new URL(hostUrl),
        "/v1/epoch",
        frame("epoch.fetch", { challenge: "c".repeat(43) }),
      );
      const { payload } = (await reply.json()) as {
        payload: Record<string, unknown>;
      };
      return { ...payload, signed: reply.headers.has("x-jig-signature") };
    },
    /** Rows of the Hub's database, read beside it. */
    rows(sql: string, databasePath = config.databasePath) {
      using db = new Database(databasePath, { readonly: true });
      return db.query<Record<string, unknown>, []>(sql).all();
    },
    /** Lose the database with everything SQLite keeps beside it. */
    loseDatabase() {
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(config.databasePath + suffix, { force: true });
    },
    async [Symbol.asyncDispose]() {
      await store[Symbol.asyncDispose]();
      await apis[Symbol.asyncDispose]();
    },
  };
}

export type Installation = Awaited<ReturnType<typeof open>>;

export const withInstallation = (
  kind: StoreKind,
  check: (hub: Installation) => Promise<void>,
) =>
  withProgram(async (program) => {
    await using hub = await open(program, kind);
    await check(hub);
  });

/** Tell the gate command what this run found, when it is the one that asks. */
export function recordFacts(facts: Record<string, string | number | boolean>) {
  const file = process.env.JIG_RECOVERY_GATE_FACTS;
  if (file) appendFileSync(file, `${JSON.stringify(facts)}\n`);
}
