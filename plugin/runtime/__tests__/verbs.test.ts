/**
 * The lifecycle verbs' own argument rules: what `upgrade` refuses before it
 * touches anything, and what `uninstall` says without `--machine`. The verbs
 * that write files run end to end in `plugin/__tests__/lifecycle.test.ts`, in
 * a child with a scratch home.
 */
import { expect, spyOn, test } from "bun:test";
import { ExitError, USAGE_EXIT } from "../../shared/cli.ts";
import { runVerb, type VerbArguments } from "../verbs.ts";

type Upgrade = Extract<VerbArguments, { verb: "upgrade" }>;

const upgrade = (change: Partial<Upgrade>): Upgrade => ({
  verb: "upgrade",
  harness: undefined,
  channel: undefined,
  source: undefined,
  jobsOnly: false,
  json: false,
  scheduled: false,
  claudeProgram: undefined,
  codexProgram: undefined,
  ...change,
});

/** Runs `args` with the verbs' report kept off the test output. */
async function verb(args: VerbArguments) {
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    const code = await runVerb(args, { script: "/installed/jig.ts" });
    return { code, said: log.mock.calls.map((call) => String(call[0])) };
  } finally {
    log.mockRestore();
  }
}

test("the program options go with --scheduled", async () => {
  const refused = await verb(upgrade({ claudeProgram: "/bin/claude" })).catch(
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(ExitError);
  expect((refused as ExitError).code).toBe(USAGE_EXIT);
  expect((refused as ExitError).message).toContain("go with --scheduled");
});

test.each([
  { harness: "claude" as const },
  { channel: "stable" as const },
  { source: "/src/jig" },
  { jobsOnly: true },
])(
  "--scheduled upgrades each harness on its own channel and refuses %p",
  async (change) => {
    const refused = await verb(upgrade({ scheduled: true, ...change })).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ExitError);
    expect((refused as ExitError).code).toBe(USAGE_EXIT);
    expect((refused as ExitError).message).toContain("takes no --claude");
  },
);

test("uninstall without --machine removes nothing and says what to add", async () => {
  const { code, said } = await verb({
    verb: "uninstall",
    machine: false,
    confirm: true,
  });
  expect(code).toBe(0);
  expect(said.join("\n")).toContain(
    "Nothing to remove without --machine: jig uninstall --machine --yes",
  );
});
