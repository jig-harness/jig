import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  credentialRoute,
  LINEAR_CREDENTIAL_ROUTES,
  TEAM_VISIBLE_OPERATION,
} from "../../../../packages/harness/src/shared/tracker/linear-credential-routes.ts";

const PLUGIN = join(import.meta.dir, "..", "..", "..");
const REPO = join(PLUGIN, "..");
const PACKAGES = join(REPO, "packages");
const TRACKER = join(PACKAGES, "harness", "src", "shared", "tracker");

/** Every TypeScript source file under `dir`, tests and other trackers' adapters aside. */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        [
          "__tests__",
          "fixtures",
          "node_modules",
          "dist",
          "generated",
          "github",
          "jira",
        ].includes(entry.name)
      )
        continue;
      out.push(...sources(path));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(path);
    }
  }
  return out;
}

/** A document's opening with a Tracker name, whatever valid syntax follows it. */
const TRACKER_DOCUMENT = /\b(?:query|mutation|subscription)\s+Tracker\w*/;

/** A document whose name is built at run time rather than written out. */
const BUILT_NAME_DOCUMENT = /\b(?:query|mutation|subscription)\s+\$\{/;

/** A string that names a Tracker operation, wherever the file writes one. */
const TRACKER_NAME_LITERAL = /"Tracker\w*"/;

/** Whether the text opens a document this scan must account for: one named `Tracker…`, or one whose name is built from a `Tracker` name in the same file. */
function opensTrackerDocument(text: string): boolean {
  return (
    TRACKER_DOCUMENT.test(text) ||
    (BUILT_NAME_DOCUMENT.test(text) && TRACKER_NAME_LITERAL.test(text))
  );
}

/** A document's operation name, in any valid syntax: variables, a directive, or the selection set may follow it. */
const NAMED_DOCUMENT = /\b(?:query|mutation)\s+([A-Z]\w*)\b/g;

/** The operation names a file's documents carry, literally or through the queue's name builder. */
function operationsIn(text: string): string[] {
  const names = [...text.matchAll(NAMED_DOCUMENT)].map((m) => m[1] as string);
  const built = [...text.matchAll(/queueQueryOf\(\s*"(\w+)"/g)].map(
    (m) => m[1] as string,
  );
  return [...names, ...built];
}

/**
 * Include Linear's modules and consumers, as well as modules that just export
 * a Tracker document without importing the transport that sends it.
 *
 * The document is recognised from its opening rather than from a name the
 * scan managed to read, so a valid directive after the name, or a name built
 * at run time, cannot make the module drop out of the scan unseen.
 */
function isLinearFile(file: string, text: string): boolean {
  return (
    (file.startsWith(TRACKER) && /[/\\]linear[^/\\]*\.ts$/.test(file)) ||
    text.includes("LinearTransport") ||
    opensTrackerDocument(text)
  );
}

const linearFiles = [...sources(PLUGIN), ...sources(PACKAGES)].filter((file) =>
  isLinearFile(file, readFileSync(file, "utf8")),
);

/** A document whose name is not written out, which `operationsIn` cannot read. */
function dynamicNames(text: string): number {
  return [...text.matchAll(/\b(?:query|mutation)\s+\$\{/g)].length;
}

describe("the Linear credential map", () => {
  it("names every Linear operation the source sends, so a new one must choose its credential", () => {
    const found = new Set<string>();
    for (const file of linearFiles)
      for (const name of operationsIn(readFileSync(file, "utf8")))
        found.add(name);
    expect(found.size).toBeGreaterThan(40);
    const missing = [...found].filter(
      (name) => !Object.hasOwn(LINEAR_CREDENTIAL_ROUTES, name),
    );
    expect(missing).toEqual([]);
  });

  it("lists no operation the source no longer sends", () => {
    const found = new Set<string>([TEAM_VISIBLE_OPERATION]);
    for (const file of linearFiles)
      for (const name of operationsIn(readFileSync(file, "utf8")))
        found.add(name);
    const stale = Object.keys(LINEAR_CREDENTIAL_ROUTES).filter(
      (name) => !found.has(name),
    );
    expect(stale).toEqual([]);
  });

  it("knows every document whose name is built rather than written", () => {
    const dynamic = Object.fromEntries(
      linearFiles
        .map((file) => [
          relative(REPO, file),
          dynamicNames(readFileSync(file, "utf8")),
        ])
        .filter(([, n]) => n !== 0),
    );
    // The queue's builder (its names read by `queueQueryOf("…"`) and the
    // application's team probe; a new builder must be taught to the scan.
    expect(dynamic).toEqual({
      "packages/harness/src/shared/tracker/linear-queue.ts": 1,
      "packages/harness/src/shared/tracker/linear-routed-transport.ts": 1,
    });
  });

  it("reads every document a source opens, so a construction form the scan cannot read fails here", () => {
    const unread: string[] = [];
    for (const file of linearFiles) {
      const text = readFileSync(file, "utf8");
      // A template literal that opens a GraphQL document.
      const opened = [
        ...text.matchAll(/`\s*(?:query|mutation)\s+[^`\n]*[({]\s*$/gm),
      ].length;
      const named =
        [...text.matchAll(NAMED_DOCUMENT)].length + dynamicNames(text);
      if (opened > named) unread.push(relative(REPO, file));
    }
    expect(unread).toEqual([]);
  });

  it("includes a module whose Tracker document the scan cannot name, and reads a directive after the name", () => {
    // A valid document may carry a directive between its name and its body.
    expect(
      operationsIn(
        "const q = `query TrackerNew @include(if: true) { viewer { id } }`;",
      ),
    ).toEqual(["TrackerNew"]);
    // A module that opens a document named at run time is still a candidate:
    // neither the missing-name nor the built-name check may lose it unseen.
    const built = [
      'const name = "TrackerNew";',
      "const q = `query $" + "{name} { viewer { id } }`;",
    ].join("\n");
    expect(isLinearFile("/nowhere/consumer.ts", built)).toBe(true);
  });

  it("sends every mutation on the personal key", () => {
    const mutations = linearFiles.flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/\bmutation\s+([A-Z]\w*)/g)].map(
        (m) => m[1] as string,
      ),
    );
    expect(mutations.length).toBeGreaterThan(5);
    for (const name of mutations)
      expect([name, LINEAR_CREDENTIAL_ROUTES[name]]).toEqual([
        name,
        "personal",
      ]);
  });

  it.each(["TrackerAssignmentHistory", "TrackerStateHistory"])(
    "reads actor membership in %s with the personal key",
    (operation) => {
      expect(
        credentialRoute(
          `query ${operation} { issue { history { nodes { actor { guest } } } } }`,
        ),
      ).toBe("personal");
    },
  );

  it("routes by the document: a listed read on the application, anything else on the personal key", () => {
    expect(
      credentialRoute("\nquery TrackerQueue($f: IssueFilter!) { x }"),
    ).toBe("application");
    expect(credentialRoute("query TrackerViewer { viewer { id } }")).toBe(
      "personal",
    );
    // A mutation goes on the personal key whatever it is named.
    expect(credentialRoute("mutation TrackerQueue { x }")).toBe("personal");
    expect(credentialRoute("query { issue(id: 1) { id } }")).toBe("personal");
    expect(credentialRoute("query SomethingNew { x }")).toBe("personal");
    expect(
      credentialRoute("# a note\nquery TrackerIssue($id: String!) { x }"),
    ).toBe("application");
  });
});
