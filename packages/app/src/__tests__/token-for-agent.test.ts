// Scope: the form that makes a token for an agent. It asks for nothing until
// the person turns it on, shows a token only when the Hub confirms its terms,
// and says so when an older Hub can't. The choice stays hidden until there is an
// operation on topics; the cases below use it as the person then will.
import { expect, test } from "bun:test";
import { apiDescription } from "../../../protocol/generated/contract/api-description.ts";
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
type Sent = { kind: string; payload: Record<string, unknown> };

async function openForm(made: (asked: unknown) => Terms, revokes = true) {
  const fixture = await writesFixture();
  const sent: Sent[] = [];
  const items: Record<string, unknown>[] = [];
  const hub = { revokes, lists: true };
  Object.defineProperties(fixture.viewer, {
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
  /** Whether this browser still has to revoke the token that was asked for. */
  const noted = () =>
    fixture.storage.text.includes(String(sent[0]?.payload.clientCorrelationId));
  const holderText = () =>
    holder.closest("label")?.nextElementSibling as
      | HTMLElement
      | null
      | undefined;
  return {
    ...fixture,
    holderText,
    tokens,
    root,
    holder,
    topics,
    choose,
    sent,
    text,
    noted,
    hub,
  };
}

const honest = (asked: unknown): Terms =>
  asked
    ? {
        createTopics: Reflect.get(Object(asked), "createTopics"),
        namedTopics: 0,
      }
    : null;

test("the page speaks of programs and agents only once an operation on topics exists", async () => {
  const form = await openForm(honest);
  // The design's commands on topics: topic, decision, task and shelf.
  const exists = /topic|decision|task|shelf/i.test(
    Object.keys(Object(apiDescription.paths)).join(" "),
  );
  // Red when an operation is added: turn TOPICS_USED on in topics-used.ts,
  // and mend the Hub's README, the design chapter and the browser test, which
  // say that the choice is hidden.
  expect(form.holder.closest("label")?.hidden).toBe(!exists);
  expect(form.holderText()?.hidden).toBe(!exists);
  // What is hidden asks for nothing, and the list calls no token a program's.
  submit(form.root);
  await until(() => form.text().includes("shown-once"));
  expect(form.sent[0]?.payload).not.toHaveProperty("forAgent");
  expect(form.text()).toContain("abababab");
  expect(form.text().includes("for a program")).toBe(exists);
  form.tokens.dispose();
});

test("the form asks for no right until it is turned on", async () => {
  const form = await openForm(honest);
  expect(form.holder.value).toBe("program");
  expect(form.topics.checked).toBe(false);
  expect(form.topics.closest("label")?.hidden).toBe(true);
  expect(form.text()).toContain("A program’s token cannot lead a topic");
  submit(form.root);
  await until(() => form.text().includes("shown-once"));
  expect(form.sent[0]?.payload).not.toHaveProperty("forAgent");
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
