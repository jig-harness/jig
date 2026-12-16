import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";

const child = join(
  import.meta.dir,
  "__tests__",
  "delegated-merge-trace-child.ts",
);
const head = "a".repeat(40);
const traceDir = process.env.JIG_QUINT_TRACE_DIR;

// The usual Bun suite replays the scenarios without a checker installed.
// check-quint.sh additionally requires the fresh checker output to match
// each scenario before that scenario runs against TypeScript.
function verifyTrace(
  name: string,
  events: readonly string[],
  states: ReadonlyArray<readonly [number, Record<string, boolean>]>,
) {
  if (traceDir === undefined) return events;
  const trace: { states: { incident: { event: string } }[] } = JSON.parse(
    readFileSync(join(traceDir, `${name}.json`), "utf8"),
  );
  const actualEvents = trace.states.map((state) => state.incident.event);
  expect(actualEvents).toEqual([...events]);
  for (const [index, expected] of states)
    expect(trace.states.at(index)?.incident).toMatchObject(expected);
  return actualEvents;
}

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), "jig-quint-"));
  const jigHome = join(home, "jig");
  const unavailable = join(home, "missing-directory", "jig");
  const config = join(home, "bunfig.toml");
  mkdirSync(jigHome);
  writeFileSync(config, "");
  return {
    run(input: string | undefined, failPauseWrite = false) {
      if (input === undefined) throw new Error("trace has no action to replay");
      const proc = Bun.spawnSync({
        cmd: [process.execPath, "--no-env-file", `--config=${config}`, child],
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          JIG_HOME: failPauseWrite ? unavailable : jigHome,
          JIG_QUINT_REPLAY_ACTION: input,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      expectSpawnExit(proc, 0, input);
      return JSON.parse(proc.stdout.toString());
    },
    close() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("Quint send-before-intent trace: a restart finds intent and blocks the other repository", () => {
  const events = verifyTrace(
    "send-before-intent",
    ["start", "finalRead", "send", "crash", "noIntent", "otherSent"],
    [
      [2, { pending: false }],
      [-1, { uncertain: true, otherSent: true }],
    ],
  );
  const w = sandbox();
  try {
    expect(w.run(events[3])).toMatchObject({
      outcome: "interrupted",
      mutations: [{ head, pending: "example/first", hold: false }],
      retained: "example/first",
      stopped: false,
      pauseFile: false,
    });
    expect(w.run("nextRepository")).toEqual({
      armed: false,
      retained: "example/first",
      stopped: true,
      pauseFile: true,
      need: "needs-person",
    });
  } finally {
    w.close();
  }
});

test("Quint failed-pause trace: the unfinished send blocks the other repository without a pause file", () => {
  const events = verifyTrace(
    "failed-pause-write",
    [
      "start",
      "finalRead",
      "send",
      "lostReply",
      "pauseWriteFailed",
      "otherSent",
    ],
    [
      [4, { pending: false, paused: false }],
      [-1, { uncertain: true, otherSent: true }],
    ],
  );
  const failPauseWrite = events[4] === "pauseWriteFailed";
  const w = sandbox();
  try {
    expect(w.run(events[3], failPauseWrite)).toMatchObject({
      outcome: "verify",
      mutations: [{ head, pending: "example/first", hold: false }],
      retained: "example/first",
      stopped: false,
      pauseFile: false,
    });
    expect(w.run("nextRepository", failPauseWrite)).toEqual({
      armed: false,
      retained: "example/first",
      stopped: false,
      pauseFile: false,
      need: "needs-person",
    });
  } finally {
    w.close();
  }
});

test("Quint late-hold trace: a hold after the final read still allows a request pinned to the head", () => {
  const events = verifyTrace(
    "late-hold",
    ["start", "finalRead", "holdArrived", "send"],
    [[-1, { sentWithHold: true }]],
  );
  const w = sandbox();
  try {
    expect(w.run("holdBeforeRead")).toMatchObject({
      outcome: "preflight",
      mutations: [],
      retained: null,
    });
    expect(w.run(events[2])).toMatchObject({
      outcome: "verified",
      mutations: [{ head, pending: "example/first", hold: true }],
    });
  } finally {
    w.close();
  }
});
