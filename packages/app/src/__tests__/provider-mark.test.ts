import { expect, test } from "bun:test";
import type { AccountBudget } from "@jig/protocol/contract";
import {
  accountName,
  accountProviders,
  providerMark,
  providerName,
} from "../provider-mark.ts";
import { useDocument } from "./dom.ts";

useDocument();

const letters = (provider: string) =>
  providerMark(provider).getAttribute("data-letters");
const account = (
  name: string,
  provider: AccountBudget["provider"],
): AccountBudget => ({
  name,
  provider,
  shared: false,
  readAtMs: null,
  windows: [],
  limitUntilMs: null,
});

test("each provider has its own letters, and an unknown one its first", () => {
  const known = [
    "anthropic",
    "openai",
    "google",
    "openscale",
    "melious",
    "opencode",
    "other",
  ];
  expect(known.map(letters)).toEqual(["A", "OA", "G", "OS", "M", "OC", "O"]);
  expect(letters("mistral")).toBe("M");
  expect(providerName("mistral")).toBe("Mistral");
  // A name that starts with no letter still gets the empty tile.
  expect(letters("7b")).toBe("");
});

test("a mark is a one-colour drawing that adds no words to the name", () => {
  const mark = providerMark("openai");
  expect(mark.getAttribute("aria-hidden")).toBe("true");
  expect(mark.getAttribute("stroke")).toBe("currentColor");
  expect(mark.querySelectorAll("path")).toHaveLength(2);
  expect(mark.querySelector("image, use, text, title")).toBeNull();
  expect(mark.outerHTML.replace("http://www.w3.org/2000/svg", "")).not.toMatch(
    /https?:|url\(|#[0-9a-f]{3}/i,
  );

  const name = accountName("Sample Team", "openai");
  expect(name.textContent).toBe("Sample Team");
  expect(name.firstElementChild?.getAttribute("data-letters")).toBe("OA");
  expect(accountName("Sample Team", undefined).querySelector("svg")).toBeNull();
});

test("a name two providers share says nothing about its provider", () => {
  const providers = accountProviders([
    account("Cedar", "openai"),
    account("Birch", "google"),
    account("Birch", "google"),
    account("Main", "openai"),
    account("Main", "anthropic"),
    account("Main", "openai"),
  ]);
  expect(providers.get("Cedar")).toBe("openai");
  expect(providers.get("Birch")).toBe("google");
  expect(providers.has("Main")).toBe(false);
  expect(accountProviders(undefined).size).toBe(0);
});
