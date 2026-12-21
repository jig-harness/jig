// Scope: attempts of one repository whose results arrive together share its
// bare copy, and none reads the branch another one fetched.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import {
  BRANCH,
  publisherScratch,
  replyingRound,
} from "./publisher-fixture.ts";

test("results that arrive at the same moment share the repository's copy", async () => {
  await using host = publisherScratch();
  const proposal = host.propose(host.patch());
  host.onWait((count) => {
    if (count === 50) host.stop.abort();
  });
  const publisher = host.start();
  const attempts = Array.from({ length: 12 }, (_, index) => index + 1);
  await Promise.all(
    attempts.map((attempt) =>
      publisher.publish(host.request({ ...proposal, attempt }, { attempt })),
    ),
  );
  expect(host.reports.map(({ outcome }) => outcome)).not.toContain("refused");
  const waiting = openPublications(join(host.state, "publisher")).waiting();
  expect(waiting).toHaveLength(attempts.length);
});

test("protected files are those of the default branch while rounds run", async () => {
  await using host = publisherScratch();
  const { remote } = host;
  const protect = (path: string) => {
    mkdirSync(join(host.root, "clone", ".config"), { recursive: true });
    return remote.commit(
      ".config/jig.yaml",
      `pull_requests: { publish: { protected_paths: ["${path}"] } }\n`,
    );
  };
  const baseSha = protect("README.md");
  remote.git("push", "--quiet", "origin", "main");
  const round = replyingRound(host);
  const proposal = host.propose(host.patch());
  // An agent's branch may say that nothing is protected.
  const headSha = protect("nothing");
  remote.git("push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
  const attempts = Array.from({ length: 8 }, (_, index) => index + 1);
  const all = Promise.withResolvers<void>();
  const previews: unknown[] = [];
  let reports = 0;
  const publisher = host.start({
    settings: { dashboardApproval: true },
    report(result) {
      if ("publicationPreview" in result)
        previews.push(result.publicationPreview);
      reports += 1;
      if (reports === 2 * attempts.length) {
        host.stop.abort();
        all.resolve();
      }
      return all.promise;
    },
  });
  await Promise.all(
    attempts.flatMap((attempt) => [
      publisher.publish(
        host.request({ ...proposal, attempt }, { attempt, baseSha }),
      ),
      publisher.publish({
        ...round,
        claim: { ...round.claim, attempt: attempt + 100, baseSha: headSha },
        proposal: { ...round.proposal, attempt: attempt + 100 },
      }),
    ]),
  );
  expect(previews).toHaveLength(attempts.length);
  for (const preview of previews)
    expect(preview).toMatchObject({ protectedFiles: ["README.md"] });
});
