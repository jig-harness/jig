/**
 * Erasing a study's responses without breaking a resumed run, and keeping
 * the stop times that set its grading deadline across interrupted reruns.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { expectSpawnExited } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { withLedgerPath } from "../../../plugin/shared/outbound/ledger.ts";
import { currentMs, isoFromMs } from "../../../plugin/shared/time.ts";
import { sha256 } from "../canonical.ts";
import { currentAuthority } from "../grants.ts";
import { settled } from "../pilot/test-pilot.ts";
import {
  type Attempts,
  beginCheck,
  findAttempt,
  markSending,
  openAttempts,
  recordOutcome,
  reserveJudge,
  settleJudge,
} from "../spend.ts";
import { studyDirectory } from "../store/location.ts";
import {
  checkReport,
  disposition,
  finding,
  judgeReport,
  openExample,
  type Overrides,
  put,
  sha,
  study,
  studyCase,
} from "../store/test-data.ts";
import type { Store } from "../store/store.ts";
import { INSTANCE, REPOSITORY, type TestHost, testHost } from "../test-host.ts";
import { provider } from "../test-judge.ts";
import { attemptsPath, eraseStudy, type RunLog, runStudy } from "./execute.ts";
import { GRADES_FILE, RUN_FILE } from "./files.ts";
import type { StudyHost } from "./host.ts";
import { readyStudy, selectStudy } from "./prepare.ts";
import {
  openStudy,
  readOwn,
  sealStudy,
  type Sealed,
  type SealedStudy,
  writeOwn,
} from "./seal.ts";
import { readStudy } from "./study-file.ts";
import { judging, studyBed } from "./test-study.ts";

const MANIFEST = "a".repeat(64);
const TOKEN = "s-example";
const KEY = { study: TOKEN, instance: INSTANCE, case: "T" };
const USAGE = { inputTokens: 1_000, outputTokens: 100 };
const CHECKED = checkReport("T", [finding("A")]);
const JUDGED = judgeReport("T", [disposition("A")]);

let host: TestHost;
let attempts: Attempts;
let store: Store;
let sealedStudy: SealedStudy;

function studyHost(): StudyHost {
  return {
    env: { JIG_HOME: host.dir },
    grants: host.sources,
    examine: async () => {
      throw new Error("not used");
    },
    now: currentMs,
  };
}

const here = <T>(body: () => T): T => withLedgerPath(host.ledger, body);
const frozen = (report: Overrides) => {
  const text = JSON.stringify(report);
  return ok({ text, digest: sha256(text), redactions: 0 });
};
const authority = () => settled(currentAuthority(host.request, host.sources));

function recordCheck(): void {
  const { limits } = authority();
  const check = settled(beginCheck(attempts, KEY, MANIFEST, limits));
  settled(recordOutcome(attempts, check, frozen(CHECKED)));
}

function recordJudge(): void {
  here(() => {
    const { limits, route } = authority();
    const judge = settled(
      reserveJudge(attempts, KEY, MANIFEST, {
        repository: REPOSITORY,
        route,
        limits,
        worstMicros: 90_000,
      }),
    );
    markSending(attempts, judge);
    settleJudge(attempts, judge, USAGE);
    settled(recordOutcome(attempts, judge, frozen(JUDGED)));
  });
}

beforeEach(() => {
  host = testHost();
  attempts = settled(openAttempts(attemptsPath(studyHost())));
  store = openExample();
  const [instance] = study().instances as Overrides[];
  const cases = [studyCase("T", { instance: INSTANCE })];
  const { id } = put(
    store,
    study({
      sealedAt: isoFromMs(currentMs() - 1_000),
      instances: [
        { ...instance, instance: INSTANCE, definition: sha("other") },
      ],
      cases,
      exclusions: [],
    }),
  );
  const directory = studyDirectory(store.directory, id);
  mkdirSync(directory, { recursive: true });
  const record = store.facts(currentMs() + 1_000).studies[0]?.record;
  if (record === undefined) throw new Error("missing study record");
  const sealed = {
    id,
    token: TOKEN,
    runs: [
      {
        instance: INSTANCE,
        digest: "a".repeat(64),
        maximum_micros: 5_000_000,
        cases: [{ case: "T", manifest: MANIFEST, incomplete: null }],
      },
    ],
  } as unknown as Sealed;
  sealedStudy = { sealed, record, store, directory };
});

afterEach(() => {
  store.close();
  host.cleanup();
});

describe("eraseStudy", () => {
  test("refuses while a case still awaits its judge, leaving the check response intact", () => {
    recordCheck();
    const result = eraseStudy(sealedStudy, studyHost());
    expect(result).toMatchObject({
      ok: false,
      failure: { code: "unfinished" },
    });
    // Re-open because eraseStudy closes or keeps attempts; the check's response must remain intact.
    const reopened = settled(openAttempts(attemptsPath(studyHost())));
    expect(findAttempt(reopened, KEY, "check")?.response).not.toBeNull();
  });

  test("erases once every scheduled case is finished", () => {
    recordCheck();
    recordJudge();
    const result = eraseStudy(sealedStudy, studyHost());
    expect(result).toEqual({
      ok: true,
      value: { erased: 2, walTruncated: true },
    });
  });

  test("erases an unfinished study once it is graded", () => {
    recordCheck();
    settled(writeOwn(sealedStudy.directory, GRADES_FILE, { version: 1 }));
    const result = eraseStudy(sealedStudy, studyHost());
    expect(result).toEqual({
      ok: true,
      value: { erased: 1, walTruncated: true },
    });
  });

  test("erases an unfinished study once its stored words have expired", () => {
    recordCheck();
    // Copy the check into the store first, then expire it.
    expect(eraseStudy(sealedStudy, studyHost())).toMatchObject({
      ok: false,
      failure: { code: "unfinished" },
    });
    settled(store.expire(currentMs() + 1_000, 0));
    const result = eraseStudy(sealedStudy, studyHost());
    expect(result).toEqual({
      ok: true,
      value: { erased: 1, walTruncated: true },
    });
  });
});

test("keeps both stop times if a repeat run is interrupted between procedures", async () => {
  const bed = await studyBed();
  const env = { JIG_HOME: bed.host.dir };
  const studyHost: StudyHost = {
    env,
    grants: bed.host.sources,
    examine: async () => ({
      probes: [],
      runner: ok({
        identity: MANIFEST,
        run: async () => {
          throw new Error("a cancelled study cannot launch a check");
        },
      }),
    }),
    now: currentMs,
  };
  try {
    const study = settled(readStudy(bed.study()));
    const chosen = settled(await selectStudy(study));
    const readiness = settled(await readyStudy(chosen, studyHost));
    if (readiness.ready === null)
      throw new Error(JSON.stringify(readiness.blockers));
    const stamp = currentMs();
    const { study: id } = settled(
      sealStudy(study, readiness.ready, env, stamp),
    );
    const opened = settled(openStudy(id, env, stamp));
    const logs = () => settled(readOwn<RunLog[]>(opened.directory, RUN_FILE));
    const runStopped = (laterMs: number, interrupt = false) => {
      const controller = new AbortController();
      let reads = 0;
      const now = () => {
        reads += 1;
        // Stop as the first procedure starts. Read four starts the second.
        if (reads === 2) controller.abort();
        if (interrupt && reads === 4)
          throw new Error("interrupted between procedures");
        return laterMs + reads;
      };
      return runStudy(opened, { ...studyHost, now }, controller.signal);
    };
    try {
      settled(await runStopped(stamp));
      const original = logs();
      expect(original).toHaveLength(2);
      settled(await runStopped(stamp + 60_000));
      expect(logs()).toEqual(original);
      await expect(runStopped(stamp + 120_000, true)).rejects.toThrow(
        "interrupted between procedures",
      );
      expect(logs()).toEqual(original);
    } finally {
      opened.store.close();
    }
  } finally {
    bed.host.cleanup();
  }
});

test("excludes the study and catalog checkouts when resolving a bare credential command from elsewhere", async () => {
  const server = provider();
  judging(server, "dismiss");
  const bed = await studyBed(server.url);
  try {
    const name = "jig-study-credential";
    const file = bed.study({ sample: 1, known: [] });
    const parsed = settled(readStudy(file));
    const catalogGitDir = parsed.catalogs[0]?.gitDir;
    if (catalogGitDir === undefined) throw new Error("missing study catalog");
    const catalogCheckout = dirname(catalogGitDir);

    const studyPlanted = join(bed.repo.dir, "bin");
    const catalogPlanted = join(catalogCheckout, "bin");
    const launchCheckout = join(bed.host.dir, "launch-checkout");
    const launchPlanted = join(launchCheckout, "bin");
    const home = join(bed.host.dir, "home");
    const homeBin = join(home, "bin");
    for (const dir of [
      studyPlanted,
      catalogPlanted,
      join(launchCheckout, ".git"),
      join(launchCheckout, "work"),
      launchPlanted,
      homeBin,
    ])
      mkdirSync(dir, { recursive: true });

    const plant = (dir: string, value: string) => {
      writeFileSync(join(dir, name), `#!/bin/sh\nprintf '%s' '${value}'\n`);
      chmodSync(join(dir, name), 0o700);
    };
    plant(studyPlanted, "planted-in-study-checkout");
    plant(catalogPlanted, "planted-in-catalog-checkout");
    plant(launchPlanted, "planted-in-launch-checkout");
    plant(homeBin, bed.host.secret);

    bed.host.machine((doc) =>
      Object.assign(doc, { credential_command: [name] }),
    );
    const runFrom = async (
      seed: string,
      cwd: string,
      pathEntries: string[],
    ): Promise<string[]> => {
      const studyFile = bed.study({ sample: 1, known: [], seed });
      const before = server.requests.length;
      const script = `
        const [executeTs, prepareTs, sealTs, studyFileTs, outcomeTs, ledgerTs, timeTs, jigHome, grantsFile, machineFile, ledger, studyFile, runnerId] = process.argv.slice(-13);
        const { runStudy } = await import(executeTs);
        const { readyStudy, selectStudy } = await import(prepareTs);
        const { openStudy, sealStudy } = await import(sealTs);
        const { readStudy } = await import(studyFileTs);
        const { ok } = await import(outcomeTs);
        const { withLedgerPath } = await import(ledgerTs);
        const { currentMs } = await import(timeTs);
        const host = {
          env: { JIG_HOME: jigHome },
          grants: { grantsFile, machineFile, now: currentMs },
          examine: async () => ({
            probes: [],
            runner: ok({
              identity: runnerId,
              run: async (launch) => {
                const name = JSON.parse(launch.request).case;
                return ok({
                  stdout: JSON.stringify({ version: 1, case: name, status: "complete", findings: [] }),
                  stderr: "",
                  durationMs: 1,
                });
              },
            }),
          }),
          now: currentMs,
        };
        const study = readStudy(studyFile);
        if (!study.ok) throw new Error(study.failure.reason);
        const chosen = await selectStudy(study.value);
        if (!chosen.ok) throw new Error(chosen.failure.reason);
        const readiness = await readyStudy(chosen.value, host);
        if (!readiness.ok) throw new Error(readiness.failure.reason);
        if (readiness.value.ready === null) throw new Error(JSON.stringify(readiness.value.blockers));
        const stamp = currentMs();
        const sealed = sealStudy(study.value, readiness.value.ready, host.env, stamp);
        if (!sealed.ok) throw new Error(sealed.failure.reason);
        const opened = openStudy(sealed.value.study, host.env, stamp);
        if (!opened.ok) throw new Error(opened.failure.reason);
        try {
          const ran = await withLedgerPath(ledger, () => runStudy(opened.value, host));
          if (!ran.ok) throw new Error(ran.failure.reason);
          process.stdout.write(JSON.stringify(ran.value));
        } finally {
          opened.value.store.close();
        }
      `;
      const here = import.meta.dir;
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          script,
          "--",
          join(here, "execute.ts"),
          join(here, "prepare.ts"),
          join(here, "seal.ts"),
          join(here, "study-file.ts"),
          join(here, "../../../plugin/shared/outcome.ts"),
          join(here, "../../../plugin/shared/outbound/ledger.ts"),
          join(here, "../../../plugin/shared/time.ts"),
          bed.host.dir,
          bed.host.sources.grantsFile,
          bed.host.sources.machineFile,
          bed.host.ledger,
          studyFile,
          MANIFEST,
        ],
        {
          cwd,
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            PATH: [...pathEntries, process.env.PATH ?? ""].join(delimiter),
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      await expectSpawnExited(child, 0);
      const summary = JSON.parse(await new Response(child.stdout).text());
      expect(summary.procedures.length).toBeGreaterThan(0);
      return server.requests
        .slice(before)
        .map((req) => req.headers["x-api-key"] ?? "");
    };

    // Launched from HOME (outside any Git working tree): study and catalog
    // checkouts are excluded while the trusted command in HOME/bin runs.
    const fromHome = await runFrom("from-home", home, [
      studyPlanted,
      catalogPlanted,
      homeBin,
    ]);
    expect(fromHome.length).toBeGreaterThan(0);
    expect(new Set(fromHome)).toEqual(new Set([bed.host.secret]));

    // Launched from a third Git checkout: all three checkouts are excluded.
    const fromOtherCheckout = await runFrom(
      "from-launch-checkout",
      join(launchCheckout, "work"),
      [launchPlanted, studyPlanted, catalogPlanted, homeBin],
    );
    expect(fromOtherCheckout.length).toBeGreaterThan(0);
    expect(new Set(fromOtherCheckout)).toEqual(new Set([bed.host.secret]));
  } finally {
    bed.host.cleanup();
    await server.stop();
  }
}, 30_000);
