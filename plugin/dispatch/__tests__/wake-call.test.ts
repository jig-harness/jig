/**
 * The wake preserves installed context and budgets a fallback from the
 * machine file. A systemd job is run as systemd runs it, its drop-ins
 * applied: a drop-in's credential wrapper is what the woken tick runs, and a
 * drop-in the waiter cannot reproduce leaves the tick unstarted.
 */
import { expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { tickCall, wakeDoctorCheck } from "../lib/wake-tick.ts";

function call(
  files: Record<string, string | null>,
  launcher: Record<string, string | null> = {},
  dropIns: Array<{ path: string; text: string }> = [],
): Awaited<ReturnType<typeof tickCall>> {
  return scenario(files, launcher, dropIns, "plan");
}

function scenario<T>(
  files: Record<string, string | null>,
  launcher: Record<string, string | null>,
  dropIns: Array<{ path: string; text: string }>,
  mode: "plan" | "doctor" | "wait",
  credential?: string | null | { text: string; mode: number },
): T {
  const home = mkdtempSync(join(tmpdir(), "wake-call-"));
  try {
    if (mode === "wait") {
      if (credential === null) mkdirSync(join(home, "tracker.cred"));
      else if (typeof credential === "string")
        writeFileSync(join(home, "tracker.cred"), credential);
      else if (credential !== undefined) {
        writeFileSync(join(home, "tracker.cred"), credential.text);
        chmodSync(join(home, "tracker.cred"), credential.mode);
      }
      writeFileSync(join(home, "systemd-run"), SYSTEMD_RUN, { mode: 0o700 });
      writeFileSync(join(home, "wrapper"), WRAPPER, { mode: 0o700 });
    }
    const source = [
      'import { mock } from "bun:test";',
      'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'mkdirSync(process.env.HOME + "/.jig");',
      'writeFileSync(process.env.HOME + "/.jig/dispatch.yaml", "repositories: []\\nworkspace_timeout: 4h\\nruntime_timeout: 1m\\n");',
      "const scheduler = await import(" +
        JSON.stringify(resolve(import.meta.dir, "../../runtime/scheduler.ts")) +
        ");",
      "mock.module(" +
        JSON.stringify(resolve(import.meta.dir, "../../runtime/scheduler.ts")) +
        ", () => ({",
      "...scheduler,",
      'detectScheduler: () => ({ ok: true, value: "systemd" }),',
      "snapshotScheduler: async (_, spec) => ({ ok: true, value: { scheduler: 'systemd', spec, files: " +
        JSON.stringify(files) +
        ", launcher: Object.fromEntries(Object.entries(" +
        JSON.stringify(launcher) +
        ").map(([name, text]) => [join(scheduler.launcherDirectory(spec), name), text])) } }),",
      "}));",
      "const dropIns = await import(" +
        JSON.stringify(
          resolve(import.meta.dir, "../../runtime/systemd-dropins.ts"),
        ) +
        ");",
      "mock.module(" +
        JSON.stringify(
          resolve(import.meta.dir, "../../runtime/systemd-dropins.ts"),
        ) +
        ", () => ({",
      "...dropIns,",
      "readDropIns: async () => ({ ok: true, value: " +
        JSON.stringify(
          dropIns.map(({ path, text }) => ({
            path,
            text: text.replaceAll("/fixture-home", home),
          })),
        ) +
        " }),",
      `userSpecifiers: (unit) => ({ home: ${mode === "wait" ? "process.env.HOME" : '"/home/someone"'}, user: "someone", uid: "1000", unit }),`,
      "}));",
      "const { tickCall, wakeDoctorCheck, wakeTickHere, tickWakeDir } = await import(" +
        JSON.stringify(resolve(import.meta.dir, "../lib/wake-tick.ts")) +
        ");",
      mode === "plan"
        ? 'console.log(JSON.stringify(await tickCall("/repo")));'
        : mode === "doctor"
          ? "console.log(JSON.stringify(await wakeDoctorCheck()));"
          : [
              'const result = await wakeTickHere("/repo", "fixture", "wake");',
              "const { pendingRequests } = await import(" +
                JSON.stringify(
                  resolve(import.meta.dir, "../../shared/wake.ts"),
                ) +
                ");",
              'const dir = tickWakeDir("/repo");',
              'console.log(JSON.stringify({ result, pending: pendingRequests(dir).length, log: readFileSync(join(dir, "last-run.log"), "utf8") }));',
            ].join("\n"),
    ].join("\n");
    const result = Bun.spawnSync([process.execPath, "-e", source], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        JIG_HOME: join(home, ".jig"),
        JIG_WAKE_COMMAND: "",
        PATH:
          mode === "wait" ? `${home}:${process.env.PATH}` : process.env.PATH,
      },
      timeout: 10_000,
    });
    expectSpawnExit(result, 0);
    return JSON.parse(result.stdout.toString());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// Model the manager boundary: only a credential property makes the file
// visible inside the service, and a missing source leaves it unavailable.
const SYSTEMD_RUN = `#!/bin/sh
set -eu
started_by=
while [ "$1" != -- ]; do
  case "$1" in
    --setenv=JIG_STARTED_BY) started_by="$JIG_STARTED_BY" ;;
    --property=LoadCredentialEncrypted=tracker:*)
      export CREDENTIALS_DIRECTORY="$HOME/credentials"
      mkdir "$CREDENTIALS_DIRECTORY"
      source=${"$"}{1#--property=LoadCredentialEncrypted=tracker:}
      if [ -f "$source" ]; then
        cp "$source" "$CREDENTIALS_DIRECTORY/tracker"
      fi
      ;;
  esac
  shift
done
shift
export JIG_STARTED_BY="$started_by"
exec "$@"
`;

const WRAPPER = `#!/bin/sh
set -eu
[ "$#" -eq 4 ]
[ "$1" = dispatch ]
[ "$2" = --apply ]
[ "$3" = --repo ]
[ "$4" = /repo ]
[ "$JIG_STARTED_BY" = wake ]
[ "$(cat "$CREDENTIALS_DIRECTORY/tracker")" = fixture-only ]
`;

it("keeps a partial timer installation unstarted", () => {
  const result = call({
    "jig-dispatch.service": "[Service]\nExecStart=/broken\n",
    "jig-dispatch.timer": null,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.failure.reason).toContain("installed timer");
});

it.each(["launcher.ts", "bunfig.toml"])(
  "keeps a timer missing %s unstarted",
  (missing) => {
    const result = call(
      {
        "jig-dispatch.service":
          '[Unit]\nDescription=Dispatch\n[Service]\nExecStart="/bun" "/launcher/launcher.ts" "--" "dispatch" "--apply"\n',
        "jig-dispatch.timer": "[Timer]\nOnUnitActiveSec=5min\n",
      },
      {
        "launcher.ts": "launcher",
        "bunfig.toml": "preload = []",
        [missing]: null,
      },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.reason).toContain("installed timer");
  },
);

it("gives a timer-free tick the configured workspace and runtime budget", () => {
  const result = call({
    "jig-dispatch.service": null,
    "jig-dispatch.timer": null,
  });
  expect(result).toMatchObject({ ok: true });
  // Four launch opens and the follow-ups' two, of four hours each, eight runtime calls and a minute's grace.
  if (result.ok)
    expect(result.value.timeoutSec).toBe((4 + 2) * 4 * 3600 + 8 * 60 + 60);
});

it("runs a complete installed timer", () => {
  const result = call(
    {
      "jig-dispatch.service":
        '[Unit]\nDescription=Dispatch\n[Service]\nExecStart="/bun" "/launcher/launcher.ts" "--" "dispatch" "--apply"\n',
      "jig-dispatch.timer": "[Timer]\nOnUnitActiveSec=5min\n",
    },
    { "launcher.ts": "launcher", "bunfig.toml": "preload = []" },
  );
  expect(result.ok).toBe(true);
  if (result.ok)
    expect(result.value.argv).toEqual([
      "/bun",
      "/launcher/launcher.ts",
      "--",
      "dispatch",
      "--apply",
      "--repo",
      "/repo",
    ]);
});

const UNIT =
  '[Unit]\nDescription=Dispatch\n[Service]\nExecStart="/bun" "/launcher/launcher.ts" "--" "dispatch" "--apply"\nEnvironment="JIG_LAUNCHER_DEADLINE_SEC=600"\n';
const TIMER = "[Timer]\nOnUnitActiveSec=5min\n";
const LAUNCHER = { "launcher.ts": "launcher", "bunfig.toml": "preload = []" };
const conf = (text: string) => ({
  path: "/home/someone/.config/systemd/user/jig-dispatch.service.d/secrets.conf",
  text,
});

it("runs the command a drop-in puts in place of the timer's, with the tick's arguments", () => {
  const result = call(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        "[Service]\nExecStart=\nExecStart=%h/bin/with-op --set jig-dispatch -- %h/.local/bin/jig dispatch --apply\nEnvironment=EXTRA=1\n",
      ),
    ],
  );
  expect(result).toMatchObject({ ok: true });
  if (result.ok) {
    expect(result.value.argv).toEqual([
      "/home/someone/bin/with-op",
      "--set",
      "jig-dispatch",
      "--",
      "/home/someone/.local/bin/jig",
      "dispatch",
      "--apply",
      "--repo",
      "/repo",
    ]);
    expect(result.value.env).toMatchObject({
      EXTRA: "1",
      JIG_LAUNCHER_DEADLINE_SEC: "600",
      JIG_LAUNCHER_ROLE: "wake",
      // A command the drop-in names may set its own role: the tick still learns the wake waiter started it.
      JIG_STARTED_BY: "wake",
    });
    expect(result.value.timeoutSec).toBe(660);
  }
});

it.each([
  [
    "it cannot reproduce",
    "[Service]\nEnvironmentFile=/etc/dispatch.env\n",
    "EnvironmentFile=",
  ],
  [
    "whose command does not end with the job's arguments",
    "[Service]\nExecStart=\nExecStart=/bin/with-op /home/someone/.local/bin/jig dispatch\n",
    "does not end with the job's 2 arguments",
  ],
])(
  "starts no tick for a drop-in %s, and leaves the request for the timer",
  (_, text, reason) => {
    const result = call(
      { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
      LAUNCHER,
      [conf(text)],
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.reason).toContain(reason);
      expect(result.failure.reason).toContain("left for the timer's next tick");
    }
  },
);

it("plans a systemd wake for a timer's file-backed credential and wrapper", () => {
  const result = call(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        "[Service]\nLoadCredentialEncrypted=tracker:/etc/tracker.cred\nExecStart=\nExecStart=/bin/wrapper dispatch --apply\n",
      ),
    ],
  );
  expect(result).toMatchObject({
    ok: true,
    value: {
      argv: ["/bin/wrapper", "dispatch", "--apply", "--repo", "/repo"],
      credentials: [
        {
          id: "tracker",
          directive: "LoadCredentialEncrypted",
          source: "/etc/tracker.cred",
        },
      ],
    },
  });
});

it("accepts portable characters in a literal credential source path", () => {
  const result = call(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        "[Service]\nLoadCredentialEncrypted=tracker:/etc/credential+production@host.cred\nExecStart=\nExecStart=/bin/wrapper dispatch --apply\n",
      ),
    ],
  );
  expect(result).toMatchObject({
    ok: true,
    value: {
      credentials: [{ source: "/etc/credential+production@host.cred" }],
    },
  });
});

it.skipIf(process.platform === "win32").each([
  ["%h/tracker.cred", 0, "taking 1 requests"],
  ["/fixture-home/%Q/tracker.cred", 1, "the specifier %Q"],
])("handles credential source specifiers in %s", (source, pending, note) => {
  const result = scenario<{ pending: number; log: string }>(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        `[Service]\nLoadCredentialEncrypted=tracker:${source}\nExecStart=\nExecStart=/fixture-home/wrapper dispatch --apply\n`,
      ),
    ],
    "wait",
    "fixture-only",
  );
  expect(result.pending).toBe(pending);
  expect(result.log).toContain(note);
});

it.skipIf(process.platform === "win32").each([
  ["fixture-only", 0, "taking 1 requests"],
  [undefined, 1, "left for the timer's next tick"],
  [null, 1, "LoadCredentialEncrypted= requires a regular file"],
  [
    { text: "fixture-only", mode: 0o000 },
    1,
    "LoadCredentialEncrypted= credential source is unavailable",
  ],
])(
  "runs the wrapper through systemd only with its credential (%s)",
  (credential, pending, note) => {
    const result = scenario<{ pending: number; log: string }>(
      { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
      LAUNCHER,
      [
        conf(
          "[Service]\nLoadCredentialEncrypted=tracker:/fixture-home/tracker.cred\nExecStart=\nExecStart=/fixture-home/wrapper dispatch --apply\n",
        ),
      ],
      "wait",
      credential,
    );
    expect(result.pending).toBe(pending);
    expect(result.log).toContain(note);
  },
);

it("reports unreadable credential metadata separately from a nonregular source", () => {
  const result = scenario<Awaited<ReturnType<typeof wakeDoctorCheck>>>(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        "[Service]\nLoadCredentialEncrypted=tracker:/dev/null/credential\nExecStart=\nExecStart=/bin/wrapper dispatch --apply\n",
      ),
    ],
    "doctor",
  );
  expect(result).toMatchObject({ id: "dispatch:wake", status: "warn" });
  expect(result.detail).toContain("credential source metadata is unavailable");
  expect(result.detail).not.toContain("requires a regular file");
});

it("reports what disabled wakes in the dispatch health check", () => {
  const result = scenario<Awaited<ReturnType<typeof wakeDoctorCheck>>>(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        "[Service]\nLoadCredentialEncrypted=tracker:/etc/tracker.cred\nEnvironmentFile=/etc/dispatch.env\n",
      ),
    ],
    "doctor",
  );
  expect(result).toMatchObject({ id: "dispatch:wake", status: "warn" });
  expect(result.detail).toContain("waking is off");
  expect(result.detail).toContain("EnvironmentFile=");
});

it.skipIf(process.platform === "win32")(
  "leaves a wake pending and logs the unsupported service setting",
  () => {
    const result = scenario<{ pending: number; log: string }>(
      { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
      LAUNCHER,
      [
        conf(
          "[Service]\nLoadCredentialEncrypted=tracker:/fixture-home/tracker.cred\nTimeoutStartSec=10\n",
        ),
      ],
      "wait",
      "fixture-only",
    );
    expect(result.pending).toBe(1);
    expect(result.log).toContain("TimeoutStartSec=");
    expect(result.log).toContain("left for the timer's next tick");
  },
);
