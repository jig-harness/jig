/** The dispatcher's reader and the shared reader agree on what they both read. */
import { expect, test } from "bun:test";
import { load } from "../../shared/yaml.ts";
import { parseMachineFileText } from "../../shared/machine-file/config.ts";
import { parseMachineConfigText, TOP_KEYS } from "../lib/machine-config.ts";

import {
  DISPATCHER_KEYS_FILE as FIXTURE,
  dispatcherKeysText,
} from "../../shared/__tests__/fixtures/machine-file-dispatcher-keys.ts";

test("the fixtures set exactly the keys the dispatcher's reader accepts", () => {
  const keys = (text: string) => Object.keys(load(text) as object);
  const both = new Set([
    ...keys(dispatcherKeysText()),
    ...keys(dispatcherKeysText(true)),
  ]);
  expect([...both].sort()).toEqual([...TOP_KEYS].sort());
  expect(keys(dispatcherKeysText())).not.toContain("tracker_share");
  expect(keys(dispatcherKeysText(true))).not.toContain("outbound_share");
});

test.each([false, true])(
  "the shared fixture (older share name: %p) is a file the dispatcher's reader accepts, and both read the same accounts",
  (older) => {
    const text = dispatcherKeysText(older);
    const dispatcher = parseMachineConfigText(text, FIXTURE);
    const shared = parseMachineFileText(text, FIXTURE);
    if (!dispatcher.ok || !shared.ok) throw new Error("a reader refused");
    expect(dispatcher.value.accounts).toEqual(shared.value.accounts);
    expect(dispatcher.value.credentials).toEqual(shared.value.credentials);
    expect(dispatcher.value.workers).toEqual(shared.value.workers);
    expect(dispatcher.value.repositories).toEqual(shared.value.repositories);
    expect(dispatcher.value.serve).toEqual(shared.value.serve);
    expect(dispatcher.value.process?.path).toEqual(shared.value.process?.path);
    expect(dispatcher.value.runtime).toEqual(shared.value.runtime);
  },
);

test("an unknown key is the dispatcher reader's refusal, not the shared reader's", () => {
  const text = "bogus_dial: 3\naccounts: []\n";
  expect(parseMachineConfigText(text, "dispatch.yaml").ok).toBe(false);
  expect(parseMachineFileText(text, "dispatch.yaml").ok).toBe(true);
});
