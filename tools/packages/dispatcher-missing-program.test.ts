// The generated unit: its text, and in a real systemd user manager what it does
// when the installed program is missing or damaged and when the dispatcher ends.
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { CLAUDE_SIGN_IN } from "../../packages/dispatcher/src/host/runners.ts";
import { hostUnit, REPLACED } from "../../packages/dispatcher/src/host/unit.ts";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import {
  fixtureUnitLimits,
  startGuardedUnit,
} from "./package-test-unit-owner.ts";

const directory = realpathSync(mkdtempSync(join(tmpdir(), "jig-missing-")));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// The unit has to name this path as it is, and `echo` would change it.
const folder = join(directory, "a\\tb");
mkdirSync(folder);
const program = join(folder, "main.js");
const runtime = join(directory, "sh");
const errors = join(directory, "errors");
const waits = join(directory, "waits");
const starts = join(directory, "starts");
const name = `jig-unit-test-${crypto.randomUUID()}.service`;

const install = () =>
  writeFileSync(program, `echo "$$" >> '${starts}'\nexec /bin/sleep 300\n`);

/** Wait until the unit wrote `text`. */
const said = (text: string) =>
  eventually(
    text,
    () => existsSync(errors) && readFileSync(errors, "utf8").includes(text),
  );

/** Wait until the unit looked for its program three more times. */
async function looksOn() {
  const looks = () =>
    existsSync(waits) ? readFileSync(waits, "utf8").split("\n").length : 0;
  const before = looks();
  await eventually("three more looks", () => looks() >= before + 3);
}

/** The process of one start, the first being 1, once it wrote its number. */
const startOf = (count: number) =>
  eventually(`start ${count}`, () => {
    if (!existsSync(starts)) return undefined;
    const lines = readFileSync(starts, "utf8").split("\n").slice(0, -1);
    const pid = Number(lines[count - 1]);
    return pid > 1 && pid;
  });

function systemctl(...args: string[]) {
  const ran = Bun.spawnSync(["systemctl", "--user", ...args]);
  expectSpawnExit(ran, 0, `systemctl ${args[0]}`);
  return ran.stdout.toString().trim();
}
const property = (key: string) => systemctl("show", "-p", key, "--value", name);

const units = join(process.env.XDG_RUNTIME_DIR ?? "", "systemd", "user");
const unitFile = join(units, name);
const dropIn = join(units, `${name}.d`);

/** Install the unit as `unit` prints it. */
function installUnit() {
  const command = [runtime, program];
  const signInFile = join(directory, "agent.env");
  writeFileSync(unitFile, hostUnit({ command, program, signInFile }));
  systemctl("daemon-reload");
}

function startUnit() {
  return startGuardedUnit(
    name,
    { directory, installedUnitFiles: [unitFile, dropIn] },
    (dependencies) => {
      mkdirSync(dropIn, { recursive: true });
      // The `sleep` of the unit is short and notes the sign-in that it can read.
      const bin = join(directory, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "sleep"),
        `#!/bin/sh\necho "sign-in: $${CLAUDE_SIGN_IN}" >> '${waits}'\nexec /bin/sleep 0.05\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(directory, "agent.env"),
        `${CLAUDE_SIGN_IN}=a-sign-in\n`,
      );
      const lines = ["[Unit]", ...dependencies, "[Service]"];
      lines.push(...fixtureUnitLimits, "RestartSec=100ms");
      lines.push(`Environment="PATH=${bin}:/usr/bin:/bin"`);
      lines.push(`StandardError=append:${errors}`, "");
      writeFileSync(join(dropIn, "test.conf"), lines.join("\n"));
      installUnit();
      systemctl("start", name);
    },
  );
}

test("the unit starts exactly the command it is given", () => {
  const unit = hostUnit({
    command: ["/opt/a b/bun", 'x"y', "50%", "$HOME", "a\\b"],
    program: "/opt/a b/main.js",
    signInFile: "/home/a b/50%/agent.env",
  });
  expect(unit).toContain("EnvironmentFile=-/home/a b/50%%/agent.env\n");
  expect(unit).toContain(
    '"/opt/a b/main.js" "/opt/a b/bun" "x\\"y" "50%%" "$$HOME" "a\\\\b"\n',
  );
});

test.skipIf(!hasUserManager)(
  "a missing or empty program is waited for, and only a stop or a replacement ends the unit",
  async () => {
    using _owner = startUnit();
    try {
      await said(`${runtime} is missing, empty or closed to this user`);
      // A copy onto a full disk leaves an empty file with its execute bit.
      writeFileSync(runtime, "", { mode: 0o755 });
      install();
      await looksOn();
      rmSync(program);
      rmSync(runtime);
      symlinkSync("/bin/sh", runtime);
      await said(`${program} is missing, empty or closed to this user`);
      writeFileSync(program, "");
      await looksOn();
      expect(new Set(readFileSync(waits, "utf8").split("\n"))).toEqual(
        new Set(["sign-in: ", ""]),
      );
      // One line for sixty looks.
      const lines = readFileSync(errors, "utf8").split("\n").length;
      const looks = readFileSync(waits, "utf8").split("\n").length;
      expect(lines).toBeLessThanOrEqual(looks / 60 + 2);

      // Nobody has to start the unit, and all of this was one start.
      install();
      const first = await startOf(1);
      // Long enough to see a restart after an end of its own.
      await Bun.sleep(1_000);
      expect(property("MainPID")).toBe(String(first));
      expect(property("NRestarts")).toBe("0");

      // No start limit of the host ends the restarts.
      for (let crash = 1; crash <= 10; crash++) {
        const pid = await startOf(crash);
        expect(property("MainPID")).toBe(String(pid));
        process.kill(pid, "SIGKILL");
      }

      // A program of blanks ends with success, which nobody asked for.
      const last = await startOf(11);
      writeFileSync(program, "  \n");
      process.kill(last, "SIGKILL");
      await eventually(
        "restarts after a clean end",
        () => Number(property("NRestarts")) >= 13,
      );
      install();
      const repaired = await startOf(12);
      // The dispatcher itself still gets the sign-in.
      expect(readFileSync(`/proc/${repaired}/environ`, "utf8")).toContain(
        `${CLAUDE_SIGN_IN}=a-sign-in`,
      );

      // A restart would come after 0.1 s.
      systemctl("stop", name);
      await Bun.sleep(1_000);
      expect(property("ActiveState")).toBe("inactive");
      writeFileSync(program, `exit ${REPLACED}\n`);
      systemctl("start", name);
      await eventually(
        "the replaced dispatcher's end",
        () => property("ActiveState") === "failed",
      );
      await Bun.sleep(1_000);
      expect(property("ActiveState")).toBe("failed");
      expect(property("ExecMainStatus")).toBe(String(REPLACED));
    } finally {
      Bun.spawnSync(["systemctl", "--user", "stop", name]);
      Bun.spawnSync(["systemctl", "--user", "reset-failed", name]);
    }
  },
  90_000,
);
