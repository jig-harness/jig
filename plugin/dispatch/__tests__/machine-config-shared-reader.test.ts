/** The dispatcher's reader and the shared reader agree on what they both read. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseMachineFileText } from "../../shared/machine-file/config.ts";
import { parseMachineConfigText } from "../lib/machine-config.ts";

const FIXTURE = join(
  import.meta.dir,
  "../../shared/__tests__/fixtures/machine-file-dispatcher-keys.yaml",
);

test("the shared fixture is a file the dispatcher's reader accepts, and both read the same accounts", () => {
  const text = readFileSync(FIXTURE, "utf8");
  const dispatcher = parseMachineConfigText(text, FIXTURE);
  const shared = parseMachineFileText(text, FIXTURE);
  if (!dispatcher.ok || !shared.ok) throw new Error("a reader refused");
  expect(dispatcher.value.accounts).toEqual(shared.value.accounts);
  expect(dispatcher.value.credentials).toEqual(shared.value.credentials);
  expect(dispatcher.value.workers).toEqual(shared.value.workers);
  expect(dispatcher.value.repositories).toEqual(shared.value.repositories);
  expect(dispatcher.value.serve).toEqual(shared.value.serve);
});

test("an unknown key is the dispatcher reader's refusal, not the shared reader's", () => {
  const text = "bogus_dial: 3\naccounts: []\n";
  expect(parseMachineConfigText(text, "dispatch.yaml").ok).toBe(false);
  expect(parseMachineFileText(text, "dispatch.yaml").ok).toBe(true);
});
