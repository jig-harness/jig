// Scope: the part of the token form in which a person names topics of their own
// for an agent's token. It is how a topic goes on when the token that created it
// has ended. It reads the list only once the person makes a token for an agent.
import {
  MAX_NAMED_TOPICS,
  MAX_OWN_TOPICS,
  type OwnTopics,
} from "@jig/protocol/topic-own";
import { h, notice, replaceWithFocus, timestamp } from "./dom.ts";
import { OneTask } from "./one-task.ts";

type Own = OwnTopics["topics"][number];

const TITLE_ERASED = "A topic whose title was erased";
const ALL_CHANGED =
  "Your topics changed while Jig read them. Choose “A program” and then “An agent I talk to” again to list them.";

export class TopicChoice {
  readonly root = h("fieldset", "topic-choice");
  readonly #list = h("div", "topic-choice-list");
  readonly #read: (signal: AbortSignal) => Promise<OwnTopics>;
  readonly #chosen = new Set<string>();
  readonly #task = new OneTask(
    () => this.#paint(),
    () =>
      "Jig can’t list your topics now, so none can be named. An older version doesn’t have this list.",
  );
  #own: OwnTopics | undefined;

  constructor(read: (signal: AbortSignal) => Promise<OwnTopics>) {
    this.#read = read;
    this.#list.tabIndex = -1;
    this.root.append(
      h("legend", "", "Topics it goes on with"),
      h(
        "p",
        "muted",
        "A topic closes to its agent when the token ends. Choose it here, and the new token opens it.",
      ),
      this.#list,
    );
    this.root.hidden = true;
  }

  /** The topics that the person chose. */
  get chosen(): readonly string[] {
    return [...this.#chosen];
  }

  /** Shows the present topics, with nothing chosen. */
  open(): void {
    this.close();
    this.root.hidden = false;
    this.#task.run(async (signal) => {
      const own = await this.#read(signal);
      signal.throwIfAborted();
      this.#own = own;
    });
  }

  close(): void {
    this.#task.stop();
    this.#own = undefined;
    this.#chosen.clear();
    this.root.hidden = true;
    this.#paint();
  }

  #row({ topicId, title, changedAtMs }: Own): HTMLElement {
    const box = h("input");
    box.type = "checkbox";
    box.checked = this.#chosen.has(topicId);
    box.disabled = !box.checked && this.#chosen.size >= MAX_NAMED_TOPICS;
    box.dataset.focus = topicId;
    box.addEventListener("change", () => {
      if (box.checked) this.#chosen.add(topicId);
      else this.#chosen.delete(topicId);
      this.#paint();
    });
    return h(
      "label",
      "check-field",
      box,
      h(
        "span",
        "",
        h("bdi", "", title ?? TITLE_ERASED),
        h(
          "span",
          "muted",
          ` · ${topicId.slice(-6)} · changed `,
          timestamp(changedAtMs),
        ),
      ),
    );
  }

  #content(): HTMLElement[] {
    const { message, busy } = this.#task;
    if (message) return [notice(message)];
    if (!this.#own)
      return busy ? [h("p", "muted", "Reading your topics…")] : [];
    const { topics, more } = this.#own;
    if (!topics.length)
      return [h("p", "muted", more ? ALL_CHANGED : "You have no topic yet.")];
    const said: HTMLElement[] = topics.map((one) => this.#row(one));
    if (this.#chosen.size >= MAX_NAMED_TOPICS)
      said.push(
        h("p", "muted", `One token takes at most ${MAX_NAMED_TOPICS} topics.`),
      );
    if (more)
      said.push(
        h(
          "p",
          "muted",
          `This list is cut short. It has the ${MAX_OWN_TOPICS} topics that changed last, and you have more.`,
        ),
      );
    return said;
  }

  #paint(): void {
    replaceWithFocus(this.#list, ...this.#content());
  }
}
