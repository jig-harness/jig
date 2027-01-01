// Scope: what the tests share that close a topic to somebody between two steps
// of a call: a log that stands still at one text or one entry, and each way in
// which a topic, a token or a person ends meanwhile.
import { expect } from "bun:test";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import type { tokenOf, TopicHub } from "./hub-topic-write-fixture.ts";
import { ALICE, revokeOf, terms, tokens } from "./hub-viewer-requests.ts";

type At = "append" | "topic-brief" | "topic-text" | "topic-person";

/** A log that stands still at one call until it is let go. */
export function standing() {
  let armed: { at: At; hit: () => void; go: Promise<void> } | undefined;
  const pause = async (at: At) => {
    if (armed?.at !== at) return;
    const { hit, go } = armed;
    armed = undefined;
    hit();
    await go;
  };
  return {
    arm(at: At) {
      const reached = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      armed = { at, hit: reached.resolve, go: go.promise };
      return { reached: reached.promise, open: go.resolve };
    },
    wrap: (log: HostedRecoveryLog): HostedRecoveryLog => ({
      ...log,
      async append(entry) {
        await pause("append");
        return await log.append(entry);
      },
      async readEvidence(fence, key) {
        for (const at of ["topic-brief", "topic-text"] as const)
          if (key.objectId.startsWith(at)) await pause(at);
        return await log.readEvidence(fence, key);
      },
      async readEvidencePrefix(fence, prefix) {
        if (prefix.startsWith("topic-person")) await pause("topic-person");
        return await log.readEvidencePrefix(fence, prefix);
      },
    }),
  };
}

type Token = Awaited<ReturnType<typeof tokenOf>>;

/** Each change, and how the refused call names it. */
export const CHANGES = {
  "the token is revoked": {
    change: ({ hub }: TopicHub, token: Token) =>
      tokens(hub, token.page, "revoke", {
        ...revokeOf(token.tokenId),
        payload: {
          idempotencyKey: `revoke-${token.tokenId}`,
          tokenId: token.tokenId,
        },
      }),
    status: 401,
  },
  "the person's rights are cut": {
    change: ({ hub }: TopicHub) =>
      hub.admin.allowViewer({
        ...terms,
        capabilities: ["health.read"],
        repositories: [],
      }),
    status: 403,
  },
  "the person is revoked": {
    change: ({ hub }: TopicHub) =>
      hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" }),
    status: 403,
  },
} as const;
/** Each way in which a topic closes to its caller, whose token stays good, and
 * what a list of the caller's topics still holds then. */
export const CLOSED = {
  "it got another owner": {
    close: ({ changeNow }: TopicHub, topicId: string) =>
      changeNow(
        `UPDATE topic_member SET principal='person:${"b".repeat(32)}' WHERE topic_id='${topicId}'`,
      ),
    rest: ["the other one"],
  },
  "it was frozen": {
    close: ({ changeNow }: TopicHub, topicId: string) =>
      changeNow(`UPDATE topic SET state='frozen' WHERE topic_id='${topicId}'`),
    rest: ["the other one"],
  },
  "its person was erased": {
    async close({ hub, rows }: TopicHub, topicId: string) {
      const [member] = await rows("topic_member", `topic_id='${topicId}'`);
      const gone = await hub.hub.removeTopicPerson(String(member?.principal));
      expect(gone).toMatchObject({ ok: true });
    },
    rest: [],
  },
} as const;

/** Time for a call to come to the Hub's one writer, where it waits. */
export const settled = () => Bun.sleep(150);
