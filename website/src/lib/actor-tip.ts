/**
 * What hovering or focusing an actor opens (scripts/site.ts reads it from
 * the element's `data-tip-*` attributes), and where the actor links to.
 */
import type { Actor } from "./data/factory.ts";
import {
  factory,
  isRoadmapGroup,
  roadmapHref,
  roadmapItem,
  skillSummary,
  toolSummary,
} from "./data/index.ts";
import { clip, plain } from "./data/modules.ts";
import { REPO_URL } from "./routes.ts";

export const roadmapLabel = (item: string) =>
  isRoadmapGroup(item) ? `roadmap, ${item}` : `roadmap ${item}`;

export interface ActorTip {
  href: string;
  head: string;
  kind: string;
  body: string;
  more: string;
  /** What a screen reader hears before the chip's name. */
  said: string;
}

type ToolActor = Extract<Actor, { kind: "tool" }>;
type PersonActor = Extract<Actor, { kind: "person" }>;
type TodoActor = Extract<Actor, { kind: "todo" }>;

/** The dispatcher: on a timer by default, or a policy a team opts into. */
function dispatcherTip(a: ToolActor): ActorTip {
  const optIn = a.mode === "opt-in";
  return optIn
    ? {
        href: a.href ?? "/factory/unattended/",
        head: "dispatcher",
        kind: "Tool · opt-in, outside the agent",
        body: a.note,
        more: "Read how it runs →",
        said: "Opt-in tool: ",
      }
    : {
        href: "/factory/unattended/",
        head: "dispatcher",
        kind: "Tool · runs on a timer, outside the agent",
        body: clip(plain(factory().unattended.lead.join(" ")), 220),
        more: "With nobody at the keyboard →",
        said: "Started by a tool: ",
      };
}

function hubTip(a: ToolActor): ActorTip {
  const optIn = a.mode === "opt-in";
  return {
    href: a.href ?? `${REPO_URL}/blob/main/packages/hub/README.md`,
    head: "hub",
    kind: optIn
      ? "Tool · opt-in, server a team runs"
      : "Tool · server a team runs",
    body: a.note,
    more: "Open its README →",
    said: optIn ? "Opt-in tool: " : "Run by a tool: ",
  };
}

function toolTip(a: ToolActor): ActorTip {
  if (a.name === "dispatcher") return dispatcherTip(a);
  if (a.name === "hub") return hubTip(a);
  return {
    href: a.href ?? `${REPO_URL}/blob/main/tools/${a.name}/README.md`,
    head: a.name,
    kind: "Tool · runs outside the agent",
    body: a.href ? a.note : toolSummary(a.name),
    more: a.href ? "Read how it runs →" : "Open its README →",
    said: a.mode === "opt-in" ? "Opt-in tool: " : "Run by a tool: ",
  };
}

function personTip(a: PersonActor): ActorTip {
  return {
    href: "/factory/#person",
    head: "A person",
    kind: "Kept with people",
    body:
      (a.note ? `Here, a person ${a.note}. ` : "") +
      plain(factory().personLead),
    more: "What stays with a person →",
    said:
      a.mode === "default" ? "Run by a person by default" : "Run by a person",
  };
}

function todoTip(a: TodoActor): ActorTip {
  const item = roadmapItem(a.item);
  return {
    href: roadmapHref(a.item),
    head: `On the roadmap · ${roadmapLabel(a.item)}`,
    kind: "Roadmap",
    body: item ? clip(`${item.title}. ${plain(item.body)}`, 220) : a.text,
    more: "Open the roadmap item →",
    said: "On the roadmap: ",
  };
}

export function actorTip(a: Actor): ActorTip {
  switch (a.kind) {
    case "skill":
      return {
        href: `/skills/${a.name}/`,
        head: a.name,
        kind: `Skill · jig:${a.name}`,
        body: skillSummary(a.name),
        more: "Open the skill →",
        said: "Run by a skill: ",
      };
    case "agent":
      return {
        href: `/skills/${a.name}/`,
        head: a.name,
        kind: `Agent · jig:${a.name}`,
        body: skillSummary(a.name),
        more: "Open the agent →",
        said: "Run by an agent: ",
      };
    case "tool":
      return toolTip(a);
    case "person":
      return personTip(a);
    case "todo":
      return todoTip(a);
  }
}

/** The attributes that make an element open the actor's popover. */
export function tipData(tip: ActorTip): Record<string, string> {
  return {
    "data-tip-head": tip.head,
    "data-tip-kind": tip.kind,
    "data-tip-body": tip.body,
    "data-tip-more": tip.more,
  };
}
