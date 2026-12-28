// Scope: the text that a publisher tells of a write whose outcome is unknown: its
// own pull request or reply, and never what another write names.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import { publisherScratch, replyingRound } from "./publisher-fixture.ts";

/** This host does not wait for its owner. */
const trusting = { settings: { approval: false } };

test("the publisher tells the text of its own pull request or reply, and of no other", async () => {
  await using host = publisherScratch();
  const publisher = host.start(trusting);
  const request = host.request(host.propose(host.patch()));
  await publisher.publish(request);
  const { workId, attempt } = request.claim;
  const [pull] = host.forge.pulls;
  const { title = "", body = "" } = pull ?? {};
  const said = body.replace(/\n\n<!-- jig:publication [\s\S]*$/, "");
  const effect = (target: object) =>
    ({
      request: { workId, attempt, effectKind: "forge.write", target },
    }) as never;
  const target = {
    action: "pr-open",
    repo: request.claim.repo,
    titleDigest: digestOf(title),
    bodyDigest: digestOf(said),
  };
  expect(publisher.sentText(effect(target))).toEqual({
    title,
    text: said,
    cut: false,
  });
  for (const other of [
    { repo: "other/repo" },
    { titleDigest: digestOf("x") },
    { bodyDigest: digestOf("x") },
    { action: "resolve-thread", threadId: "thread-1" },
  ])
    expect(publisher.sentText(effect({ ...target, ...other }))).toBeUndefined();
});

test("the publisher tells the text of its own reply", async () => {
  await using host = publisherScratch();
  const publisher = host.start(trusting);
  const round = replyingRound(host);
  await publisher.publish(round);
  const { workId, attempt, repo } = round.claim;
  const effect = (action: string, body: string) =>
    ({
      request: {
        workId,
        attempt,
        effectKind: "forge.write",
        target: {
          action,
          repo,
          threadId: "thread-1",
          bodyDigest: digestOf(body),
        },
      },
    }) as never;
  const reply = openPublications(join(host.state, "publisher"))
    .of("hub", round.claim)
    .prepared()?.round?.replies[0]?.body;
  assert(reply);
  expect(publisher.sentText(effect("reply-thread", reply))).toEqual({
    title: null,
    text: reply,
    cut: false,
  });
  expect(reply).toStartWith("Done.");
  expect(publisher.sentText(effect("reply-thread", "Done"))).toBeUndefined();
  expect(publisher.sentText(effect("resolve-thread", reply))).toBeUndefined();
});
