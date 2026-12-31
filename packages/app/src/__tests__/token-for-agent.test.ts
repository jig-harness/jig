// Scope: the form that makes a token for an agent. It asks for nothing until
// the person turns it on, shows a token only when the Hub confirms its terms,
// and says so when an older Hub can't.
import { expect, test } from "bun:test";
import { MAX_NAMED_TOPICS, type OwnTopics } from "@jig/protocol/topic-own";
import { CommandTokens } from "../command-tokens.ts";
import { ViewerRefusal } from "../protocol.ts";
import { until, useDocument } from "./dom.ts";
import { NOW, snapshot } from "./fixtures.ts";
import { locks, writesFixture } from "./personal-fixtures.ts";

useDocument();

const submit = (root: HTMLElement) =>
  root
    .querySelector("form")
    ?.dispatchEvent(new Event("submit", { cancelable: true }));

type Terms = { createTopics: boolean; namedTopics: number } | null | undefined;
const topicOf = (at: number, title: string | null = `Topic ${at}`) => ({
  topicId: `topic_${String(at).padStart(32, "0")}`,
  title,
  changedAtMs: NOW,
});
type Sent = { kind: string; payload: Record<string, unknown> };

async function openForm(made: (asked: unknown) => Terms, revokes = true) {
  const fixture = await writesFixture();
  const sent: Sent[] = [];
  const items: Record<string, unknown>[] = [];
  const hub = {
    revokes,
    lists: true,
    /** What the Hub says of the person's topics, or how it refuses. */
    own: (): OwnTopics => ({ topics: [], more: false }),
    asksForTopics: 0,
  };
  Object.defineProperties(fixture.viewer, {
    ownTopics: {
      value: async () => {
        hub.asksForTopics += 1;
        return hub.own();
      },
    },
    tokens: {
      value: async () => {
        if (!hub.lists) throw new ViewerRefusal("hub-busy");
        return {
          items: [...items],
          page: snapshot.page,
          serverTimeMs: NOW,
        };
      },
    },
    change: {
      value: async (kind: string, payload: Record<string, unknown>) => {
        sent.push({ kind, payload });
        if (kind === "viewer.token.revoke") {
          if (!hub.revokes) throw new ViewerRefusal("hub-busy");
          items.length = 0;
          return {};
        }
        const forAgent = made(payload.forAgent);
        const token = {
          tokenId: "ab".repeat(16),
          tokenClass: payload.tokenClass,
          clientCorrelationId: payload.clientCorrelationId,
          expiresAtMs: NOW + 3_600_000,
          revokedAtMs: null,
          ...(forAgent === undefined ? {} : { forAgent }),
        };
        items.push(token);
        return { ...token, token: "shown-once" };
      },
    },
  });
  const tokens = new CommandTokens(
    fixture.viewer,
    fixture.storage,
    locks(true),
  );
  tokens.update(fixture.state);
  const { root } = tokens;
  await until(() => !!root.textContent?.includes("No active tokens"));
  const holder = root.querySelector<HTMLSelectElement>(
    'select:has(option[value="agent"])',
  );
  const topics = root.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!holder || !topics) throw new Error("The form lacks a field");
  const choose = (value: string) => {
    holder.value = value;
    holder.dispatchEvent(new Event("change"));
  };
  const text = () => root.textContent ?? "";
  /** The boxes of the topics, in the order of the list. */
  const boxes = () => [
    ...root.querySelectorAll<HTMLInputElement>(".topic-choice input"),
  ];
  const tick = (at: number) => {
    const box = boxes()[at];
    if (!box || box.disabled) throw new Error("This topic can't be chosen");
    box.checked = !box.checked;
    box.dispatchEvent(new Event("change"));
  };
  /** Whether this browser still has to revoke the token that was asked for. */
  const noted = () =>
    fixture.storage.text.includes(String(sent[0]?.payload.clientCorrelationId));
  return {
    ...fixture,
    tokens,
    root,
    holder,
    topics,
    choose,
    sent,
    text,
    boxes,
    tick,
    noted,
    hub,
  };
}

const honest = (asked: unknown): Terms =>
  asked
    ? {
        createTopics: Reflect.get(Object(asked), "createTopics"),
        namedTopics: Object(Reflect.get(Object(asked), "topics") ?? []).length,
      }
    : null;

test("the form asks for no right until it is turned on", async () => {
  const form = await openForm(honest);
  expect(form.holder.closest("label")?.hidden).toBe(false);
  expect(form.holder.value).toBe("program");
  expect(form.topics.checked).toBe(false);
  expect(form.topics.closest("label")?.hidden).toBe(true);
  expect(form.text()).toContain("A program’s token cannot lead a topic");
  submit(form.root);
  await until(() => form.text().includes("shown-once"));
  expect(form.sent[0]?.payload).not.toHaveProperty("forAgent");
  expect(form.text()).toContain("for a program");
  form.tokens.dispose();
});

test("a token for an agent carries what the person chose, once", async () => {
  const form = await openForm(honest);
  form.choose("agent");
  expect(form.topics.closest("label")?.hidden).toBe(false);
  expect(form.topics.checked).toBe(false);
  expect(form.text()).toContain("Never give this token to a program.");
  form.topics.checked = true;
  submit(form.root);
  await until(() => form.text().includes("shown-once"));
  expect(form.sent[0]?.payload.forAgent).toEqual({ createTopics: true });
  expect(form.text()).toContain(
    "for an agent · creates topics · 0 named topics",
  );
  // The next token starts from nothing again.
  expect(form.holder.value).toBe("program");
  expect(form.topics.checked).toBe(false);
  // Turning the agent off takes the right with it.
  form.choose("agent");
  form.topics.checked = true;
  form.choose("program");
  form.choose("agent");
  expect(form.topics.checked).toBe(false);
  form.tokens.dispose();
});

test.each([
  ["leaves the terms out", undefined, "agent"],
  ["made it a program's", null, "agent"],
  ["gave less", { createTopics: false, namedTopics: 0 }, "agent"],
  ["named a topic", { createTopics: true, namedTopics: 1 }, "agent"],
  [
    "gave a program the right",
    { createTopics: true, namedTopics: 0 },
    "program",
  ],
] as const)(
  "a token is revoked and not shown when the Hub %s",
  async (_name, made, asked) => {
    const form = await openForm(() => made);
    form.choose(asked);
    if (asked === "agent") form.topics.checked = true;
    submit(form.root);
    await until(() => form.text().includes("It is revoked."));
    expect(form.sent.map(({ kind }) => kind)).toEqual([
      "viewer.token.issue",
      "viewer.token.revoke",
    ]);
    expect(form.sent[1]?.payload.tokenId).toBe("ab".repeat(16));
    expect(form.text()).not.toContain("shown-once");
    form.tokens.dispose();
  },
);

test("one that could not be revoked is named, and its secret stays hidden", async () => {
  const form = await openForm(() => undefined, false);
  form.choose("agent");
  submit(form.root);
  await until(() => form.text().includes("It still works: revoke abababab"));
  expect(form.text()).not.toContain("shown-once");
  expect(
    form.root.querySelector('[aria-label="Revoke token abababab"]'),
  ).not.toBe(null);
  form.tokens.dispose();
});

test("a token is revoked though the list can't be read", async () => {
  const form = await openForm(() => undefined);
  form.choose("agent");
  form.hub.lists = false;
  submit(form.root);
  await until(() => form.text().includes("It is revoked."));
  expect(form.sent.map(({ kind }) => kind)).toEqual([
    "viewer.token.issue",
    "viewer.token.revoke",
  ]);
  expect(form.noted()).toBe(false);
  form.tokens.dispose();
});

test("the browser revokes later what it could not revoke now", async () => {
  const form = await openForm(() => undefined, false);
  form.choose("agent");
  submit(form.root);
  await until(() => form.text().includes("It still works: revoke abababab"));
  expect(form.noted()).toBe(true);
  form.tokens.dispose();
  // The page opens again, and the Hub answers.
  form.hub.revokes = true;
  const next = new CommandTokens(form.viewer, form.storage, locks(true));
  next.update(form.state);
  await until(() => !!next.root.textContent?.includes("was revoked"));
  expect(form.sent.at(-1)?.payload.tokenId).toBe("ab".repeat(16));
  expect(form.noted()).toBe(false);
  next.dispose();
});

test("a person chooses among their own topics by title, and the token names them", async () => {
  const form = await openForm(honest);
  const { hub } = form;
  hub.own = () => ({
    topics: [topicOf(1), topicOf(2, null), topicOf(3)],
    more: false,
  });
  // A program's token names none, so nothing is read for it.
  expect(hub.asksForTopics).toBe(0);
  form.choose("agent");
  await until(() => form.boxes().length === 3);
  expect(form.boxes().some(({ checked }) => checked)).toBe(false);
  expect(form.text()).toContain("Topic 1 · 000001 · changed ");
  expect(form.text()).toContain("A topic whose title was erased");
  expect(form.text()).toContain("A topic closes to its agent when the token");
  form.tick(0);
  form.tick(1);
  form.tick(2);
  form.tick(1);
  submit(form.root);
  await until(() => form.text().includes("shown-once"));
  expect(form.sent[0]?.payload.forAgent).toEqual({
    createTopics: false,
    topics: [topicOf(1).topicId, topicOf(3).topicId],
  });
  expect(form.text()).toContain(
    "for an agent · creates no topics · 2 named topics",
  );
  // The next token starts from nothing again.
  form.choose("agent");
  await until(() => form.boxes().length === 3);
  expect(form.boxes().some(({ checked }) => checked)).toBe(false);
  form.tokens.dispose();
});

test("a choice does not go over to a program's token", async () => {
  const form = await openForm(honest);
  form.hub.own = () => ({ topics: [topicOf(1)], more: false });
  form.choose("agent");
  await until(() => form.boxes().length === 1);
  form.tick(0);
  form.choose("program");
  expect(form.boxes()).toEqual([]);
  submit(form.root);
  await until(() => form.text().includes("shown-once"));
  expect(form.sent[0]?.payload).not.toHaveProperty("forAgent");
  form.tokens.dispose();
});

test("the list says when it is cut short, and takes no more than the Hub does", async () => {
  const form = await openForm(honest);
  const topics = Array.from({ length: MAX_NAMED_TOPICS + 2 }, (_, at) =>
    topicOf(at),
  );
  form.hub.own = () => ({ topics, more: true });
  form.choose("agent");
  await until(() => form.boxes().length === topics.length);
  expect(form.text()).toContain("This list is cut short.");
  for (let at = 0; at < MAX_NAMED_TOPICS; at += 1) form.tick(at);
  expect(form.boxes().filter(({ disabled }) => disabled)).toHaveLength(2);
  expect(form.text()).toContain(
    `One token takes at most ${MAX_NAMED_TOPICS} topics.`,
  );
  form.tick(0);
  expect(form.boxes().some(({ disabled }) => disabled)).toBe(false);
  form.tokens.dispose();
});

test("a list that changed while it was read does not say that there is no topic", async () => {
  const form = await openForm(honest);
  form.hub.own = () => ({ topics: [], more: true });
  form.choose("agent");
  await until(() => form.text().includes("changed while Jig read them"));
  expect(form.text()).not.toContain("You have no topic yet.");
  // What the sentence says to do lists them.
  expect(form.text()).toContain(
    "Choose “A program” and then “An agent I talk to” again to list them.",
  );
  form.hub.own = () => ({ topics: [topicOf(1)], more: false });
  form.choose("program");
  form.choose("agent");
  await until(() => form.boxes().length === 1);
  expect(form.text()).not.toContain("changed while Jig read them");
  form.tokens.dispose();
});

test("a Hub without the list still makes a token, which names nothing", async () => {
  const form = await openForm(honest);
  form.hub.own = () => {
    throw new ViewerRefusal("not-found");
  };
  form.choose("agent");
  await until(() => form.text().includes("Jig can’t list your topics now"));
  form.topics.checked = true;
  submit(form.root);
  await until(() => form.text().includes("shown-once"));
  expect(form.sent[0]?.payload.forAgent).toEqual({ createTopics: true });
  form.tokens.dispose();
});

test("a topic that closed meanwhile is named, and the list is read again", async () => {
  const form = await openForm(() => {
    throw new ViewerRefusal("not-found");
  });
  form.hub.own = () => ({ topics: [topicOf(1)], more: false });
  form.choose("agent");
  await until(() => form.boxes().length === 1);
  form.tick(0);
  form.hub.own = () => ({ topics: [], more: false });
  submit(form.root);
  await until(() => form.text().includes("You have no topic yet."));
  expect(form.text()).toContain("One of the topics you chose isn’t open");
  expect(form.sent).toHaveLength(1);
  form.tokens.dispose();
});

test("a Hub that refuses the question made nothing, and the page says why", async () => {
  const form = await openForm(() => {
    throw new ViewerRefusal("invalid-request");
  });
  form.choose("agent");
  submit(form.root);
  await until(() =>
    form.text().includes("An older version does not know them"),
  );
  expect(form.sent).toHaveLength(1);
  form.tokens.dispose();
});
