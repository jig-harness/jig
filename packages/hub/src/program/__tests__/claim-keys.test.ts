import { expect, test } from "bun:test";
import type { SourceSubject } from "../../core/source-bindings/subjects.ts";
import { sourceInstanceClaimKeysOption } from "../claim-keys.ts";
import { checked, diagnostic } from "../failure.ts";

const repository = (repoId: string): SourceSubject => ({
  kind: "repository",
  forgeId: "github.com",
  ownerId: "1",
  repoId,
});
const team = (
  trackerInstanceId: string,
  trackerNamespace: string,
): SourceSubject => ({ kind: "tracker", trackerInstanceId, trackerNamespace });

const one = [repository("1"), repository("2"), team("org-a", "t1")];

test("one instance of each kind needs no setting", () => {
  const subjects = [...one, team("org-a", "t2"), team("jira.site-1", "10")];
  expect(sourceInstanceClaimKeysOption(undefined, subjects)).toBe(false);
  expect(sourceInstanceClaimKeysOption(false, subjects)).toBe(false);
  expect(sourceInstanceClaimKeysOption(true, subjects)).toBe(true);
});

test.each([
  ["linear", team("org-b", "t1")],
  ["jira", team("jira.site-2", "10")],
])("a second %s source stops the start with its reason", (kind, second) => {
  const subjects = [...one, team("jira.site-1", "10"), second];
  for (const off of [undefined, false]) {
    let printed: string | undefined;
    try {
      // As the start reads its configuration and prints what stopped it.
      checked("invalid-configuration", () =>
        sourceInstanceClaimKeysOption(off, subjects),
      );
    } catch (error) {
      printed = diagnostic(error);
    }
    expect(printed).toBe(
      `invalid-configuration: two sources of kind ${kind} are configured, but the Hub's claims do not name the one an issue belongs to. Set "sourceInstanceClaimKeys": true, or configure one source of kind ${kind}`,
    );
  }
  expect(sourceInstanceClaimKeysOption(true, subjects)).toBe(true);
});
